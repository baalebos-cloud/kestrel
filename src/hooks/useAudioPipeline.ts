import { useCallback, useEffect, useRef, useState } from 'react';
import { auth } from '../firebase';

export type AudioSourceKind = 'mic' | 'tab';

type AudioContextCtor = typeof AudioContext;

/** Safari < 14.1 only exposes webkitAudioContext. */
function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext ||
    null
  );
}

/**
 * Creates an AudioContext synchronously inside the user gesture. iOS Safari
 * only lets a context start (or resume) during a tap, so this must run before
 * any `await` in the click handler.
 */
function createGestureAudioContext(sampleRate?: number): AudioContext {
  const Ctor = getAudioContextCtor();
  if (!Ctor) {
    throw new Error('Web Audio is not supported in this browser.');
  }
  const ctx = sampleRate ? new Ctor({ sampleRate }) : new Ctor();
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined);
  }
  return ctx;
}

/** Tab/system audio capture (getDisplayMedia) is desktop-only; iOS and Android lack it. */
export function supportsTabAudioCapture(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  );
}

function liveSocketUrl(path: '/ws/transcribe' | '/ws/live'): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${path}`;
}

/** The ID token is sent as the first frame, never in the URL (keeps it out of logs). */
async function sendAuthFrame(ws: WebSocket): Promise<void> {
  const token = (await auth.currentUser?.getIdToken().catch(() => '')) || '';
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'auth', token }));
  }
}

function float32ToInt16Base64(float32: Float32Array): string {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function downsampleBuffer(
  buffer: Float32Array,
  inputRate: number,
  targetRate: number
): Float32Array {
  if (inputRate === targetRate || inputRate <= targetRate) {
    return buffer;
  }
  const ratio = inputRate / targetRate;
  const newLength = Math.round(buffer.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

function base64PcmToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 0x8000;
  }
  return float32;
}

interface UseLiveTranscriptionOptions {
  onInterimText: (text: string) => void;
  onFinalText: (text: string) => void;
  onError: (msg: string) => void;
}

export function useLiveTranscription({
  onInterimText,
  onFinalText,
  onError,
}: UseLiveTranscriptionOptions) {
  const [isListening, setIsListening] = useState(false);
  const [audioSource, setAudioSource] = useState<AudioSourceKind>('mic');
  const [inputLevel, setInputLevel] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);

  const interimCbRef = useRef(onInterimText);
  const finalCbRef = useRef(onFinalText);
  const errCbRef = useRef(onError);
  interimCbRef.current = onInterimText;
  finalCbRef.current = onFinalText;
  errCbRef.current = onError;

  const stopListening = useCallback(() => {
    try {
      processorRef.current?.disconnect();
    } catch {
      // ignore
    }
    processorRef.current = null;

    try {
      audioCtxRef.current?.close();
    } catch {
      // ignore
    }
    audioCtxRef.current = null;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }

    setInputLevel(0);
    setIsListening(false);
  }, []);

  const startListening = useCallback(
    async (kind: AudioSourceKind) => {
      stopListening();
      setAudioSource(kind);

      let audioCtx: AudioContext | null = null;
      try {
        // Must happen synchronously in the tap handler for iOS Safari.
        audioCtx = createGestureAudioContext();
        audioCtxRef.current = audioCtx;

        let stream: MediaStream;
        if (kind === 'tab') {
          if (!supportsTabAudioCapture()) {
            throw new Error(
              'Call/tab audio capture is only available in desktop Chrome or Edge. On mobile, use Start Listening (microphone).'
            );
          }
          const displayStream = await navigator.mediaDevices.getDisplayMedia({
            audio: true,
            video: true,
          });
          // Immediately stop any video track since we only analyze interviewer audio
          displayStream.getVideoTracks().forEach((track) => track.stop());
          if (displayStream.getAudioTracks().length === 0) {
            throw new Error(
              'No audio track shared. Enable "Share tab audio" or "Share system audio" when prompted.'
            );
          }
          stream = displayStream;
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          });
        }

        streamRef.current = stream;
        stream.getAudioTracks()[0]?.addEventListener('ended', () => {
          stopListening();
        });

        const ws = new WebSocket(liveSocketUrl('/ws/transcribe'));
        wsRef.current = ws;
        ws.onopen = () => {
          void sendAuthFrame(ws);
        };

        let socketReady = false;
        const pendingFrames: string[] = [];

        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const ctx = audioCtx;
        const source = ctx.createMediaStreamSource(stream);
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;

        source.connect(processor);
        processor.connect(ctx.destination);

        processor.onaudioprocess = (event) => {
          const rawChannel = event.inputBuffer.getChannelData(0);
          // Capture at the device's native rate (Safari is unreliable with forced
          // 16 kHz contexts) and downsample to the 16 kHz PCM the model expects.
          const channel = downsampleBuffer(rawChannel, ctx.sampleRate, 16000);
          let sum = 0;
          for (let i = 0; i < channel.length; i++) {
            sum += channel[i] * channel[i];
          }
          const rms = Math.min(1, Math.sqrt(sum / channel.length) * 6);
          setInputLevel(rms);

          const base64 = float32ToInt16Base64(channel);
          if (wsRef.current?.readyState === WebSocket.OPEN && socketReady) {
            wsRef.current.send(JSON.stringify({ audio: base64 }));
          } else if (!socketReady && pendingFrames.length < 12) {
            pendingFrames.push(base64);
          }
        };

        ws.onmessage = (msgEvent) => {
          try {
            const data = JSON.parse(msgEvent.data) as {
              type?: string;
              text?: string;
              message?: string;
            };
            if (data.type === 'ready') {
              socketReady = true;
              while (pendingFrames.length > 0 && ws.readyState === WebSocket.OPEN) {
                const frame = pendingFrames.shift();
                if (frame) ws.send(JSON.stringify({ audio: frame }));
              }
            } else if (data.type === 'interim' && data.text) {
              interimCbRef.current(data.text);
            } else if (data.type === 'final' && data.text) {
              finalCbRef.current(data.text);
            } else if (data.type === 'error' && data.message) {
              errCbRef.current(data.message);
              stopListening();
            }
          } catch {
            // ignore
          }
        };

        ws.onerror = () => {
          errCbRef.current('Live transcription socket failed. Switching to manual/offline mode.');
          stopListening();
        };
        ws.onclose = () => {
          // Server-initiated close (idle/max-duration/auth). Intentional stops clear wsRef first.
          if (wsRef.current === ws) {
            stopListening();
          }
        };

        setIsListening(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to start audio capture.';
        errCbRef.current(msg);
        stopListening();
      }
    },
    [stopListening]
  );

  useEffect(() => {
    return () => stopListening();
  }, [stopListening]);

  return {
    isListening,
    audioSource,
    inputLevel,
    startListening,
    stopListening,
  };
}

export function useLiveVoiceCoach(options: {
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onError: (msg: string) => void;
}) {
  const [isActive, setIsActive] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);

  const inCb = useRef(options.onInputTranscript);
  const outCb = useRef(options.onOutputTranscript);
  const errCb = useRef(options.onError);
  inCb.current = options.onInputTranscript;
  outCb.current = options.onOutputTranscript;
  errCb.current = options.onError;

  const stop = useCallback(() => {
    try {
      processorRef.current?.disconnect();
    } catch {
      // ignore
    }
    processorRef.current = null;

    try {
      inputCtxRef.current?.close();
    } catch {
      // ignore
    }
    inputCtxRef.current = null;

    try {
      outputCtxRef.current?.close();
    } catch {
      // ignore
    }
    outputCtxRef.current = null;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }

    nextStartTimeRef.current = 0;
    setIsConnecting(false);
    setIsActive(false);
  }, []);

  const start = useCallback(async () => {
    stop();
    setIsConnecting(true);

    try {
      // Create both contexts synchronously in the tap handler (iOS Safari).
      const inputCtx = createGestureAudioContext();
      const outputCtx = createGestureAudioContext(24000);
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      if (inputCtx.state === 'suspended') {
        await inputCtx.resume();
      }
      if (outputCtx.state === 'suspended') {
        await outputCtx.resume();
      }
      nextStartTimeRef.current = outputCtx.currentTime;

      const ws = new WebSocket(liveSocketUrl('/ws/live'));
      wsRef.current = ws;
      let sessionReady = false;
      ws.onopen = () => {
        void sendAuthFrame(ws);
      };

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;
      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.onaudioprocess = (event) => {
        // Audio is only sent after the server has authenticated and opened the session.
        if (sessionReady && wsRef.current?.readyState === WebSocket.OPEN) {
          const downsampled = downsampleBuffer(
            event.inputBuffer.getChannelData(0),
            inputCtx.sampleRate,
            16000
          );
          const base64 = float32ToInt16Base64(downsampled);
          wsRef.current.send(JSON.stringify({ audio: base64 }));
        }
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as {
            type?: string;
            audio?: string;
            text?: string;
            message?: string;
          };
          if (data.type === 'ready') {
            sessionReady = true;
            setIsConnecting(false);
            setIsActive(true);
          } else if (data.type === 'inputTranscript' && data.text) {
            inCb.current(data.text);
          } else if (data.type === 'outputTranscript' && data.text) {
            outCb.current(data.text);
          } else if (data.type === 'audio' && data.audio && outputCtxRef.current) {
            const ctx = outputCtxRef.current;
            const samples = base64PcmToFloat32(data.audio);
            const buffer = ctx.createBuffer(1, samples.length, 24000);
            buffer.getChannelData(0).set(samples);
            const node = ctx.createBufferSource();
            node.buffer = buffer;
            node.connect(ctx.destination);
            const startAt = Math.max(ctx.currentTime, nextStartTimeRef.current);
            node.start(startAt);
            nextStartTimeRef.current = startAt + buffer.duration;
          } else if (data.type === 'interrupted' && outputCtxRef.current) {
            nextStartTimeRef.current = outputCtxRef.current.currentTime;
          } else if (data.type === 'error' && data.message) {
            errCb.current(data.message);
            stop();
          }
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        errCb.current('Unable to connect to Gemini Live voice session.');
        stop();
      };
      ws.onclose = () => {
        if (wsRef.current === ws) {
          stop();
        }
      };
    } catch (err) {
      errCb.current(err instanceof Error ? err.message : 'Microphone access failed.');
      stop();
    }
  }, [stop]);

  useEffect(() => {
    return () => stop();
  }, [stop]);

  return {
    isActive,
    isConnecting,
    start,
    stop,
  };
}
