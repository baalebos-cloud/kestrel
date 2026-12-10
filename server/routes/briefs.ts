import { ConsultingPrepRequestSchema, JobParseRequestSchema } from '../../src/shared/apiSchemas.ts';
import { validateBody } from '../validate.ts';
import { MODELS } from '../config.ts';
import { ThinkingLevel, Type } from '@google/genai';
import { isSafePublicUrl, normalizeUrlInput } from '../../src/utils/linkImporter.ts';
import { normalizeStringList, safeTrimmedString } from '../../src/utils/profileSanitizer.ts';
import { withModelFailover } from '../../src/utils/modelFailover.ts';
import { extractPdfTextFromBase64 } from '../../src/utils/pdfExtractor.ts';
import { getConfiguredFallbackProviders } from '../../src/utils/llmFallback.ts';
import type { Express } from 'express';
import { getAiClient, runTextWithGeminiOrFallback } from '../llm/gemini.ts';
import { safeParseJsonServer } from '../llm/json.ts';
import { toClientError } from '../errors.ts';
import { buildResumeContextBlock, type ResumePayload } from '../prompts/resumeContext.ts';
import { fetchPublicHtmlText } from '../importers.ts';

export function registerBriefRoutes(app: Express): void {
  // 1c. Consulting Call Brief & Rate Prep Synthesizer
  app.post('/api/consulting/prep', validateBody(ConsultingPrepRequestSchema), async (req, res) => {
    try {
      const { rawBrief, clientTopic, targetCompanies, hourlyRate, resume } = req.body as {
        rawBrief?: string;
        clientTopic?: string;
        targetCompanies?: string;
        hourlyRate?: string;
        resume?: ResumePayload | null;
      };

      if (!rawBrief?.trim() && !clientTopic?.trim() && !targetCompanies?.trim()) {
        res.status(400).json({
          error: 'Paste the client email/brief or enter target companies/topics first.',
        });
        return;
      }

      const resumeBlock = buildResumeContextBlock(resume);
      const briefInput = [
        clientTopic?.trim() ? `Client Topic: ${clientTopic.trim()}` : '',
        targetCompanies?.trim() ? `Target Companies: ${targetCompanies.trim()}` : '',
        hourlyRate?.trim() ? `User's Entered Hourly Rate: ${hourlyRate.trim()}` : '',
        rawBrief?.trim() ? `Email / Engagement Brief:\n${rawBrief.trim().slice(0, 6000)}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const prepPrompt = `Prepare a consulting call brief, hourly rate guidance, key advisory talking points, and a concise client/expert-network reply email.

Consultant Profile:
${resumeBlock}

Engagement Request:
${briefInput}

Rules:
- Strictly reinforce non-confidentiality: rely only on public knowledge, open benchmarks, and independent consulting/OSS experience.
- If the user's rate is blank, suggest a competitive USD hourly benchmark range suitable for technical cloud/MLOps/AI consulting. If a rate was provided, comment briefly on positioning it cleanly.
- Make "replyDraft" polite, concise, direct, confirming non-confidentiality, stating availability for a 5-10 min scoping chat, and addressing hourly rate professionally.
- Return strictly valid JSON with keys: clientTopic, targetCompanies, recommendedRateRange, advisorSummary, prepTalkingPoints (string[]), replyDraft.`;

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      const { text: rawPrepText, modelUsed } = await runTextWithGeminiOrFallback({
        metricRoute: 'consulting/prep',
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            MODELS.fast,
            MODELS.reasoning,
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: prepPrompt,
                config: {
                  abortSignal: signal,
                  thinkingConfig: {
                    thinkingLevel:
                      modelToUse === MODELS.fast
                        ? ThinkingLevel.MINIMAL
                        : ThinkingLevel.LOW,
                  },
                  ...(modelToUse === MODELS.fast ? { maxOutputTokens: 1600 } : {}),
                  systemInstruction:
                    'Return strictly valid, compact JSON matching the schema for expert-network and technical consulting call preparation.',
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      clientTopic: { type: Type.STRING },
                      targetCompanies: { type: Type.STRING },
                      recommendedRateRange: { type: Type.STRING },
                      advisorSummary: { type: Type.STRING },
                      prepTalkingPoints: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      replyDraft: { type: Type.STRING },
                    },
                    required: [
                      'clientTopic',
                      'targetCompanies',
                      'recommendedRateRange',
                      'advisorSummary',
                      'prepTalkingPoints',
                      'replyDraft',
                    ],
                  },
                },
              }),
            {
              attemptTimeoutMs: hasExternalFallback ? 4000 : 12000,
              fallbackTimeoutMs: hasExternalFallback ? 2500 : 10000,
              skipThirdAttempt: hasExternalFallback,
            }
          );
        },
        systemInstruction:
          'Return strictly valid, compact JSON for expert-network and technical consulting call preparation.',
        prompt: prepPrompt,
        jsonMode: true,
        maxTokens: 1600,
        fallbackTimeoutMs: 7000,
      });

      const parsed = safeParseJsonServer<{
        clientTopic?: string;
        targetCompanies?: string;
        recommendedRateRange?: string;
        advisorSummary?: string;
        prepTalkingPoints?: string[];
        replyDraft?: string;
      }>(rawPrepText, {});

      res.json({
        prep: {
          clientTopic:
            safeTrimmedString(parsed.clientTopic) ||
            safeTrimmedString(clientTopic) ||
            'Technical Advisory Call',
          targetCompanies:
            safeTrimmedString(parsed.targetCompanies) || safeTrimmedString(targetCompanies),
          recommendedRateRange:
            safeTrimmedString(parsed.recommendedRateRange) ||
            safeTrimmedString(hourlyRate) ||
            '$250–$400/hr (expert network benchmark for Cloud/MLOps specialists)',
          advisorSummary:
            safeTrimmedString(parsed.advisorSummary) ||
            'Independent technical perspective grounded in cloud, DevOps, and AI infrastructure architecture.',
          prepTalkingPoints: normalizeStringList(parsed.prepTalkingPoints, 6),
          replyDraft: safeTrimmedString(parsed.replyDraft),
        },
        modelUsed,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/consulting/prep');
      res.status(status).json({ error: message, code });
    }
  });

  // 1d. Job Description Parser & Role-Tailoring Synthesizer (text, PDF, or public URL)
  app.post('/api/job/parse', validateBody(JobParseRequestSchema), async (req, res) => {
    try {
      const { rawText, fileBase64, mimeType, jobUrl, jobTitle, companyName, resume } =
        req.body as {
          rawText?: string;
          fileBase64?: string;
          mimeType?: string;
          jobUrl?: string;
          jobTitle?: string;
          companyName?: string;
          resume?: ResumePayload | null;
        };

      let resolvedUrl = '';
      let fetchedUrlText = '';

      if (jobUrl?.trim()) {
        const normalized = normalizeUrlInput(jobUrl);
        if (!normalized || !isSafePublicUrl(normalized)) {
          res.status(400).json({ error: 'Enter a valid public job posting URL (https://...).' });
          return;
        }
        resolvedUrl = normalized;
        try {
          const fetched = await fetchPublicHtmlText(normalized);
          fetchedUrlText = fetched.text;
        } catch (fetchErr) {
          if (!rawText?.trim() && !fileBase64) {
            res.status(422).json({
              error: `Could not fetch job posting URL (${
                fetchErr instanceof Error ? fetchErr.message : 'network error'
              }). Paste the job description text directly instead.`,
            });
            return;
          }
        }
      }

      const combinedText = [fetchedUrlText, rawText?.trim()].filter(Boolean).join('\n\n').trim();
      if (!combinedText && !fileBase64) {
        res.status(400).json({
          error: 'Paste job description text, upload a JD file (.pdf/.txt/.md), or enter a public job URL.',
        });
        return;
      }

      const resumeBlock = buildResumeContextBlock(resume);
      const promptText = `Extract structured interview tailoring data from this Job Description.${
        jobTitle?.trim() ? ` Target Title hint: ${jobTitle.trim()}.` : ''
      }${companyName?.trim() ? ` Company hint: ${companyName.trim()}.` : ''}

Candidate Profile (for tailoring focus):
${resumeBlock}

Rules:
- Keep "mustHaveSkills" to 6–14 crisp technology/domain names directly requested by the role.
- Keep "keyResponsibilities" to 3–5 concise action bullets.
- Set "focusSummary" to 1–2 sentences advising how the candidate should angle their stories and system design examples for this role.
- Set "extractedText" to a clean, plain-text, human-readable version of the job description (max 4500 chars; no markdown code blocks).
- Return strictly valid JSON with keys: jobTitle, companyName, mustHaveSkills, keyResponsibilities, focusSummary, extractedText.`;

      const textContents = `${promptText}\n\nJob Description Source:\n${combinedText.slice(0, 10000)}`;
      const contents = fileBase64
        ? {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'application/pdf',
                  data: fileBase64,
                },
              },
              { text: promptText },
            ],
          }
        : textContents;

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      let extractedPdfText = '';
      const { text: rawJdText, modelUsed } = await runTextWithGeminiOrFallback({
        metricRoute: 'job/parse',
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            MODELS.fast,
            MODELS.reasoning,
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents,
                config: {
                  abortSignal: signal,
                  thinkingConfig: {
                    thinkingLevel:
                      modelToUse === MODELS.fast
                        ? ThinkingLevel.MINIMAL
                        : ThinkingLevel.LOW,
                  },
                  ...(modelToUse === MODELS.fast ? { maxOutputTokens: 1800 } : {}),
                  systemInstruction:
                    'Return strictly valid JSON matching the schema. Extract only factual requirements from the provided job description.',
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      jobTitle: { type: Type.STRING },
                      companyName: { type: Type.STRING },
                      mustHaveSkills: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      keyResponsibilities: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      focusSummary: { type: Type.STRING },
                      extractedText: { type: Type.STRING },
                    },
                    required: [
                      'jobTitle',
                      'companyName',
                      'mustHaveSkills',
                      'keyResponsibilities',
                      'focusSummary',
                    ],
                  },
                },
              }),
            {
              attemptTimeoutMs: hasExternalFallback ? 4000 : 15000,
              fallbackTimeoutMs: hasExternalFallback ? 2500 : 12000,
              skipThirdAttempt: hasExternalFallback,
            }
          );
        },
        systemInstruction:
          'Return strictly valid JSON. Extract only factual requirements from the provided job description.',
        prompt: async () => {
          if (combinedText) return textContents;
          if (!fileBase64) return undefined;
          extractedPdfText = await extractPdfTextFromBase64(fileBase64);
          if (extractedPdfText.trim().length < 15) {
            throw new Error(
              'This PDF appears to be a scanned image with no selectable text. Paste the job description text directly below.'
            );
          }
          return `${promptText}\n\nJob Description Source:\n${extractedPdfText.slice(0, 10000)}`;
        },
        jsonMode: true,
        maxTokens: 1800,
        fallbackTimeoutMs: 7000,
      });

      const parsed = safeParseJsonServer<{
        jobTitle?: string;
        companyName?: string;
        mustHaveSkills?: string[];
        keyResponsibilities?: string[];
        focusSummary?: string;
        extractedText?: string;
      }>(rawJdText, {});

      const cleanExtractedJd = safeTrimmedString(parsed.extractedText);
      res.json({
        jobDescription: {
          jobTitle:
            safeTrimmedString(parsed.jobTitle) ||
            safeTrimmedString(jobTitle) ||
            'Target Engineering Role',
          companyName:
            safeTrimmedString(parsed.companyName) || safeTrimmedString(companyName),
          sourceUrl: resolvedUrl || undefined,
          rawText:
            cleanExtractedJd.length > 40
              ? cleanExtractedJd
              : combinedText || extractedPdfText.slice(0, 10000),
          mustHaveSkills: normalizeStringList(parsed.mustHaveSkills, 16),
          keyResponsibilities: normalizeStringList(parsed.keyResponsibilities, 6),
          focusSummary:
            safeTrimmedString(parsed.focusSummary) ||
            'Emphasize production ownership, scalable systems impact, and concrete alignment with the listed stack.',
        },
        modelUsed,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/job/parse');
      res.status(status).json({ error: message, code });
    }
  });
}
