import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
  Type,
} from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

function getAiClient(apiVersion?: string): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the environment.');
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isTransientError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  return (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('high demand') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.includes('429') ||
    raw.includes('ECONNRESET') ||
    raw.includes('ETIMEDOUT')
  );
}

async function withModelFailover<T>(
  primaryModel: string,
  fallbackModel: string,
  run: (modelToUse: string) => Promise<T>
): Promise<{ result: T; modelUsed: string }> {
  try {
    const result = await run(primaryModel);
    return { result, modelUsed: primaryModel };
  } catch (err) {
    if (!isTransientError(err)) {
      throw err;
    }
    // Brief jitter retry on primary, then immediate failover to fallback model
    await new Promise((r) => setTimeout(r, 250));
    try {
      const result = await run(primaryModel);
      return { result, modelUsed: primaryModel };
    } catch (retryErr) {
      if (!isTransientError(retryErr) || fallbackModel === primaryModel) {
        throw retryErr;
      }
      const result = await run(fallbackModel);
      return { result, modelUsed: fallbackModel };
    }
  }
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('403')) {
    return {
      status: 403,
      message: 'API key permission issue. Please verify your key in Settings > Secrets.',
    };
  }
  if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.includes('high demand')) {
    return {
      status: 503,
      message:
        'Gemini is experiencing a brief traffic spike right now. Please retry in a couple of seconds or use Offline Vault mode.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached. Switch to Offline Vault mode or retry shortly.',
    };
  }
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return {
      status: 503,
      message: 'Gemini API key is unavailable. Offline Vault mode remains ready.',
    };
  }
  // Extract clean message if error string is JSON-wrapped or contains embedded JSON
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        return { status: 500, message: parsed.error.message };
      }
    } catch {
      // Not valid JSON
    }
  }
  return { status: 500, message: raw || 'Unexpected server error.' };
}

interface ResumePayload {
  fullName?: string;
  targetRole?: string;
  summary?: string;
  coreSkills?: string[];
  projects?: Array<{ name: string; impact: string; techStack?: string[] }>;
  rawText?: string;
}

function buildResumeContextBlock(resume?: ResumePayload | null): string {
  if (!resume) {
    return 'No candidate resume uploaded yet. Provide crisp, senior-level general engineering examples.';
  }
  const projectLines = (resume.projects || [])
    .slice(0, 5)
    .map(
      (p) =>
        `- ${p.name}: ${p.impact}${p.techStack?.length ? ` [${p.techStack.join(', ')}]` : ''}`
    )
    .join('\n');

  return [
    `Candidate: ${resume.fullName || 'Candidate'}`,
    `Target Role: ${resume.targetRole || 'Software Engineer'}`,
    resume.summary ? `Summary: ${resume.summary}` : '',
    resume.coreSkills?.length ? `Core Skills: ${resume.coreSkills.join(', ')}` : '',
    projectLines ? `Key Projects:\n${projectLines}` : '',
    resume.rawText ? `Resume Excerpt:\n${resume.rawText.slice(0, 3500)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, hasKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  // 1. Resume Parsing (fast extraction with gemini-3.1-flash-lite, supports plain text & PDF inlineData)
  app.post('/api/resume/parse', async (req, res) => {
    try {
      const { rawText, fileBase64, mimeType, targetRole } = req.body as {
        rawText?: string;
        fileBase64?: string;
        mimeType?: string;
        targetRole?: string;
      };

      if ((!rawText || !rawText.trim()) && !fileBase64) {
        res.status(400).json({ error: 'Resume text or PDF file is required.' });
        return;
      }

      const ai = getAiClient();
      const promptSuffix = `Extract structured interview context from this candidate resume.${
        targetRole ? ` Target Role override: ${targetRole}.` : ''
      } Also include "extractedText": a clean, plain-text, human-readable version of the resume (not JSON, no markdown code blocks).`;

      const contents = fileBase64
        ? {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'application/pdf',
                  data: fileBase64,
                },
              },
              { text: promptSuffix },
            ],
          }
        : `${promptSuffix}\n\nResume:\n${(rawText || '').slice(0, 12000)}`;

      const { result: response, modelUsed } = await withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  modelToUse === 'gemini-3.1-flash-lite'
                    ? ThinkingLevel.MINIMAL
                    : ThinkingLevel.LOW,
              },
              systemInstruction:
                'You extract concise, factual resume highlights for live interview grounding. Return strictly valid JSON matching the schema.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  fullName: { type: Type.STRING },
                  targetRole: { type: Type.STRING },
                  yearsExperience: { type: Type.STRING },
                  summary: { type: Type.STRING },
                  extractedText: { type: Type.STRING },
                  coreSkills: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  projects: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        impact: { type: Type.STRING },
                        techStack: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                        },
                      },
                    },
                  },
                },
              },
            },
          })
      );

      const parsed = safeParseJsonServer<Record<string, unknown>>(response.text, {});
      res.json({ profile: parsed, modelUsed });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 2. Automatic Question Detection from Rolling Audio Transcript (gemini-3.1-flash-lite)
  app.post('/api/interview/detect-question', async (req, res) => {
    try {
      const { transcriptWindow, recentlyAnswered } = req.body as {
        transcriptWindow?: string;
        recentlyAnswered?: string[];
      };

      if (!transcriptWindow || transcriptWindow.trim().length < 12) {
        res.json({ hasNewQuestion: false, question: null });
        return;
      }

      const ai = getAiClient();
      const { result: response } = await withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: `Analyze this live interviewer speech transcript window and determine if the interviewer has just asked or prompted a new substantive interview question (technical coding, behavioral, or system design) that is NOT in the already-answered list.\n\nAlready answered:\n${JSON.stringify(
              recentlyAnswered || []
            )}\n\nLatest transcript window:\n"${transcriptWindow.slice(-1600)}"`,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  modelToUse === 'gemini-3.1-flash-lite'
                    ? ThinkingLevel.MINIMAL
                    : ThinkingLevel.LOW,
              },
              systemInstruction:
                'Be conservative against filler chatter ("okay", "sounds good", "can you hear me?"). Only flag hasNewQuestion=true when a real interview question or technical prompt is clear and complete.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  hasNewQuestion: { type: Type.BOOLEAN },
                  question: { type: Type.STRING },
                  category: { type: Type.STRING },
                },
              },
            },
          })
      );

      const parsed = safeParseJsonServer<{
        hasNewQuestion?: boolean;
        question?: string;
        category?: string;
      }>(response.text, { hasNewQuestion: false });
      res.json(parsed);
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

function safeParseJsonServer<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T;
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

function getPreferredCategory(mode: string, question: string): string {
  if (mode === 'technical' || mode === 'behavioral' || mode === 'system_design') {
    return mode;
  }
  const q = question.toLowerCase();
  if (/\b(tell me about|conflict|mistake|challenge|leadership|stakeholder|disagree)\b/.test(q)) {
    return 'behavioral';
  }
  if (/\b(implement|write a function|leetcode|o\(1\)|o\(n|lru cache|binary tree|algorithm)\b/.test(q)) {
    return 'technical';
  }
  if (/\b(design|architect|scale|rate limiter|distributed|throughput|latency|system)\b/.test(q)) {
    return 'system_design';
  }
  return 'technical';
}

  // 3. Real-Time Interview Answer Generation
  // Low-latency mode uses gemini-3.1-flash-lite; Deep Thinking mode uses gemini-4-hydrogen with ThinkingLevel.HIGH (no maxOutputTokens)
  app.post('/api/interview/answer', async (req, res) => {
    try {
      const {
        question,
        mode = 'auto',
        resume,
        deepThinking = false,
        conversationContext = [],
      } = req.body as {
        question?: string;
        mode?: string;
        resume?: ResumePayload | null;
        deepThinking?: boolean;
        conversationContext?: string[];
      };

      if (!question || !question.trim()) {
        res.status(400).json({ error: 'Question text is required.' });
        return;
      }

      const ai = getAiClient();
      const model = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const resolvedCategory = getPreferredCategory(mode, question);
      const resumeBlock = buildResumeContextBlock(resume);
      const recentContext =
        conversationContext.length > 0
          ? `\nRecent context:\n${conversationContext.slice(-4).join('\n')}`
          : '';

      const categoryInstructions =
        resolvedCategory === 'technical'
          ? `Include "codeSnippet": { "language": "typescript", "code": "...concise <20 lines...", "complexity": "Time: O(...) · Space: O(...)" }.`
          : resolvedCategory === 'behavioral'
          ? `Include "starBreakdown": { "situation": "...", "task": "...", "action": "...", "result": "..." } referencing the candidate resume.`
          : `Include "architectureDiagram": { "title": "...", "nodes": [{ "id": "n1", "label": "...", "tier": "client|edge|service|async|data", "detail": "short" }], "edges": [{ "from": "n1", "to": "n2", "label": "short" }] } with 5 nodes and 4-5 edges.`;

      const promptText = `Interviewer Question: "${question}"
Target Category: ${resolvedCategory}

Candidate Resume Context:
${resumeBlock}${recentContext}

Return a single compact JSON object with keys:
- "question": string
- "category": "${resolvedCategory}"
- "spokenAnswer": string (90-130 words, natural conversational first-person to read aloud on a teleprompter)
- "keyBullets": array of 3-4 short strings (<= 10 words each)
- "coachingTips": array of 1-2 short strings
${categoryInstructions}`;

      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

      const { result: response, modelUsed } = await withModelFailover(
        primaryModel,
        fallbackModel,
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: promptText,
            config: {
              ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                : modelToUse === 'gemini-3.1-flash-lite'
                ? {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                    maxOutputTokens: 1500,
                  }
                : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
              systemInstruction:
                'You are Kestrel, a low-latency interview teleprompter. Output ONLY valid, compact JSON matching the requested fields. Never loop or emit trailing whitespace.',
              responseMimeType: 'application/json',
            },
          })
      );

      const payload = safeParseJsonServer<Record<string, unknown>>(response.text, {
        question,
        category: resolvedCategory,
        spokenAnswer:
          'Start by stating your core assumptions and constraints clearly, then walk through the primary mechanism and key trade-offs.',
        keyBullets: ['Clarify constraints first', 'Explain trade-offs clearly'],
        coachingTips: ['Speak at a steady conversational pace.'],
      });
      res.json({
        answer: payload,
        modelUsed,
        deepThinking,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 3b. Real-Time Streaming Teleprompter Answer (SSE) — delivers opening spoken words in ~1-2s
  app.post('/api/interview/answer-stream', async (req, res) => {
    const {
      question,
      mode = 'auto',
      resume,
      deepThinking = false,
      conversationContext = [],
    } = req.body as {
      question?: string;
      mode?: string;
      resume?: ResumePayload | null;
      deepThinking?: boolean;
      conversationContext?: string[];
    };

    if (!question || !question.trim()) {
      res.status(400).json({ error: 'Question text is required.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
      }
    });

    const sendEvent = (event: string, data: unknown) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const ai = getAiClient();
      const resolvedCategory = getPreferredCategory(mode, question);
      const resumeBlock = buildResumeContextBlock(resume);
      const recentContext =
        conversationContext.length > 0
          ? `\nRecent context:\n${conversationContext.slice(-4).join('\n')}`
          : '';

      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

      const spokenPrompt = `Interviewer Question: "${question}"
Category: ${resolvedCategory}
Candidate Context:
${resumeBlock}${recentContext}

Write ONLY the natural, first-person spoken answer (85-120 words) that the candidate can read smoothly aloud on a teleprompter. Start immediately with the direct answer—no preamble, no markdown, no bullet points.`;

      // Fire structured enrichment (bullets + code/STAR/diagram) concurrently so it arrives right as you finish reading the opener
      const categoryInstructions =
        resolvedCategory === 'technical'
          ? `Include "codeSnippet": { "language": "typescript", "code": "...concise <20 lines...", "complexity": "Time: O(...) · Space: O(...)" }.`
          : resolvedCategory === 'behavioral'
          ? `Include "starBreakdown": { "situation": "...", "task": "...", "action": "...", "result": "..." } referencing the candidate resume.`
          : `Include "architectureDiagram": { "title": "...", "nodes": [{ "id": "n1", "label": "...", "tier": "client|edge|service|async|data", "detail": "short" }], "edges": [{ "from": "n1", "to": "n2", "label": "short" }] } with 5 nodes and 4-5 edges.`;

      const metaPromise = withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: `Question: "${question}"\nCategory: ${resolvedCategory}\nResume:\n${resumeBlock}\n\nReturn compact JSON with:\n- "keyBullets": 3-4 short strings (<= 10 words each)\n- "coachingTips": 1-2 short strings\n${categoryInstructions}`,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  modelToUse === 'gemini-3.1-flash-lite'
                    ? ThinkingLevel.MINIMAL
                    : ThinkingLevel.LOW,
              },
              ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 900 } : {}),
              systemInstruction:
                'Return ONLY compact valid JSON with the requested cues and technical/STAR/diagram artifact.',
              responseMimeType: 'application/json',
            },
          })
      ).catch(() => null);

      const streamResult = await withModelFailover(
        primaryModel,
        fallbackModel,
        (modelToUse) =>
          ai.models.generateContentStream({
            model: modelToUse,
            contents: spokenPrompt,
            config: {
              ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                : modelToUse === 'gemini-3.1-flash-lite'
                ? {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                    maxOutputTokens: 320,
                  }
                : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
              systemInstruction:
                'You are Kestrel, an ultra-low-latency live interview teleprompter. Speak in clean, conversational first-person prose ready to be read aloud immediately.',
            },
          })
      );

      let fullSpoken = '';
      for await (const chunk of streamResult.result) {
        if (clientClosed) break;
        const textPart = chunk.text || '';
        if (textPart) {
          fullSpoken += textPart;
          sendEvent('chunk', { text: textPart });
        }
      }

      if (clientClosed) {
        if (!res.writableEnded) res.end();
        return;
      }

      const metaRes = await metaPromise;
      const metaJson = metaRes
        ? safeParseJsonServer<Record<string, unknown>>(metaRes.result.text, {})
        : {};

      sendEvent('done', {
        answer: {
          ...metaJson,
          question,
          category: resolvedCategory,
          spokenAnswer: fullSpoken.trim(),
        },
        modelUsed: streamResult.modelUsed,
        deepThinking,
      });
      if (!res.writableEnded) res.end();
    } catch (err) {
      const { message } = formatGeminiError(err);
      sendEvent('error', { error: message });
      if (!res.writableEnded) res.end();
    }
  });

  // 4. Audio Transcription Endpoint using gemini-3.5-transcribe
  app.post('/api/interview/transcribe', async (req, res) => {
    try {
      const { audioBase64, mimeType = 'audio/webm' } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };

      if (!audioBase64) {
        res.status(400).json({ error: 'Audio payload is required.' });
        return;
      }

      const ai = getAiClient('v1beta');
      const { result: response, modelUsed } = await withModelFailover(
        'gemini-3.5-transcribe',
        'gemini-3.1-flash-lite',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: audioBase64,
                  },
                },
                {
                  text: 'Transcribe the spoken audio accurately with clean punctuation. Return only the spoken words.',
                },
              ],
            },
          })
      );

      res.json({
        transcript: (response.text || '').trim(),
        modelUsed,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 5. Multi-Turn Interview Coaching Chat (gemini-4-hydrogen / gemini-3.1-flash-lite with automatic failover)
  app.post('/api/interview/chat', async (req, res) => {
    try {
      const {
        history = [],
        message,
        resume,
        deepThinking = false,
      } = req.body as {
        history?: Array<{ role: 'user' | 'assistant'; text: string }>;
        message?: string;
        resume?: ResumePayload | null;
        deepThinking?: boolean;
      };

      if (!message || !message.trim()) {
        res.status(400).json({ error: 'Message is required.' });
        return;
      }

      const ai = getAiClient();
      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
      const resumeBlock = buildResumeContextBlock(resume);

      const chatHistory = history.slice(-14).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.text }],
      }));

      const { result: response, modelUsed } = await withModelFailover(
        primaryModel,
        fallbackModel,
        async (modelToUse) => {
          const chat = ai.chats.create({
            model: modelToUse,
            history: chatHistory,
            config: {
              ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                : modelToUse === 'gemini-3.1-flash-lite'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
                : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
              systemInstruction: `You are Kestrel, an elite personal interview coach grounded in the candidate's resume.\n\n${resumeBlock}\n\nProvide clear, tactical, high-signal advice for technical coding, behavioral STAR framing, and system design trade-offs. Keep formatting crisp with concrete code or numbered steps when useful.`,
            },
          });
          return chat.sendMessage({ message });
        }
      );

      res.json({
        reply: response.text || '',
        modelUsed,
        deepThinking,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  const server = http.createServer(app);

  // WebSocket Bridges for Live API (gemini-3.8-live & gemini-3.5-transcribe-live)
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '';
    if (reqUrl.startsWith('/ws/live') || reqUrl.startsWith('/ws/transcribe')) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', async (clientWs: WebSocket, req) => {
    const reqUrl = req.url || '';
    const isTranscribeOnly = reqUrl.startsWith('/ws/transcribe');
    let session: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;

    try {
      const ai = getAiClient('v1beta');

      if (isTranscribeOnly) {
        session = await ai.live.connect({
          model: 'gemini-3.5-transcribe-live',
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
                clientWs.send(
                  JSON.stringify({
                    type: 'interim',
                    text: content.interimInputTranscription.text,
                  })
                );
              }
              if (content?.inputTranscription?.text) {
                clientWs.send(
                  JSON.stringify({
                    type: 'final',
                    text: content.inputTranscription.text,
                  })
                );
              }
            },
            onerror: (err: unknown) => {
              clientWs.send(
                JSON.stringify({
                  type: 'error',
                  message: err instanceof Error ? err.message : 'Live transcription error',
                })
              );
            },
          },
        });
      } else {
        session = await ai.live.connect({
          model: 'gemini-3.8-live',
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
                clientWs.send(
                  JSON.stringify({
                    type: 'inputTranscript',
                    text: content.inputTranscription.text,
                  })
                );
              }
              if (content?.outputTranscription?.text) {
                clientWs.send(
                  JSON.stringify({
                    type: 'outputTranscript',
                    text: content.outputTranscription.text,
                  })
                );
              }
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  clientWs.send(
                    JSON.stringify({
                      type: 'audio',
                      audio: part.inlineData.data,
                    })
                  );
                }
              }
              if (content?.interrupted) {
                clientWs.send(JSON.stringify({ type: 'interrupted' }));
              }
            },
            onerror: (err: unknown) => {
              clientWs.send(
                JSON.stringify({
                  type: 'error',
                  message: err instanceof Error ? err.message : 'Live voice session error',
                })
              );
            },
          },
        });
      }

      clientWs.send(
        JSON.stringify({
          type: 'ready',
          model: isTranscribeOnly ? 'gemini-3.5-transcribe-live' : 'gemini-3.8-live',
        })
      );
    } catch (err) {
      const { message } = formatGeminiError(err);
      clientWs.send(JSON.stringify({ type: 'error', message }));
      clientWs.close();
      return;
    }

    clientWs.on('message', (rawData) => {
      if (!session) return;
      try {
        const msg = JSON.parse(rawData.toString()) as {
          audio?: string;
          text?: string;
        };
        if (msg.audio) {
          session.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (msg.text) {
          session.sendRealtimeInput({ text: msg.text });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    clientWs.on('close', () => {
      try {
        session?.close();
      } catch {
        // Ignore cleanup errors
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*path}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Kestrel Interview Copilot running on http://0.0.0.0:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
