import { AuditRequestSchema, ChatRequestSchema, DetectQuestionRequestSchema, TranscribeRequestSchema } from '../../src/shared/apiSchemas.ts';
import { validateBody } from '../validate.ts';
import { ProviderCooldownError, ProviderNotConfiguredError } from '../../src/utils/providerErrors.ts';
import { MODELS } from '../config.ts';
import { ThinkingLevel, Type } from '@google/genai';
import { buildConsultingContextBlock } from '../../src/utils/consultingPrep.ts';
import { buildJobDescriptionContextBlock } from '../../src/utils/jobDescription.ts';
import {
  normalizeResumeProjects,
  safeTrimmedString,
} from '../../src/utils/profileSanitizer.ts';
import { isSampleDatasetEntry, sanitizeDatasetEntry } from '../../src/utils/personalDataset.ts';
import {
  buildRubricAuditInput,
  buildRubricAuditResultFromDecisions,
  RUBRIC_QUESTIONS,
  type RawDecisionAnswersMap,
} from '../../src/utils/rubricAudit.ts';
import { withModelFailover } from '../../src/utils/modelFailover.ts';
import {
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  transcribeWithFallbackProviders,
  type ChatTurnMessage,
} from '../../src/utils/llmFallback.ts';
import type {
  ConsultingBrief,
  DatasetCitation,
  EngagementType,
  JobDescriptionProfile,
  QuestionCategory,
} from '../../src/types.ts';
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

export function registerInterviewRoutes(app: Express): void {
  // 2. Automatic Question Detection from Rolling Audio Transcript (gemini-3.1-flash-lite + Groq/OpenAI fallback)
  app.post('/api/interview/detect-question', validateBody(DetectQuestionRequestSchema), async (req, res) => {
    try {
      const { transcriptWindow, recentlyAnswered } = req.body as {
        transcriptWindow?: string;
        recentlyAnswered?: string[];
      };

      if (!transcriptWindow || transcriptWindow.trim().length < 12) {
        res.json({ hasNewQuestion: false, question: null });
        return;
      }

      const detectPrompt = `Analyze this live interviewer speech transcript window and determine if the interviewer has just asked or prompted a new substantive interview question (technical coding, behavioral, or system design) that is NOT in the already-answered list. Return JSON with keys: hasNewQuestion (boolean), question (string), category (string).\n\nAlready answered:\n${JSON.stringify(
        recentlyAnswered || []
      )}\n\nLatest transcript window:\n"${transcriptWindow.slice(-1600)}"`;

      const fallbackCount = getConfiguredFallbackProviders().length;
      const { text: rawDetectText } = await runTextWithGeminiOrFallback({
        metricRoute: 'interview/detect-question',
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            MODELS.fast,
            MODELS.reasoning,
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: detectPrompt,
                config: {
                  abortSignal: signal,
                  thinkingConfig: {
                    thinkingLevel:
                      modelToUse === MODELS.fast
                        ? ThinkingLevel.MINIMAL
                        : ThinkingLevel.LOW,
                  },
                  ...(modelToUse === MODELS.fast ? { maxOutputTokens: 120 } : {}),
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
              }),
            {
              attemptTimeoutMs: fallbackCount > 0 ? 2500 : 5000,
              fallbackTimeoutMs: fallbackCount > 0 ? 2000 : 5000,
              skipThirdAttempt: fallbackCount > 0,
            }
          );
        },
        systemInstruction:
          'Be conservative against filler chatter. Return JSON {hasNewQuestion, question, category}. Only flag hasNewQuestion=true when a real interview question is complete.',
        prompt: detectPrompt,
        jsonMode: true,
        maxTokens: 150,
        fallbackTimeoutMs: 4500,
      });

      const parsed = safeParseJsonServer<{
        hasNewQuestion?: boolean;
        question?: string;
        category?: string;
      }>(rawDetectText, { hasNewQuestion: false });
      res.json(parsed);
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/interview/detect-question');
      res.status(status).json({ error: message, code });
    }
  });

  // 3c. Calibrated Async Rubric Audit via gemini-decision-1 (v1beta, zero output tokens)
  app.post('/api/interview/audit', validateBody(AuditRequestSchema), async (req, res) => {
    try {
      const {
        question,
        category = 'technical',
        spokenAnswer,
        resumeSummary = '',
        candidateProfile,
        matchedEntries = [],
        citations = [],
      } = req.body as {
        question?: string;
        category?: QuestionCategory;
        spokenAnswer?: string;
        resumeSummary?: string;
        candidateProfile?: {
          fullName?: string;
          targetRole?: string;
          coreSkills?: string[];
          projectNames?: string[];
        };
        matchedEntries?: unknown[];
        citations?: DatasetCitation[];
      };

      if (!question?.trim() || !spokenAnswer?.trim()) {
        res.status(400).json({ error: 'Question and spokenAnswer are required for rubric auditing.' });
        return;
      }

      if (!hasGeminiKey()) {
        res.status(503).json({
          error: 'GEMINI_API_KEY is required for calibrated Gemini Decision-1 rubric auditing.',
        });
        return;
      }

      const hasCandidateContext = Boolean(
        safeTrimmedString(resumeSummary) || safeTrimmedString(candidateProfile?.targetRole)
      );
      const safeMatched = Array.isArray(matchedEntries)
        ? matchedEntries
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .slice(0, 5)
            .map((item) => sanitizeDatasetEntry(item))
            .filter((entry) => !hasCandidateContext || !isSampleDatasetEntry(entry))
        : [];

      const decisionsAi = getAiClient('v1beta');
      const result = await decisionsAi.decisions.create({
        model: MODELS.audit,
        input: buildRubricAuditInput({
          question: question.trim(),
          category,
          spokenAnswer: spokenAnswer.trim(),
          resumeSummary: safeTrimmedString(resumeSummary).slice(0, 1200),
          candidateProfile,
          matchedEntries: safeMatched,
          citations: Array.isArray(citations) ? citations.slice(0, 5) : [],
        }),
        questions: RUBRIC_QUESTIONS,
      });

      if (!result.answers) {
        res.status(422).json({
          error: 'Rubric audit produced no calibrated answers (input may have been blocked).',
          promptFeedback: result.prompt_feedback || null,
        });
        return;
      }

      const audit = buildRubricAuditResultFromDecisions({
        answers: result.answers as unknown as RawDecisionAnswersMap,
        spokenAnswer: spokenAnswer.trim(),
        matchedEntries: safeMatched,
        modelUsed: MODELS.audit,
      });

      res.json({
        audit,
        totalOutputTokens: result.usage?.total_output_tokens ?? 0,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/interview/audit');
      res.status(status).json({ error: message, code });
    }
  });

  // 4. Audio Transcription Endpoint using gemini-3.5-transcribe with Groq/OpenAI Whisper fallback
  app.post('/api/interview/transcribe', validateBody(TranscribeRequestSchema), async (req, res) => {
    try {
      const { audioBase64, mimeType = 'audio/webm' } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };

      if (!audioBase64) {
        res.status(400).json({ error: 'Audio payload is required.' });
        return;
      }

      const fallbackProviders = getConfiguredFallbackProviders();
      const hasExternalFallback = fallbackProviders.length > 0;
      let lastGeminiErr: unknown = null;

      if (geminiCooldown.shouldAttemptPrimary(hasExternalFallback) && hasGeminiKey()) {
        try {
          const ai = getAiClient('v1beta');
          const { result: response, modelUsed } = await withModelFailover(
            MODELS.transcribe,
            MODELS.fast,
            (modelToUse, signal) =>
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
                config: {
                  abortSignal: signal,
                },
              }),
            {
              attemptTimeoutMs: hasExternalFallback ? 4000 : 12000,
              fallbackTimeoutMs: hasExternalFallback ? 2500 : 10000,
              skipThirdAttempt: hasExternalFallback,
            }
          );

          geminiCooldown.recordPrimarySuccess();
          res.json({
            transcript: (response.text || '').trim(),
            modelUsed,
          });
          return;
        } catch (err) {
          lastGeminiErr = err;
          geminiCooldown.recordPrimaryFailure(err, hasExternalFallback);
        }
      } else if (!hasGeminiKey()) {
        lastGeminiErr = new ProviderNotConfiguredError('GEMINI_API_KEY is not configured in the environment.');
      } else {
        lastGeminiErr = new ProviderCooldownError('Gemini cooldown active; routing audio to fallback provider.');
      }

      if (
        hasExternalFallback &&
        (shouldTriggerProviderFallback(lastGeminiErr) ||
          !geminiCooldown.shouldAttemptPrimary(hasExternalFallback))
      ) {
        const fb = await transcribeWithFallbackProviders({
          audioBase64,
          mimeType,
          providers: fallbackProviders,
        });
        res.json(fb);
        return;
      }

      throw lastGeminiErr;
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/interview/transcribe');
      res.status(status).json({ error: message, code });
    }
  });

  // 5. Multi-Turn Interview & Consulting Coaching Chat
  app.post('/api/interview/chat', validateBody(ChatRequestSchema), async (req, res) => {
    try {
      const {
        history = [],
        message,
        resume,
        deepThinking = false,
        engagementType = 'interview',
        consultingBrief = null,
        jobDescription = null,
      } = req.body as {
        history?: Array<{ role: 'user' | 'assistant'; text: string }>;
        message?: string;
        resume?: ResumePayload | null;
        deepThinking?: boolean;
        engagementType?: EngagementType;
        consultingBrief?: Partial<ConsultingBrief> | null;
        jobDescription?: Partial<JobDescriptionProfile> | null;
      };

      if (!message || !message.trim()) {
        res.status(400).json({ error: 'Message is required.' });
        return;
      }
      const datasetEntries = resolveRequestDataset(req, req.body);
      if (!datasetEntries) {
        res.status(409).json(DATASET_RESYNC_RESPONSE);
        return;
      }

      const isConsulting = engagementType === 'consulting';
      const hasCandidateResume = Boolean(
        resume &&
          (Boolean(normalizeResumeProjects(resume.projects, 1).length) ||
            Boolean(safeTrimmedString(resume.summary)) ||
            Boolean(safeTrimmedString(resume.rawText)))
      );
      const primaryModel = deepThinking ? MODELS.reasoning : MODELS.fast;
      const fallbackModel = deepThinking ? MODELS.fast : MODELS.reasoning;
      const resumeBlock = buildResumeContextBlock(resume);
      const consultingBlock = isConsulting ? buildConsultingContextBlock(consultingBrief) : '';
      const jdBlock = !isConsulting ? buildJobDescriptionContextBlock(jobDescription) : '';
      const datasetRetrieval = await retrieveDatasetContextForPrompt({
        question: message,
        entries: datasetEntries,
        hasCandidateResume,
        topK: 3,
      });

      const chatHistory = history.slice(-14).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.text }],
      }));
      const openAiMessages: ChatTurnMessage[] = [
        ...history.slice(-14).map((m) => ({
          role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
          content: m.text,
        })),
        { role: 'user', content: message },
      ];

      const systemInstruction = isConsulting
        ? `You are Kestrel, an elite technical consulting & expert-network advisor grounded in the consultant's profile and active call brief.\n\nConsultant Profile:\n${resumeBlock}${
            datasetRetrieval.promptBlock ? `\n\n${datasetRetrieval.promptBlock}` : ''
          }${consultingBlock ? `\n\nActive Call Brief:\n${consultingBlock}` : ''}\n\nProvide crisp, high-signal advisory preparation: rate calibration, client outreach replies, vendor/market comparisons, architecture trade-offs, and non-confidentiality boundaries.`
        : `You are Kestrel, an elite personal interview coach grounded in the candidate's resume, personal Q&A/STAR dataset${
            jdBlock ? ', and target job description' : ''
          }.\n\n${resumeBlock}${
            datasetRetrieval.promptBlock ? `\n\n${datasetRetrieval.promptBlock}` : ''
          }${jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''}\n\nProvide clear, tactical, high-signal advice for technical coding, behavioral STAR framing, and system design trade-offs aligned with the target role. Keep formatting crisp with concrete code or numbered steps when useful.`;

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      const { text: replyText, modelUsed } = await runTextWithGeminiOrFallback({
        metricRoute: 'interview/chat',
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            primaryModel,
            fallbackModel,
            async (modelToUse, signal) => {
              const chat = ai.chats.create({
                model: modelToUse,
                history: chatHistory,
                config: {
                  abortSignal: signal,
                  ...(deepThinking && modelToUse === MODELS.reasoning
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                    : modelToUse === MODELS.fast
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
                    : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
                  systemInstruction,
                },
              });
              return chat.sendMessage({ message });
            },
            {
              attemptTimeoutMs: hasExternalFallback
                ? deepThinking
                  ? 4500
                  : 3500
                : deepThinking
                ? 32000
                : 14000,
              fallbackTimeoutMs: hasExternalFallback ? 3000 : 14000,
              skipThirdAttempt: hasExternalFallback,
            }
          );
        },
        systemInstruction,
        messages: openAiMessages,
        fallbackTimeoutMs: 7000,
      });

      res.json({
        reply: replyText,
        modelUsed,
        deepThinking,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/interview/chat');
      res.status(status).json({ error: message, code });
    }
  });
}
