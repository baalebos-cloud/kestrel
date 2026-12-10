/**
 * Microphone/tab capture → 16 kHz mono Int16 PCM chunks.
 * Prefers an AudioWorklet (off the main thread); falls back to the deprecated
 * ScriptProcessorNode on browsers without AudioWorklet support.
 */
import workletUrl from './pcmCaptureWorklet.ts?worker&url';
import { PcmDownsampler } from './pcmDownsampler';

export type PcmChunkHandler = (pcm: ArrayBuffer, rms: number) => void;

export interface PcmCaptureHandle {
  readonly mode: 'worklet' | 'script-processor';
  stop(): void;
}

const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

export async function startPcmCapture(
  ctx: AudioContext,
  stream: MediaStream,
  onChunk: PcmChunkHandler
): Promise<PcmCaptureHandle> {
  const source = ctx.createMediaStreamSource(stream);
  // Keep the capture node pulled by the graph without playing the mic back.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);

  if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
    try {
      await ctx.audioWorklet.addModule(workletUrl);
      const node = new AudioWorkletNode(ctx, 'pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: { targetRate: TARGET_RATE, chunkSamples: CHUNK_SAMPLES },
      });
      node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        onChunk(event.data.pcm, event.data.rms);
      };
      source.connect(node);
      node.connect(sink);
      return {
        mode: 'worklet',
        stop() {
          node.port.onmessage = null;
          safeDisconnect(source);
          safeDisconnect(node);
          safeDisconnect(sink);
        },
      };
    } catch {
      // Fall through to ScriptProcessor (e.g. module load blocked).
    }
  }

  const downsampler = new PcmDownsampler(ctx.sampleRate, TARGET_RATE, CHUNK_SAMPLES);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (event) => {
    downsampler.push(event.inputBuffer.getChannelData(0), (pcm, rms) => onChunk(pcm.buffer as ArrayBuffer, rms));
  };
  source.connect(processor);
  processor.connect(sink);
  return {
    mode: 'script-processor',
    stop() {
      processor.onaudioprocess = null;
      safeDisconnect(source);
      safeDisconnect(processor);
      safeDisconnect(sink);
    },
  };
}

function safeDisconnect(node: AudioNode) {
  try {
    node.disconnect();
  } catch {
    // already disconnected
  }
}
