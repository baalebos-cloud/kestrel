import { ImportLinksRequestSchema, ResumeParseRequestSchema } from '../../src/shared/apiSchemas.ts';
import { validateBody } from '../validate.ts';
import { MODELS } from '../config.ts';
import { ThinkingLevel, Type } from '@google/genai';
import {
  isSafePublicUrl,
  normalizeUrlInput,
  parseGitHubUrl,
  parseUrlList,
  type ImportedSourceStatus,
} from '../../src/utils/linkImporter.ts';
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
  sanitizeResumeProfile,
} from '../../src/utils/profileSanitizer.ts';
import { withModelFailover } from '../../src/utils/modelFailover.ts';
import { extractPdfTextFromBase64 } from '../../src/utils/pdfExtractor.ts';
import { mergeWithHeuristicFallback } from '../../src/utils/resumeFallbackParser.ts';
import { getConfiguredFallbackProviders } from '../../src/utils/llmFallback.ts';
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
  fetchPublicHtmlText,
  fetchGitHubUserContext,
  fetchGitHubRepoContext,
} from '../importers.ts';

export function registerResumeRoutes(app: Express): void {
  // 1. Resume Parsing (fast extraction with gemini-3.1-flash-lite, supports plain text & PDF inlineData)
  app.post('/api/resume/parse', validateBody(ResumeParseRequestSchema), async (req, res) => {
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

      const cleanTargetRole = safeTrimmedString(targetRole);
      const roleHint =
        cleanTargetRole && cleanTargetRole.toLowerCase() !== 'software engineer'
          ? cleanTargetRole
          : '';

      let extractedPdfText = '';
      if (fileBase64) {
        extractedPdfText = await extractPdfTextFromBase64(fileBase64).catch(() => '');
      }

      const readableSourceText =
        extractedPdfText.trim().length >= 30 ? extractedPdfText : safeTrimmedString(rawText);
      const needsScannedPdfOcr = Boolean(fileBase64 && readableSourceText.trim().length < 30);

      const promptSuffix = needsScannedPdfOcr
        ? `Extract structured interview context from this candidate resume.${
            roleHint ? ` Target Role preference: ${roleHint}.` : ''
          } Also include "extractedText": a clean, plain-text version of the resume. Return strictly valid JSON with keys: fullName, targetRole, yearsExperience, summary, extractedText, coreSkills (string[]), projects ({name, impact, techStack}[]).`
        : `Extract structured interview context from this candidate resume.${
            roleHint ? ` Target Role preference: ${roleHint}.` : ''
          } Return strictly valid, compact JSON with keys:
- fullName: candidate full name from the header
- targetRole: specific engineering title from the resume
- yearsExperience: short string e.g. "5+ years"
- summary: concise 2-sentence pitch summary grounded in the resume
- coreSkills: array of up to 18 key technologies, frameworks, and languages
- projects: array of 3 to 6 notable projects or roles, each with { name, impact (1 factual sentence), techStack (string[]) }`;

      const textPrompt = `${promptSuffix}\n\nResume:\n${readableSourceText.slice(0, 12000)}`;
      const contents = needsScannedPdfOcr
        ? {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'application/pdf',
                  data: fileBase64!,
                },
              },
              { text: promptSuffix },
            ],
          }
        : textPrompt;

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      let rawResponseText = '';
      let modelUsed = 'local-heuristic';

      try {
        const llmResult = await runTextWithGeminiOrFallback({
          metricRoute: 'resume/parse',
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
                        ...(needsScannedPdfOcr ? { extractedText: { type: Type.STRING } } : {}),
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
                }),
              {
                attemptTimeoutMs: hasExternalFallback ? 4000 : 15000,
                fallbackTimeoutMs: hasExternalFallback ? 2500 : 12000,
                skipThirdAttempt: hasExternalFallback,
              }
            );
          },
          systemInstruction:
            'You extract concise, factual resume highlights for live interview grounding. Return strictly valid JSON.',
          prompt: async () => {
            if (needsScannedPdfOcr) {
              throw new Error(
                'This PDF appears to be a scanned image with no selectable text. Paste your resume text directly below.'
              );
            }
            return textPrompt;
          },
          jsonMode: true,
          maxTokens: 1400,
          fallbackTimeoutMs: 7000,
        });
        rawResponseText = llmResult.text;
        modelUsed = llmResult.modelUsed;
      } catch (err) {
        if (readableSourceText.trim().length < 30) {
          throw err;
        }
      }

      const parsed = safeParseJsonServer<Record<string, unknown>>(rawResponseText, {});
      const baseSanitized = sanitizeResumeProfile(parsed, {
        targetRole: roleHint || undefined,
        rawText: readableSourceText,
      });
      const finalProfile = mergeWithHeuristicFallback(
        baseSanitized,
        baseSanitized.rawText || readableSourceText,
        roleHint || undefined
      );

      res.json({
        profile: {
          ...finalProfile,
          extractedText: finalProfile.rawText,
        },
        modelUsed,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/resume/parse');
      res.status(status).json({ error: message, code });
    }
  });

  // 1b. Import Candidate Context from GitHub Profile/Repos & Portfolio URLs
  app.post('/api/resume/import-links', validateBody(ImportLinksRequestSchema), async (req, res) => {
    try {
      const { githubUrl, portfolioUrl, extraLinks, targetRole } = req.body as {
        githubUrl?: string;
        portfolioUrl?: string;
        extraLinks?: string;
        targetRole?: string;
      };

      const rawInputs = [githubUrl, portfolioUrl, extraLinks].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0
      );
      if (rawInputs.length === 0) {
        res.status(400).json({ error: 'Enter a GitHub profile, repo, or portfolio URL first.' });
        return;
      }

      const normGithub = githubUrl?.trim() ? normalizeUrlInput(githubUrl) : null;
      const normPortfolio = portfolioUrl?.trim() ? normalizeUrlInput(portfolioUrl) : null;

      if (githubUrl?.trim() && (!normGithub || !isSafePublicUrl(normGithub))) {
        res.status(400).json({ error: 'Please enter a valid public GitHub URL (https://github.com/...).' });
        return;
      }
      if (portfolioUrl?.trim() && (!normPortfolio || !isSafePublicUrl(normPortfolio))) {
        res.status(400).json({ error: 'Please enter a valid public portfolio URL (https://...).' });
        return;
      }

      const extraList = extraLinks ? parseUrlList(extraLinks) : [];
      const allUrls = Array.from(
        new Set([normGithub, normPortfolio, ...extraList].filter((u): u is string => Boolean(u)))
      ).slice(0, 6);

      if (allUrls.length === 0) {
        res.status(400).json({ error: 'No valid public URLs found to import.' });
        return;
      }

      const sparseUrls: string[] = [];
      const collectedTexts: string[] = [];
      const fallbackSkillsPool: string[] = [];
      const fallbackProjectsPool: Array<{ name: string; impact: string; techStack: string[] }> = [];
      let fallbackFullName = '';
      const sources: ImportedSourceStatus[] = [];

      await Promise.all(
        allUrls.map(async (url) => {
          const gh = parseGitHubUrl(url);
          if (gh?.kind === 'user') {
            const out = await fetchGitHubUserContext(gh.owner, url);
            sources.push(out.status);
            if (out.text) collectedTexts.push(out.text);
            if (out.fallbackName && !fallbackFullName) fallbackFullName = out.fallbackName;
            fallbackSkillsPool.push(...out.fallbackSkills);
            fallbackProjectsPool.push(...out.fallbackProjects);
            return;
          }
          if (gh?.kind === 'repo') {
            const out = await fetchGitHubRepoContext(gh.owner, gh.repo, url);
            sources.push(out.status);
            if (out.text) collectedTexts.push(out.text);
            return;
          }

          const isPortfolio = normPortfolio === url;
          const kind = isPortfolio ? 'portfolio' : 'webpage';
          try {
            const page = await fetchPublicHtmlText(url);
            if (page.text) {
              collectedTexts.push(`Web Page (${url}):\n${page.text.slice(0, 6500)}`);
            }
            if (page.isSparse) {
              sparseUrls.push(url);
            }
            sources.push({
              url,
              kind,
              status: page.isSparse ? 'partial' : 'ok',
              detail: page.isSparse
                ? 'Minimal static text detected; enriching via URL context'
                : `Extracted ${page.text.length.toLocaleString()} chars of ${
                    kind === 'portfolio' ? 'portfolio' : 'site'
                  } content${page.viaReader ? ' (via rendered fallback)' : ''}`,
            });
          } catch (err) {
            sparseUrls.push(url);
            sources.push({
              url,
              kind,
              status: 'partial',
              detail: `Direct fetch note (${
                err instanceof Error ? err.message : 'blocked'
              }); trying URL context`,
            });
          }
        })
      );

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;

      // For JS-rendered SPAs or pages that blocked simple HTML fetch, ask Gemini URL Context tool
      if (
        sparseUrls.length > 0 &&
        hasGeminiKey() &&
        geminiCooldown.shouldAttemptPrimary(hasExternalFallback)
      ) {
        try {
          const ai = getAiClient();
          const urlCtxRes = await withModelFailover(
            MODELS.reasoning,
            MODELS.fast,
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: `Read these public developer portfolio/project URLs and summarize the candidate's name, role, technical skills, projects (with what each project does and technologies used), and certifications:\n${sparseUrls.join(
                  '\n'
                )}`,
                config: {
                  abortSignal: signal,
                  tools: [{ urlContext: {} }],
                },
              }),
            {
              attemptTimeoutMs: hasExternalFallback ? 3500 : 10000,
              fallbackTimeoutMs: hasExternalFallback ? 2500 : 8000,
              skipThirdAttempt: hasExternalFallback,
            }
          );
          const urlCtxText = (urlCtxRes.result.text || '').trim();
          if (urlCtxText.length > 40) {
            geminiCooldown.recordPrimarySuccess();
            collectedTexts.push(`URL Context Summary:\n${urlCtxText.slice(0, 5000)}`);
            for (const src of sources) {
              if (sparseUrls.includes(src.url)) {
                src.status = 'ok';
                src.detail = 'Extracted via Gemini URL Context';
              }
            }
          }
        } catch (err) {
          geminiCooldown.recordPrimaryFailure(err, hasExternalFallback);
          for (const src of sources) {
            if (sparseUrls.includes(src.url) && src.status === 'partial') {
              src.status = collectedTexts.length > 0 ? 'partial' : 'failed';
            }
          }
        }
      }

      if (collectedTexts.length === 0) {
        res.status(422).json({
          error:
            'Unable to read public content from those links. Confirm the URLs are public and try again.',
          sources,
        });
        return;
      }

      const combinedDossier = collectedTexts.join('\n\n---\n\n').slice(0, 20000);
      const extractionPrompt = `Extract structured interview context from these fetched candidate sources.${
        targetRole ? ` Target Role preference: ${targetRole}.` : ''
      }\n\nSources:\n${combinedDossier}\n\nReturn compact JSON with keys:
- fullName: candidate full name
- targetRole: concise engineering title
- yearsExperience: optional short string
- summary: concise 2-sentence engineering bio citing real focus areas
- coreSkills: up to 20 concrete technologies/frameworks/tools (short strings)
- projects: 6 to 12 flagship projects combining portfolio highlights AND top GitHub repositories, each with name, a non-empty 1-sentence factual description/impact, and techStack array`;

      let primaryRawText = '';
      let finalModelUsed = 'local-heuristic';
      try {
        const llmOut = await runTextWithGeminiOrFallback({
          metricRoute: 'resume/import-links',
          geminiFn: () => {
            const ai = getAiClient();
            return withModelFailover(
              MODELS.fast,
              MODELS.reasoning,
              (modelToUse, signal) =>
                ai.models.generateContent({
                  model: modelToUse,
                  contents: extractionPrompt,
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
                      'Return strictly valid, compact JSON matching the schema. Only state facts present in the provided sources. Never leave project impact empty.',
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        fullName: { type: Type.STRING },
                        targetRole: { type: Type.STRING },
                        yearsExperience: { type: Type.STRING },
                        summary: { type: Type.STRING },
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
                            required: ['name', 'impact', 'techStack'],
                          },
                        },
                      },
                      required: ['fullName', 'targetRole', 'summary', 'coreSkills', 'projects'],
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
            'Return strictly valid, compact JSON. Only state facts present in the provided sources. Never leave project impact empty.',
          prompt: extractionPrompt,
          jsonMode: true,
          maxTokens: 1600,
          fallbackTimeoutMs: 7000,
        });
        primaryRawText = llmOut.text;
        finalModelUsed = llmOut.modelUsed;
      } catch {
        // Proceed cleanly with GitHub metadata and portfolio content even if LLM APIs throttle
      }

      type ExtractedLinksShape = {
        fullName?: string;
        targetRole?: string;
        yearsExperience?: string;
        summary?: string;
        coreSkills?: string[];
        projects?: Array<{ name: string; impact?: string; techStack?: string[] }>;
      };

      const imported = safeParseJsonServer<ExtractedLinksShape>(primaryRawText, {});

      const resolvedSkills = normalizeStringList(
        [...normalizeStringList(imported.coreSkills, 24), ...fallbackSkillsPool],
        24
      );

      const fallbackProjByName = new Map(
        fallbackProjectsPool.map((p) => [p.name.toLowerCase(), p])
      );
      const aiProjects = normalizeResumeProjects(imported.projects, 16).map((p) => {
        const fb = fallbackProjByName.get(p.name.toLowerCase());
        return {
          name: p.name,
          impact:
            p.impact ||
            fb?.impact ||
            `Project showcased in candidate portfolio/GitHub${
              p.techStack.length ? ` built with ${p.techStack.join(', ')}` : ''
            }`,
          techStack: p.techStack.length > 0 ? p.techStack : fb?.techStack || [],
        };
      });

      // Supplement with all fetched GitHub repositories up to 36 entries so no public repo is dropped
      const seenProjNames = new Set(aiProjects.map((p) => p.name.toLowerCase()));
      const resolvedProjects = [...aiProjects];
      for (const fb of fallbackProjectsPool) {
        if (resolvedProjects.length >= 36) break;
        if (!seenProjNames.has(fb.name.toLowerCase())) {
          seenProjNames.add(fb.name.toLowerCase());
          resolvedProjects.push(fb);
        }
      }

      const resolvedSummary =
        safeTrimmedString(imported.summary) ||
        `Builder showcasing projects across ${resolvedSkills.slice(0, 5).join(', ') || 'software engineering'} (${allUrls.join(', ')}).`;

      const highlightsLines = [
        `Sources: ${allUrls.join(', ')}`,
        resolvedSummary ? `Summary: ${resolvedSummary}` : '',
        resolvedSkills.length ? `Skills: ${resolvedSkills.join(', ')}` : '',
        resolvedProjects.length
          ? `Key Projects:\n${resolvedProjects
              .map(
                (p) =>
                  `- ${p.name}: ${p.impact}${
                    p.techStack?.length ? ` [${p.techStack.join(', ')}]` : ''
                  }`
              )
              .join('\n')}`
          : '',
      ].filter(Boolean);

      res.json({
        imported: {
          fullName: safeTrimmedString(imported.fullName) || fallbackFullName || '',
          targetRole: safeTrimmedString(imported.targetRole),
          yearsExperience: safeTrimmedString(imported.yearsExperience),
          summary: resolvedSummary,
          coreSkills: resolvedSkills,
          projects: resolvedProjects,
          highlightsText: highlightsLines.join('\n\n'),
        },
        resolvedUrls: {
          githubUrl: normGithub || undefined,
          portfolioUrl: normPortfolio || undefined,
          sourceLinks: allUrls,
        },
        sources,
        modelUsed: finalModelUsed,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/resume/import-links');
      res.status(status).json({ error: message, code });
    }
  });
}
