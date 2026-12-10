import { drainer } from '../lifecycle.ts';
import { failoverReason, providerOfModel, recordGeminiUsage } from '../llm/telemetry.ts';
import { providerFailovers, timeToFirstToken } from '../metrics.ts';
import { AnswerRequestSchema, AnswerStreamRequestSchema } from '../../src/shared/apiSchemas.ts';
import { validateBody } from '../validate.ts';
import { ProviderCooldownError, ProviderNotConfiguredError } from '../../src/utils/providerErrors.ts';
import { MODELS } from '../config.ts';
import { ThinkingLevel } from '@google/genai';
import {
  buildConsultingContextBlock,
  resolveCoachingCategory,
} from '../../src/utils/consultingPrep.ts';
import { buildJobDescriptionContextBlock } from '../../src/utils/jobDescription.ts';
import {
  normalizeResumeProjects,
  safeTrimmedString,
} from '../../src/utils/profileSanitizer.ts';
import { withModelFailover } from '../../src/utils/modelFailover.ts';
import { DelimitedStreamParser, META_MARKER } from '../../src/utils/streamDelimiter.ts';
import {
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  streamWithOpenAiCompatibleFallback,
} from '../../src/utils/llmFallback.ts';
import type { ConsultingBrief, EngagementType, JobDescriptionProfile } from '../../src/types.ts';
import type { Express } from 'express';
import {
  geminiCooldown,
  hasGeminiKey,
  getAiClient,
  runTextWithGeminiOrFallback,
} from '../llm/gemini.ts';
import { safeParseJsonServer } from '../llm/json.ts';
import { toClientError } from '../errors.ts';
import {
  retrieveDatasetContextForPrompt,
  DATASET_RESYNC_RESPONSE,
  resolveRequestDataset,
} from '../datasetContext.ts';
import { buildResumeContextBlock, type ResumePayload } from '../prompts/resumeContext.ts';

export function registerAnswerRoutes(app: Express): void {
  // 3. Real-Time Interview & Consulting Answer Generation
  // Low-latency mode uses gemini-3.1-flash-lite; Deep Thinking mode uses gemini-4-hydrogen with ThinkingLevel.HIGH (no maxOutputTokens)
  app.post('/api/interview/answer', validateBody(AnswerRequestSchema), async (req, res) => {
    try {
      const {
        question,
        mode = 'auto',
        resume,
        deepThinking = false,
        conversationContext = [],
        engagementType = 'interview',
        consultingBrief = null,
        jobDescription = null,
      } = req.body as {
        question?: string;
        mode?: string;
        resume?: ResumePayload | null;
        deepThinking?: boolean;
        conversationContext?: string[];
        engagementType?: EngagementType;
        consultingBrief?: Partial<ConsultingBrief> | null;
        jobDescription?: Partial<JobDescriptionProfile> | null;
      };

      if (!question || !question.trim()) {
        res.status(400).json({ error: 'Question text is required.' });
        return;
      }
      const datasetEntries = resolveRequestDataset(req, req.body);
      if (!datasetEntries) {
        res.status(409).json(DATASET_RESYNC_RESPONSE);
        return;
      }

      const resolvedCategory = resolveCoachingCategory(mode, question, engagementType);
      const hasCandidateResume = Boolean(
        resume &&
          (Boolean(normalizeResumeProjects(resume.projects, 1).length) ||
            Boolean(safeTrimmedString(resume.summary)) ||
            Boolean(safeTrimmedString(resume.rawText)))
      );
      const resumeBlock = buildResumeContextBlock(resume, { compact: true });
      const consultingBlock =
        engagementType === 'consulting'
          ? buildConsultingContextBlock(consultingBrief, { compact: true })
          : '';
      const jdBlock =
        engagementType !== 'consulting'
          ? buildJobDescriptionContextBlock(jobDescription, { compact: true })
          : '';
      const datasetRetrieval = await retrieveDatasetContextForPrompt({
        question,
        categoryHint: resolvedCategory,
        entries: datasetEntries,
        hasCandidateResume,
        topK: 4,
      });
      const recentContext =
        conversationContext.length > 0
          ? `\nRecent context:\n${conversationContext.slice(-4).join('\n')}`
          : '';

      const categoryInstructions =
        resolvedCategory === 'technical'
          ? `Include "codeSnippet": { "language": "typescript", "code": "...concise <20 lines...", "complexity": "Time: O(...) · Space: O(...)" }.`
          : resolvedCategory === 'behavioral'
          ? `Include "starBreakdown": { "situation": "...", "task": "...", "action": "...", "result": "..." } referencing the candidate resume.`
          : resolvedCategory === 'system_design'
          ? `Include "architectureDiagram": { "title": "...", "nodes": [{ "id": "n1", "label": "...", "tier": "client|edge|service|async|data", "detail": "short" }], "edges": [{ "from": "n1", "to": "n2", "label": "short" }] } with 5 nodes and 4-5 edges.`
          : 'Focus on crisp strategic, vendor-comparison, or economic trade-offs (no codeSnippet or starBreakdown needed).';

      const isConsulting = engagementType === 'consulting';
      const promptText = `${isConsulting ? 'Client / Analyst Question' : 'Interviewer Question'}: "${question}"
Target Category: ${resolvedCategory}
Engagement Mode: ${isConsulting ? 'Paid Consulting / Expert Advisory Call' : 'Job Interview'}

${isConsulting ? 'Consultant Profile & Portfolio' : 'Candidate Resume & Imported Links Context'}:
${resumeBlock}${datasetRetrieval.promptBlock ? `\n\n${datasetRetrieval.promptBlock}` : ''}${
        consultingBlock ? `\n\nActive Consulting Call Brief:\n${consultingBlock}` : ''
      }${jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''}${recentContext}

${
  isConsulting
    ? 'Speak as a confident, independent senior technical consultant advising a client/investor peer-to-peer. Provide objective market, pricing, latency/TCO, and architectural trade-offs strictly from public facts and general engineering experience without disclosing any confidential employer/client data.'
    : 'STRICT FACTUAL GROUNDING: Claim ONLY job titles, employers, companies, products, technologies, and metrics explicitly present in Candidate Resume & Imported Links Context or PERSONAL GROUND TRUTH DATASET. Never invent job titles (for example, do not claim "AI Engineer" if Target Role is "Cloud Engineer"), never invent employers or fake percentage metrics, and for background/intro questions anchor directly on the Candidate Summary, Target Role, Core Skills, and Key Projects. Tailor terminology to Target Job Description when provided.'
}

Return a single compact JSON object with keys:
- "question": string
- "category": "${resolvedCategory}"
- "spokenAnswer": string (90-130 words, natural conversational first-person to read aloud on a teleprompter)
- "keyBullets": array of 3-4 short strings (<= 10 words each)
- "coachingTips": array of 1-2 short strings
${categoryInstructions}`;

      const primaryModel = deepThinking ? MODELS.reasoning : MODELS.fast;
      const fallbackModel = deepThinking ? MODELS.fast : MODELS.reasoning;

      const reqAbort = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) reqAbort.abort();
      });

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      const { text: rawAnswerText, modelUsed } = await runTextWithGeminiOrFallback({
        metricRoute: 'interview/answer',
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            primaryModel,
            fallbackModel,
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: promptText,
                config: {
                  abortSignal: signal,
                  ...(deepThinking && modelToUse === MODELS.reasoning
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                    : modelToUse === MODELS.fast
                    ? {
                        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                        maxOutputTokens: 1500,
                      }
                    : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
                  systemInstruction:
                    'You are Kestrel, a low-latency interview teleprompter. Output ONLY valid, compact JSON matching the requested fields. Never loop or emit trailing whitespace.',
                  responseMimeType: 'application/json',
                },
              }),
            {
              attemptTimeoutMs: hasExternalFallback
                ? deepThinking
                  ? 4200
                  : 2800
                : deepThinking
                ? 12000
                : 8000,
              fallbackTimeoutMs: hasExternalFallback
                ? deepThinking
                  ? 3000
                  : 2500
                : 12000,
              skipThirdAttempt: hasExternalFallback,
              externalSignal: reqAbort.signal,
            }
          );
        },
        systemInstruction:
          'You are Kestrel, a low-latency interview teleprompter. Output ONLY valid, compact JSON matching the requested fields.',
        prompt: promptText,
        jsonMode: true,
        maxTokens: deepThinking ? 2000 : 1400,
        fallbackTimeoutMs: 6500,
        externalSignal: reqAbort.signal,
      });

      const payload = safeParseJsonServer<Record<string, unknown>>(rawAnswerText, {
        question,
        category: resolvedCategory,
        spokenAnswer:
          'Start by stating your core assumptions and constraints clearly, then walk through the primary mechanism and key trade-offs.',
        keyBullets: ['Clarify constraints first', 'Explain trade-offs clearly'],
        coachingTips: ['Speak at a steady conversational pace.'],
      });
      res.json({
        answer: {
          ...payload,
          ...(datasetRetrieval.citations.length > 0
            ? { citations: datasetRetrieval.citations }
            : {}),
        },
        citations: datasetRetrieval.citations,
        modelUsed,
        deepThinking,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/interview/answer');
      res.status(status).json({ error: message, code });
    }
  });

  // 3b. Real-Time Streaming Teleprompter Answer (SSE) — Gemini primary with Groq -> OpenAI instant fallback
  app.post('/api/interview/answer-stream', validateBody(AnswerStreamRequestSchema), async (req, res) => {
    const requestStartedAt = performance.now();
    const {
      question,
      mode = 'auto',
      resume,
      deepThinking = false,
      conversationContext = [],
      engagementType = 'interview',
      consultingBrief = null,
      jobDescription = null,
      strictReground = false,
    } = req.body as {
      question?: string;
      mode?: string;
      resume?: ResumePayload | null;
      deepThinking?: boolean;
      conversationContext?: string[];
      engagementType?: EngagementType;
      consultingBrief?: Partial<ConsultingBrief> | null;
      jobDescription?: Partial<JobDescriptionProfile> | null;
      strictReground?: boolean;
    };

    if (!question || !question.trim()) {
      res.status(400).json({ error: 'Question text is required.' });
      return;
    }
    // Resolve before switching to SSE so a cache miss can still answer 409.
    const datasetEntries = resolveRequestDataset(req, req.body);
    if (!datasetEntries) {
      res.status(409).json(DATASET_RESYNC_RESPONSE);
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    const reqAbortController = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
        reqAbortController.abort();
      }
    });

    let firstChunkRecorded = false;
    let streamingModel = '';
    const sendEvent = (event: string, data: unknown) => {
      if (clientClosed || res.writableEnded) return;
      if (event === 'chunk' && !firstChunkRecorded) {
        firstChunkRecorded = true;
        timeToFirstToken.observe(
          { provider: providerOfModel(streamingModel) },
          (performance.now() - requestStartedAt) / 1000
        );
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // On SIGTERM, let this answer finish within the grace period; past it, end
    // the stream with an explicit retry signal rather than a dropped socket.
    const releaseDrain = drainer.register({
      immediate: false,
      close: () => {
        sendEvent('error', { error: 'Server is restarting. Please retry.', code: 'SERVER_RESTARTING' });
        clientClosed = true;
        reqAbortController.abort();
        if (!res.writableEnded) res.end();
      },
    });
    res.on('close', releaseDrain);

    // Real SSE ping events flush through HTTP/2 proxies and keep the client watchdog alive during failover
    sendEvent('ping', { stage: 'connecting' });
    const pingTimer = setInterval(() => {
      if (clientClosed || res.writableEnded) {
        clearInterval(pingTimer);
        return;
      }
      sendEvent('ping', { stage: 'waiting' });
    }, 2500);

    try {
      const isConsulting = engagementType === 'consulting';
      const hasCandidateResume = Boolean(
        resume &&
          (Boolean(normalizeResumeProjects(resume.projects, 1).length) ||
            Boolean(safeTrimmedString(resume.summary)) ||
            Boolean(safeTrimmedString(resume.rawText)))
      );
      const resolvedCategory = resolveCoachingCategory(mode, question, engagementType);
      const resumeBlock = buildResumeContextBlock(resume, { compact: true });
      const consultingBlock = isConsulting
        ? buildConsultingContextBlock(consultingBrief, { compact: true })
        : '';
      const jdBlock = !isConsulting
        ? buildJobDescriptionContextBlock(jobDescription, { compact: true })
        : '';
      const datasetRetrieval = await retrieveDatasetContextForPrompt({
        question,
        categoryHint: resolvedCategory,
        entries: datasetEntries,
        hasCandidateResume,
        topK: 4,
      });
      const recentContext =
        conversationContext.length > 0
          ? `\nRecent context:\n${conversationContext.slice(-3).join('\n')}`
          : '';

      const primaryModel = deepThinking ? MODELS.reasoning : MODELS.fast;
      const fallbackModel = deepThinking ? MODELS.fast : MODELS.reasoning;

      const categoryInstructions =
        resolvedCategory === 'technical'
          ? `Optionally include "codeSnippet": { "language": "typescript|python", "code": "...concise <14 lines...", "complexity": "Time: O(...) · Space: O(...)" } ONLY if code/syntax clarifies the answer.`
          : resolvedCategory === 'behavioral'
          ? `Include "starBreakdown": { "situation": "...", "task": "...", "action": "...", "result": "..." } referencing the candidate resume or retrieved STAR stories.`
          : resolvedCategory === 'system_design'
          ? `Include "architectureDiagram": { "title": "...", "nodes": [{ "id": "n1", "label": "...", "tier": "client|edge|service|async|data", "detail": "short" }], "edges": [{ "from": "n1", "to": "n2", "label": "short" }] } with 5 nodes and 4-5 edges.`
          : 'Do NOT include codeSnippet, starBreakdown, or architectureDiagram unless essential—just concise keyBullets and coachingTips.';

      // Single-stream prompt: delivers spoken answer FIRST (~0.5-1s TTFT), then compact <<<META>>> JSON in the same API call
      const unifiedPrompt = `${isConsulting ? 'Client / Analyst Question' : 'Interviewer Question'}: "${question}"
Category: ${resolvedCategory}
Engagement Mode: ${isConsulting ? 'Consulting / Expert Advisory Call' : 'Job Interview'}
${isConsulting ? 'Consultant Background (Portfolio & GitHub)' : 'Candidate Context (Resume, GitHub & Portfolio)'}:
${resumeBlock}${datasetRetrieval.promptBlock ? `\n\n${datasetRetrieval.promptBlock}` : ''}${
        consultingBlock ? `\n\nActive Consulting Call Brief:\n${consultingBlock}` : ''
      }${jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''}${recentContext}

Output format (follow strictly in ONE response):
1. First, write ONLY the natural first-person spoken ${
        isConsulting ? 'advisory response (85-120 words)' : 'interview answer (85-115 words)'
      } to read aloud immediately on a teleprompter. Start directly with the answer—no preamble, no headings, no markdown, no bullets. ${
        isConsulting
          ? 'Ground trade-offs in public facts and experience without disclosing confidential client/employer details.'
          : strictReground
          ? 'CRITICAL RE-GROUNDING PASS: Rely strictly on Candidate Context and PERSONAL GROUND TRUTH DATASET entries—use the exact Target Role, project names, and verified metrics directly without adding unverified employers, job titles, or numbers.'
          : 'STRICT FACTUAL GROUNDING: Never invent unstated employers, job titles (stay true to Candidate Target Role), fake project names, or unverified metrics. For intro/background questions, anchor on Candidate Summary, Target Role, Core Skills, and real projects; weave retrieved PERSONAL GROUND TRUTH DATASET facts in naturally when relevant.'
      }
2. Immediately on a new line after the spoken answer, print the exact delimiter:
${META_MARKER}
3. Right after ${META_MARKER}, output ONE compact valid JSON object with:
- "keyBullets": array of 3 short strings (<= 10 words each)
- "coachingTips": array of 1-2 short strings
- ${categoryInstructions}`;

      const systemPrompt = isConsulting
        ? 'You are Kestrel, an ultra-low-latency live consulting teleprompter. Emit spoken prose first, then <<<META>>> JSON.'
        : 'You are Kestrel, an ultra-low-latency live interview teleprompter. Emit clean spoken first-person prose grounded in user facts first, then <<<META>>> JSON.';

      const fallbackProviders = getConfiguredFallbackProviders();
      const hasExternalFallback = fallbackProviders.length > 0;
      let fullSpoken = '';
      let rawMeta = '';
      let finalModelUsed = primaryModel;
      let geminiSucceeded = false;
      let lastGeminiErr: unknown = null;

      if (geminiCooldown.shouldAttemptPrimary(hasExternalFallback) && hasGeminiKey()) {
        try {
          const ai = getAiClient();
          const streamSession = await withModelFailover(
            primaryModel,
            fallbackModel,
            async (modelToUse, attemptSignal) => {
              const parser = new DelimitedStreamParser(META_MARKER);
              const combinedController = new AbortController();
              const abortBoth = () => combinedController.abort();
              if (reqAbortController.signal.aborted || attemptSignal.aborted) {
                combinedController.abort();
              } else {
                reqAbortController.signal.addEventListener('abort', abortBoth, { once: true });
                attemptSignal.addEventListener('abort', abortBoth, { once: true });
              }

              const stream = await ai.models.generateContentStream({
                model: modelToUse,
                contents: unifiedPrompt,
                config: {
                  abortSignal: combinedController.signal,
                  ...(deepThinking && modelToUse === MODELS.reasoning
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                    : modelToUse === MODELS.fast
                    ? {
                        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                        maxOutputTokens: 780,
                      }
                    : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
                  systemInstruction: systemPrompt,
                },
              });

              const iter = stream[Symbol.asyncIterator]();
              let initialSpoken = '';
              while (true) {
                const step = await iter.next();
                if (step.done) break;
                const delta = step.value?.text || '';
                if (delta) {
                  initialSpoken += parser.push(delta);
                  if (initialSpoken.length > 0) {
                    break;
                  }
                }
              }

              if (!initialSpoken) {
                const flushed = parser.finish();
                initialSpoken = flushed.remainingSpoken;
                if (!initialSpoken) {
                  throw new Error(`Empty response stream from ${modelToUse}`);
                }
                return {
                  iter,
                  parser,
                  initialSpoken,
                  alreadyFinished: true,
                  preParsedMeta: flushed.rawMeta,
                };
              }
              return { iter, parser, initialSpoken, alreadyFinished: false, preParsedMeta: '' };
            },
            {
              attemptTimeoutMs: hasExternalFallback
                ? deepThinking
                  ? 4000
                  : 2800
                : deepThinking
                ? 11000
                : 7500,
              fallbackTimeoutMs: hasExternalFallback ? 2500 : 11000,
              skipThirdAttempt: hasExternalFallback,
              externalSignal: reqAbortController.signal,
              onFailover: (_from, to) => {
                sendEvent('ping', { stage: `switching_${to}` });
              },
            }
          );

          clearInterval(pingTimer);
          if (clientClosed) {
            if (!res.writableEnded) res.end();
            return;
          }

          finalModelUsed = streamSession.modelUsed;
          streamingModel = finalModelUsed;
          const activeParser = streamSession.result.parser;
          fullSpoken = streamSession.result.initialSpoken;
          sendEvent('chunk', { text: fullSpoken });

          rawMeta = streamSession.result.preParsedMeta;
          let lastUsageChunk: unknown = null;
          if (!streamSession.result.alreadyFinished) {
            for await (const chunk of {
              [Symbol.asyncIterator]: () => streamSession.result.iter,
            }) {
              if (clientClosed) break;
              if (chunk.usageMetadata) lastUsageChunk = chunk;
              const textPart = chunk.text || '';
              if (textPart) {
                const safeSpoken = activeParser.push(textPart);
                if (safeSpoken) {
                  fullSpoken += safeSpoken;
                  sendEvent('chunk', { text: safeSpoken });
                }
              }
            }
            recordGeminiUsage(finalModelUsed, lastUsageChunk);
            if (clientClosed) {
              if (!res.writableEnded) res.end();
              return;
            }
            const tail = activeParser.finish();
            if (tail.remainingSpoken) {
              fullSpoken += tail.remainingSpoken;
              sendEvent('chunk', { text: tail.remainingSpoken });
            }
            rawMeta = tail.rawMeta;
          }
          geminiSucceeded = true;
          geminiCooldown.recordPrimarySuccess();
        } catch (geminiErr) {
          if (clientClosed || !shouldTriggerProviderFallback(geminiErr, reqAbortController.signal)) {
            throw geminiErr;
          }
          lastGeminiErr = geminiErr;
          geminiCooldown.recordPrimaryFailure(geminiErr, hasExternalFallback);
        }
      } else if (!hasGeminiKey()) {
        lastGeminiErr = new ProviderNotConfiguredError('GEMINI_API_KEY is not configured in the environment.');
      } else {
        lastGeminiErr = new ProviderCooldownError('Gemini cooldown active; routing directly to fallback provider.');
      }

      if (!geminiSucceeded && !clientClosed) {
        if (!hasExternalFallback) {
          throw lastGeminiErr ?? new ProviderNotConfiguredError('GEMINI_API_KEY is not configured in the environment.');
        }

        providerFailovers.inc({ route: 'answer-stream', reason: failoverReason(lastGeminiErr) });
        sendEvent('ping', { stage: `fallback_${fallbackProviders[0].id}` });
        const fbStream = await streamWithOpenAiCompatibleFallback({
          systemInstruction: systemPrompt,
          prompt: unifiedPrompt,
          maxTokens: deepThinking ? 1150 : 850,
          firstTokenTimeoutMs: 4500,
          externalSignal: reqAbortController.signal,
          providers: fallbackProviders,
        });

        clearInterval(pingTimer);
        if (clientClosed) {
          if (!res.writableEnded) res.end();
          return;
        }

        finalModelUsed = fbStream.modelUsed;
        streamingModel = finalModelUsed;
        const fbParser = new DelimitedStreamParser(META_MARKER);
        const initialSpoken = fbParser.push(fbStream.firstDelta);
        if (initialSpoken) {
          fullSpoken += initialSpoken;
          sendEvent('chunk', { text: initialSpoken });
        }

        for await (const delta of fbStream.rest) {
          if (clientClosed) break;
          const safeSpoken = fbParser.push(delta);
          if (safeSpoken) {
            fullSpoken += safeSpoken;
            sendEvent('chunk', { text: safeSpoken });
          }
        }
        if (clientClosed) {
          if (!res.writableEnded) res.end();
          return;
        }

        const tail = fbParser.finish();
        if (tail.remainingSpoken) {
          fullSpoken += tail.remainingSpoken;
          sendEvent('chunk', { text: tail.remainingSpoken });
        }
        rawMeta = tail.rawMeta;
        if (!fullSpoken.trim()) {
          throw new Error(`Empty response stream from ${finalModelUsed}`);
        }
      }

      const cleanSpoken = fullSpoken.trim();
      sendEvent('spoken_done', {
        question,
        category: resolvedCategory,
        spokenAnswer: cleanSpoken,
        citations: datasetRetrieval.citations,
        modelUsed: finalModelUsed,
        deepThinking,
      });

      const metaJson = rawMeta
        ? safeParseJsonServer<Record<string, unknown>>(rawMeta, {})
        : {};

      sendEvent('done', {
        answer: {
          ...metaJson,
          question,
          category: resolvedCategory,
          spokenAnswer: cleanSpoken,
          ...(datasetRetrieval.citations.length > 0
            ? { citations: datasetRetrieval.citations }
            : {}),
        },
        citations: datasetRetrieval.citations,
        modelUsed: finalModelUsed,
        deepThinking,
      });
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (clientClosed || (err instanceof Error && err.name === 'AbortError')) {
        if (!res.writableEnded) res.end();
        return;
      }
      const { code, message } = toClientError(err, '/api/interview/answer-stream');
      sendEvent('error', { error: message, code });
      if (!res.writableEnded) res.end();
    } finally {
      clearInterval(pingTimer);
    }
  });
}
