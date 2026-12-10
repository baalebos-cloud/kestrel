import { drainer } from '../lifecycle.ts';
import { liveSessionsActive } from '../metrics.ts';
import { MODELS } from '../config.ts';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import {
  ConcurrentSessionRegistry,
  isAllowedOrigin,
  loadWsLimits,
  MessageRateGuard,
  parseAllowedOrigins,
  parseAuthFrame,
} from '../wsGuard.ts';
import { getAuthPolicy, verifyBearerToken } from '../auth.ts';
import { getAiClient } from '../llm/gemini.ts';
import { toClientError } from '../errors.ts';

export function attachLiveBridge(server: http.Server): void {
  // WebSocket Bridges for Live API (gemini-3.8-live & gemini-3.5-transcribe-live)
  const wsLimits = loadWsLimits();
  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const wsSessions = new ConcurrentSessionRegistry();
  const wss = new WebSocketServer({ noServer: true, maxPayload: wsLimits.maxPayloadBytes });

  const rejectUpgrade = (socket: import('stream').Duplex, status: string) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '';
    const pathname = reqUrl.split('?')[0];
    if (pathname !== '/ws/live' && pathname !== '/ws/transcribe') {
      return; // Leave other upgrades (e.g. Vite HMR in development) untouched.
    }
    if (getAuthPolicy().mode === 'unavailable' || drainer.draining) {
      rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    if (!isAllowedOrigin(request.headers.origin, request.headers.host, allowedOrigins)) {
      rejectUpgrade(socket, '403 Forbidden');
      return;
    }
    // Authentication happens on the first frame (see below) so the Firebase ID
    // token never appears in URLs or access logs.
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  const sendJson = (ws: WebSocket, payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  const authenticateSocket = (clientWs: WebSocket): Promise<string> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clientWs.off('message', onFirstMessage);
        reject(new Error('Authentication timed out.'));
      }, wsLimits.authTimeoutMs);
      const onFirstMessage = async (raw: unknown) => {
        clearTimeout(timer);
        const token = parseAuthFrame(raw);
        if (token === null) {
          reject(new Error('First frame must be an auth frame.'));
          return;
        }
        const policy = getAuthPolicy();
        if (policy.mode === 'disabled') {
          resolve('anonymous-dev');
          return;
        }
        try {
          const uid = await verifyBearerToken(`Bearer ${token}`);
          if (!uid) throw new Error('Unauthorized.');
          resolve(uid);
        } catch {
          reject(new Error('Invalid or expired authentication token.'));
        }
      };
      clientWs.once('message', onFirstMessage);
    });

  async function openLiveSession(clientWs: WebSocket, isTranscribeOnly: boolean, onUpstreamClose: () => void) {
    const ai = getAiClient('v1beta');
    if (isTranscribeOnly) {
      return ai.live.connect({
        model: MODELS.transcribeLive,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: {
            languageCodes: [],
          },
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (content?.interimInputTranscription?.text) {
              sendJson(clientWs, { type: 'interim', text: content.interimInputTranscription.text });
            }
            if (content?.inputTranscription?.text) {
              sendJson(clientWs, { type: 'final', text: content.inputTranscription.text });
            }
          },
          onerror: (err: unknown) => {
            sendJson(clientWs, {
              type: 'error',
              message: err instanceof Error ? err.message : 'Live transcription error',
            });
          },
          onclose: onUpstreamClose,
        },
      });
    }
    return ai.live.connect({
      model: MODELS.live,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } },
        },
        systemInstruction:
          'You are a concise, calm mock interviewer and interview coach. Listen to the candidate, ask sharp follow-up questions, and provide brief constructive feedback.',
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          const content = message.serverContent;
          if (content?.inputTranscription?.text) {
            sendJson(clientWs, { type: 'inputTranscript', text: content.inputTranscription.text });
          }
          if (content?.outputTranscription?.text) {
            sendJson(clientWs, { type: 'outputTranscript', text: content.outputTranscription.text });
          }
          for (const part of content?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              sendJson(clientWs, { type: 'audio', audio: part.inlineData.data });
            }
          }
          if (content?.interrupted) {
            sendJson(clientWs, { type: 'interrupted' });
          }
        },
        onerror: (err: unknown) => {
          sendJson(clientWs, {
            type: 'error',
            message: err instanceof Error ? err.message : 'Live voice session error',
          });
        },
        onclose: onUpstreamClose,
      },
    });
  }

  wss.on('connection', async (clientWs: WebSocket, req) => {
    const isTranscribeOnly = (req.url || '').startsWith('/ws/transcribe');
    let session: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    let sessionKey: string | null = null;
    let closed = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let isAlive = true;

    const sessionKind = isTranscribeOnly ? 'transcribe' : 'live';
    let countedAsActive = false;
    // Live sessions can last 90 minutes, so a drain closes them at once with
    // 1012 (Service Restart) and the client reconnects to a healthy instance.
    let releaseDrain: () => void = () => {};

    const shutdown = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      releaseDrain();
      if (countedAsActive) {
        countedAsActive = false;
        liveSessionsActive.dec({ kind: sessionKind });
      }
      timers.forEach((t) => clearTimeout(t));
      clearTimeout(idleTimer);
      clearInterval(heartbeat);
      if (sessionKey) wsSessions.release(sessionKey);
      try {
        session?.close();
      } catch {
        // Ignore cleanup errors
      }
      session = null;
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(code, reason.slice(0, 120));
      }
    };

    releaseDrain = drainer.register({
      immediate: true,
      close: () => {
        sendJson(clientWs, { type: 'error', message: 'Server is restarting. Reconnecting...', code: 'SERVER_RESTARTING' });
        shutdown(1012, 'Service restart');
      },
    });

    const armIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        sendJson(clientWs, { type: 'error', message: 'Live session closed after inactivity.' });
        shutdown(4008, 'Idle timeout');
      }, wsLimits.idleTimeoutMs);
    };

    clientWs.on('pong', () => {
      isAlive = true;
    });
    const heartbeat = setInterval(() => {
      if (!isAlive) {
        clientWs.terminate();
        shutdown(1001, 'Heartbeat lost');
        return;
      }
      isAlive = false;
      try {
        clientWs.ping();
      } catch {
        // Socket already gone
      }
    }, wsLimits.heartbeatMs);
    clientWs.on('close', () => shutdown(1000, 'Client closed'));
    clientWs.on('error', () => shutdown(1011, 'Socket error'));

    let uid: string;
    try {
      uid = await authenticateSocket(clientWs);
    } catch (err) {
      sendJson(clientWs, {
        type: 'error',
        message: err instanceof Error ? err.message : 'Unauthorized.',
      });
      shutdown(4401, 'Unauthorized');
      return;
    }
    if (closed) return;

    const principal = `uid:${uid}`;
    if (!wsSessions.tryAcquire(principal, wsLimits.maxConcurrentPerUser)) {
      sendJson(clientWs, {
        type: 'error',
        message: 'Too many live sessions open. Close another Kestrel tab and retry.',
      });
      shutdown(4429, 'Too many sessions');
      return;
    }
    sessionKey = principal;

    timers.push(
      setTimeout(() => {
        sendJson(clientWs, {
          type: 'error',
          message: 'Live session reached its maximum duration. Start listening again to continue.',
        });
        shutdown(4000, 'Max session duration');
      }, wsLimits.maxSessionMs)
    );
    armIdleTimer();

    const rateGuard = new MessageRateGuard(wsLimits.maxMessagesPerSecond);
    clientWs.on('message', (rawData, isBinary) => {
      armIdleTimer();
      if (!rateGuard.allow()) {
        sendJson(clientWs, { type: 'error', message: 'Audio stream rate exceeded.' });
        shutdown(1008, 'Rate limit');
        return;
      }
      if (!session) return;
      if (isBinary) {
        // Binary frames are raw 16-bit little-endian PCM @ 16 kHz from the capture worklet.
        const pcm = Buffer.isBuffer(rawData)
          ? rawData
          : Array.isArray(rawData)
          ? Buffer.concat(rawData)
          : Buffer.from(rawData);
        if (pcm.length === 0 || pcm.length % 2 !== 0) return;
        session.sendRealtimeInput({
          audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
        });
        return;
      }
      // Legacy JSON frames ({ audio: base64 } / { text }) from older cached clients.
      try {
        const msg = JSON.parse(rawData.toString()) as {
          audio?: unknown;
          text?: unknown;
        };
        if (typeof msg.audio === 'string' && msg.audio) {
          session.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (typeof msg.text === 'string' && msg.text) {
          session.sendRealtimeInput({ text: msg.text.slice(0, 4000) });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    try {
      const opened = await openLiveSession(clientWs, isTranscribeOnly, () => {
        sendJson(clientWs, { type: 'error', message: 'Live model session ended.' });
        shutdown(1011, 'Upstream closed');
      });
      if (closed) {
        try {
          opened.close();
        } catch {
          // Ignore cleanup errors
        }
        return;
      }
      session = opened;
      countedAsActive = true;
      liveSessionsActive.inc({ kind: sessionKind });
      sendJson(clientWs, {
        type: 'ready',
        model: isTranscribeOnly ? MODELS.transcribeLive : MODELS.live,
      });
    } catch (err) {
      const { code, message } = toClientError(err, 'ws/live');
      sendJson(clientWs, { type: 'error', message, code });
      shutdown(1011, 'Upstream connect failed');
    }
  });
}
