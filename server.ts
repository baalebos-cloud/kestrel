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
import {
  extractReadableHtmlText,
  isSafePublicUrl,
  normalizeUrlInput,
  parseGitHubUrl,
  parseUrlList,
  type ImportedSourceStatus,
} from './src/utils/linkImporter.ts';
import {
  buildConsultingContextBlock,
  resolveCoachingCategory,
} from './src/utils/consultingPrep.ts';
import { buildJobDescriptionContextBlock } from './src/utils/jobDescription.ts';
import { withModelFailover } from './src/utils/modelFailover.ts';
import type { ConsultingBrief, EngagementType, JobDescriptionProfile } from './src/types.ts';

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

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('403')) {
    return {
      status: 403,
      message: 'API key permission issue. Please verify your key in Settings > Secrets.',
    };
  }
  if (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('high demand') ||
    raw.includes('ETIMEDOUT') ||
    raw.includes('TIMED_OUT')
  ) {
    return {
      status: 503,
      message:
        'Live model upstream stalled or hit high demand. Retrying or using Offline Vault keeps your answer moving.',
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
  githubUrl?: string;
  portfolioUrl?: string;
}

function buildResumeContextBlock(
  resume?: ResumePayload | null,
  options: { compact?: boolean } = {}
): string {
  if (!resume) {
    return 'No candidate resume uploaded yet. Provide crisp, senior-level general engineering examples.';
  }
  const compact = Boolean(options.compact);
  const projectLines = (resume.projects || [])
    .slice(0, compact ? 5 : 8)
    .map(
      (p) =>
        `- ${p.name}: ${p.impact}${p.techStack?.length ? ` [${p.techStack.join(', ')}]` : ''}`
    )
    .join('\n');

  const hasStructured =
    Boolean(resume.summary?.trim()) ||
    Boolean(resume.coreSkills?.length && resume.coreSkills.length >= 3) ||
    Boolean(resume.projects?.length);

  return [
    `Candidate: ${resume.fullName || 'Candidate'}`,
    `Target Role: ${resume.targetRole || 'Software Engineer'}`,
    !compact && resume.githubUrl ? `GitHub: ${resume.githubUrl}` : '',
    !compact && resume.portfolioUrl ? `Portfolio: ${resume.portfolioUrl}` : '',
    resume.summary ? `Summary: ${resume.summary}` : '',
    resume.coreSkills?.length
      ? `Core Skills: ${resume.coreSkills.slice(0, compact ? 14 : 24).join(', ')}`
      : '',
    projectLines ? `Key Projects & Repositories:\n${projectLines}` : '',
    resume.rawText && (!compact || !hasStructured)
      ? `Resume & Portfolio Excerpt:\n${resume.rawText.slice(0, compact ? 1200 : 5000)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const GITHUB_FETCH_HEADERS = {
  'User-Agent': 'kestrel-interview-copilot',
  Accept: 'application/vnd.github+json',
};

async function fetchPublicHtmlText(url: string): Promise<{ text: string; isSparse: boolean }> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; KestrelInterviewCopilot/1.0)',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
  });
  if (res.url && !isSafePublicUrl(res.url)) {
    throw new Error('Redirected to a restricted host.');
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const body = await res.text();
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const text = contentType.includes('text/plain')
    ? body.trim().slice(0, 10000)
    : extractReadableHtmlText(body, 10000);
  return { text, isSparse: text.length < 320 };
}

async function fetchGitHubUserContext(
  owner: string,
  originalUrl: string
): Promise<{
  text: string;
  fallbackName: string;
  fallbackSkills: string[];
  fallbackProjects: Array<{ name: string; impact: string; techStack: string[] }>;
  status: ImportedSourceStatus;
}> {
  try {
    const [userRes, reposRes] = await Promise.all([
      fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        headers: GITHUB_FETCH_HEADERS,
        signal: AbortSignal.timeout(8000),
      }),
      fetch(
        `https://api.github.com/users/${encodeURIComponent(
          owner
        )}/repos?sort=updated&per_page=10&type=owner`,
        {
          headers: GITHUB_FETCH_HEADERS,
          signal: AbortSignal.timeout(8000),
        }
      ),
    ]);

    if (userRes.status === 403 || reposRes.status === 403) {
      const htmlFallback = await fetchPublicHtmlText(originalUrl);
      return {
        text: `GitHub Profile (${originalUrl}):\n${htmlFallback.text}`,
        fallbackName: '',
        fallbackSkills: [],
        fallbackProjects: [],
        status: {
          url: originalUrl,
          kind: 'github_profile',
          status: htmlFallback.text.length > 80 ? 'partial' : 'failed',
          detail: 'Fetched profile HTML fallback (GitHub API rate limit)',
        },
      };
    }

    if (!userRes.ok) {
      throw new Error(`GitHub user lookup returned ${userRes.status}`);
    }

    const user = (await userRes.json()) as {
      login?: string;
      name?: string;
      bio?: string;
      company?: string;
      location?: string;
      blog?: string;
      public_repos?: number;
    };

    const reposRaw = reposRes.ok
      ? ((await reposRes.json()) as Array<{
          name: string;
          description?: string | null;
          language?: string | null;
          stargazers_count?: number;
          topics?: string[];
          homepage?: string | null;
          fork?: boolean;
        }>)
      : [];

    const prioritizedRepos = reposRaw
      .filter((r) => !r.fork || (r.stargazers_count || 0) > 0 || Boolean(r.description))
      .slice(0, 8);

    const readmeCandidates = prioritizedRepos.slice(0, 3);
    const readmes = await Promise.all(
      readmeCandidates.map(async (repo) => {
        try {
          const rRes = await fetch(
            `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
              repo.name
            )}/readme`,
            {
              headers: {
                'User-Agent': 'kestrel-interview-copilot',
                Accept: 'application/vnd.github.raw+json',
              },
              signal: AbortSignal.timeout(4000),
            }
          );
          if (!rRes.ok) return null;
          const rawMd = await rRes.text();
          return {
            name: repo.name,
            excerpt: rawMd.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 450),
          };
        } catch {
          return null;
        }
      })
    );

    const readmeMap = new Map(
      readmes.filter((r): r is { name: string; excerpt: string } => Boolean(r)).map((r) => [r.name, r.excerpt])
    );

    const fallbackSkills = Array.from(
      new Set(
        prioritizedRepos
          .flatMap((r) => [r.language || '', ...(r.topics || [])])
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );

    const fallbackProjects = prioritizedRepos
      .filter((r) => r.description || r.language || r.homepage)
      .slice(0, 6)
      .map((r) => ({
        name: r.name,
        impact:
          r.description?.trim() ||
          `Public GitHub project${r.homepage ? ` deployed at ${r.homepage}` : ''}`,
        techStack: Array.from(
          new Set([r.language || '', ...(r.topics || [])].filter(Boolean))
        ),
      }));

    const lines: string[] = [
      `GitHub Profile: ${originalUrl}`,
      user.name ? `Name: ${user.name}` : `Username: ${user.login || owner}`,
      user.bio ? `Bio: ${user.bio}` : '',
      user.company ? `Company: ${user.company}` : '',
      user.location ? `Location: ${user.location}` : '',
      user.blog ? `Website: ${user.blog}` : '',
      `Public Repositories (${prioritizedRepos.length} shown):`,
      ...prioritizedRepos.map((r) => {
        const meta = [
          r.language ? `lang: ${r.language}` : '',
          r.stargazers_count ? `stars: ${r.stargazers_count}` : '',
          r.topics?.length ? `topics: ${r.topics.join(', ')}` : '',
          r.homepage ? `live: ${r.homepage}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        const readmeExcerpt = readmeMap.get(r.name);
        return `- ${r.name}${meta ? ` (${meta})` : ''}: ${r.description || 'Repository project'}${
          readmeExcerpt ? `\n  README: ${readmeExcerpt}` : ''
        }`;
      }),
    ].filter(Boolean);

    return {
      text: lines.join('\n'),
      fallbackName: user.name || '',
      fallbackSkills,
      fallbackProjects,
      status: {
        url: originalUrl,
        kind: 'github_profile' as const,
        status: 'ok' as const,
        detail: `Fetched ${prioritizedRepos.length} repositories from @${owner}`,
      },
    };
  } catch (err) {
    return {
      text: '',
      fallbackName: '',
      fallbackSkills: [] as string[],
      fallbackProjects: [] as Array<{ name: string; impact: string; techStack: string[] }>,
      status: {
        url: originalUrl,
        kind: 'github_profile' as const,
        status: 'failed' as const,
        detail: err instanceof Error ? err.message : 'Unable to fetch GitHub profile',
      },
    };
  }
}

async function fetchGitHubRepoContext(
  owner: string,
  repo: string,
  originalUrl: string
): Promise<{ text: string; status: ImportedSourceStatus }> {
  try {
    const [repoRes, readmeRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: GITHUB_FETCH_HEADERS,
        signal: AbortSignal.timeout(8000),
      }),
      fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
        {
          headers: {
            'User-Agent': 'kestrel-interview-copilot',
            Accept: 'application/vnd.github.raw+json',
          },
          signal: AbortSignal.timeout(6000),
        }
      ),
    ]);

    if (repoRes.status === 403) {
      const htmlFallback = await fetchPublicHtmlText(originalUrl);
      return {
        text: `GitHub Repo (${originalUrl}):\n${htmlFallback.text}`,
        status: {
          url: originalUrl,
          kind: 'github_repo',
          status: htmlFallback.text.length > 80 ? 'partial' : 'failed',
          detail: 'Fetched repository HTML fallback',
        },
      };
    }

    if (!repoRes.ok) {
      throw new Error(`GitHub repo lookup returned ${repoRes.status}`);
    }

    const repoData = (await repoRes.json()) as {
      full_name?: string;
      description?: string;
      language?: string;
      topics?: string[];
      homepage?: string;
      stargazers_count?: number;
    };
    const readmeText = readmeRes.ok
      ? (await readmeRes.text()).replace(/\s+/g, ' ').trim().slice(0, 3000)
      : '';

    const text = [
      `GitHub Repository: ${repoData.full_name || `${owner}/${repo}`} (${originalUrl})`,
      repoData.description ? `Description: ${repoData.description}` : '',
      repoData.language ? `Primary Language: ${repoData.language}` : '',
      repoData.topics?.length ? `Topics: ${repoData.topics.join(', ')}` : '',
      repoData.homepage ? `Live URL: ${repoData.homepage}` : '',
      readmeText ? `README:\n${readmeText}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      text,
      status: {
        url: originalUrl,
        kind: 'github_repo',
        status: 'ok',
        detail: `Fetched ${owner}/${repo}${readmeText ? ' + README' : ''}`,
      },
    };
  } catch (err) {
    return {
      text: '',
      status: {
        url: originalUrl,
        kind: 'github_repo',
        status: 'failed',
        detail: err instanceof Error ? err.message : 'Unable to fetch repository',
      },
    };
  }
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

  // 1b. Import Candidate Context from GitHub Profile/Repos & Portfolio URLs
  app.post('/api/resume/import-links', async (req, res) => {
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

      const ai = getAiClient();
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
                : `Extracted ${page.text.length.toLocaleString()} chars of portfolio content`,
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

      // For JS-rendered SPAs or pages that blocked simple HTML fetch, ask Gemini URL Context tool
      if (sparseUrls.length > 0) {
        try {
          const urlCtxRes = await withModelFailover(
            'gemini-4-hydrogen',
            'gemini-3.1-flash-lite',
            (modelToUse) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: `Read these public developer portfolio/project URLs and summarize the candidate's name, role, technical skills, projects (with what each project does and technologies used), and certifications:\n${sparseUrls.join(
                  '\n'
                )}`,
                config: {
                  tools: [{ urlContext: {} }],
                },
              })
          );
          const urlCtxText = (urlCtxRes.result.text || '').trim();
          if (urlCtxText.length > 40) {
            collectedTexts.push(`URL Context Summary:\n${urlCtxText.slice(0, 5000)}`);
            for (const src of sources) {
              if (sparseUrls.includes(src.url)) {
                src.status = 'ok';
                src.detail = 'Extracted via Gemini URL Context';
              }
            }
          }
        } catch {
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

      const combinedDossier = collectedTexts.join('\n\n---\n\n').slice(0, 12000);
      const runExtraction = (modelToUse: string) =>
        ai.models.generateContent({
          model: modelToUse,
          contents: `Extract structured interview context from these fetched candidate sources.${
            targetRole ? ` Target Role preference: ${targetRole}.` : ''
          }\n\nSources:\n${combinedDossier}\n\nReturn compact JSON matching the schema with:
- fullName: candidate full name
- targetRole: concise engineering title
- yearsExperience: optional short string
- summary: concise 2-sentence engineering bio citing real focus areas
- coreSkills: up to 16 concrete technologies/frameworks/tools (short strings)
- projects: 5 to 8 notable projects combining portfolio highlights AND GitHub repositories (e.g. dare, Debugmate, TownScribe, LivenessAuth, etc.), each with name, a non-empty 1-sentence factual description/impact, and techStack array`,
          config: {
            thinkingConfig: {
              thinkingLevel:
                modelToUse === 'gemini-3.1-flash-lite'
                  ? ThinkingLevel.MINIMAL
                  : ThinkingLevel.LOW,
            },
            ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 1600 } : {}),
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
        });

      const { result: primaryRes, modelUsed: initialModel } = await withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        runExtraction
      );

      type ExtractedLinksShape = {
        fullName?: string;
        targetRole?: string;
        yearsExperience?: string;
        summary?: string;
        coreSkills?: string[];
        projects?: Array<{ name: string; impact?: string; techStack?: string[] }>;
      };

      let finalModelUsed = initialModel;
      let imported = safeParseJsonServer<ExtractedLinksShape>(primaryRes.text, {});

      // If flash-lite returned truncated/unparseable JSON, cleanly fall back to gemini-4-hydrogen
      if (
        (!Array.isArray(imported.projects) || imported.projects.length === 0) &&
        (!Array.isArray(imported.coreSkills) || imported.coreSkills.length === 0) &&
        initialModel !== 'gemini-4-hydrogen'
      ) {
        try {
          const retryRes = await runExtraction('gemini-4-hydrogen');
          const retryParsed = safeParseJsonServer<ExtractedLinksShape>(retryRes.text, {});
          if (
            (retryParsed.projects && retryParsed.projects.length > 0) ||
            (retryParsed.coreSkills && retryParsed.coreSkills.length > 0)
          ) {
            imported = retryParsed;
            finalModelUsed = 'gemini-4-hydrogen';
          }
        } catch {
          // Fall through to deterministic metadata fallback below
        }
      }

      const resolvedSkills = Array.from(
        new Set([
          ...(Array.isArray(imported.coreSkills) ? imported.coreSkills : []),
          ...fallbackSkillsPool,
        ].map((s) => s.trim()).filter(Boolean))
      ).slice(0, 18);

      const fallbackProjByName = new Map(
        fallbackProjectsPool.map((p) => [p.name.toLowerCase(), p])
      );
      const aiProjects = (Array.isArray(imported.projects) ? imported.projects : [])
        .filter((p) => p?.name?.trim())
        .map((p) => {
          const fb = fallbackProjByName.get(p.name.trim().toLowerCase());
          return {
            name: p.name.trim(),
            impact:
              p.impact?.trim() ||
              fb?.impact ||
              `Project showcased in candidate portfolio/GitHub${
                p.techStack?.length ? ` built with ${p.techStack.join(', ')}` : ''
              }`,
            techStack:
              Array.isArray(p.techStack) && p.techStack.length > 0
                ? p.techStack
                : fb?.techStack || [],
          };
        });

      // Supplement with GitHub repository metadata if fewer than 4 projects were extracted
      const seenProjNames = new Set(aiProjects.map((p) => p.name.toLowerCase()));
      const resolvedProjects = [...aiProjects];
      for (const fb of fallbackProjectsPool) {
        if (resolvedProjects.length >= 8) break;
        if (!seenProjNames.has(fb.name.toLowerCase())) {
          seenProjNames.add(fb.name.toLowerCase());
          resolvedProjects.push(fb);
        }
      }

      const resolvedSummary =
        imported.summary?.trim() ||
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
          fullName: imported.fullName?.trim() || fallbackFullName || '',
          targetRole: imported.targetRole?.trim() || '',
          yearsExperience: imported.yearsExperience?.trim() || '',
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
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 1c. Consulting Call Brief & Rate Prep Synthesizer
  app.post('/api/consulting/prep', async (req, res) => {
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

      const ai = getAiClient();
      const resumeBlock = buildResumeContextBlock(resume);
      const briefInput = [
        clientTopic?.trim() ? `Client Topic: ${clientTopic.trim()}` : '',
        targetCompanies?.trim() ? `Target Companies: ${targetCompanies.trim()}` : '',
        hourlyRate?.trim() ? `User's Entered Hourly Rate: ${hourlyRate.trim()}` : '',
        rawBrief?.trim() ? `Email / Engagement Brief:\n${rawBrief.trim().slice(0, 6000)}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const { result: prepRes, modelUsed } = await withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: `Prepare a consulting call brief, hourly rate guidance, key advisory talking points, and a concise client/expert-network reply email.

Consultant Profile:
${resumeBlock}

Engagement Request:
${briefInput}

Rules:
- Strictly reinforce non-confidentiality: rely only on public knowledge, open benchmarks, and independent consulting/OSS experience.
- If the user's rate is blank, suggest a competitive USD hourly benchmark range suitable for technical cloud/MLOps/AI consulting. If a rate was provided, comment briefly on positioning it cleanly.
- Make "replyDraft" polite, concise, direct, confirming non-confidentiality, stating availability for a 5-10 min scoping chat, and addressing hourly rate professionally.`,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  modelToUse === 'gemini-3.1-flash-lite'
                    ? ThinkingLevel.MINIMAL
                    : ThinkingLevel.LOW,
              },
              ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 1600 } : {}),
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
          })
      );

      const parsed = safeParseJsonServer<{
        clientTopic?: string;
        targetCompanies?: string;
        recommendedRateRange?: string;
        advisorSummary?: string;
        prepTalkingPoints?: string[];
        replyDraft?: string;
      }>(prepRes.text, {});

      res.json({
        prep: {
          clientTopic: parsed.clientTopic?.trim() || clientTopic?.trim() || 'Technical Advisory Call',
          targetCompanies: parsed.targetCompanies?.trim() || targetCompanies?.trim() || '',
          recommendedRateRange:
            parsed.recommendedRateRange?.trim() ||
            hourlyRate?.trim() ||
            '$250–$400/hr (expert network benchmark for Cloud/MLOps specialists)',
          advisorSummary:
            parsed.advisorSummary?.trim() ||
            'Independent technical perspective grounded in cloud, DevOps, and AI infrastructure architecture.',
          prepTalkingPoints: Array.isArray(parsed.prepTalkingPoints)
            ? parsed.prepTalkingPoints.map(String).filter(Boolean).slice(0, 6)
            : [],
          replyDraft: parsed.replyDraft?.trim() || '',
        },
        modelUsed,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 1d. Job Description Parser & Role-Tailoring Synthesizer (text, PDF, or public URL)
  app.post('/api/job/parse', async (req, res) => {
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

      const ai = getAiClient();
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
- Set "extractedText" to a clean, plain-text, human-readable version of the job description (max 4500 chars; no markdown code blocks).`;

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
        : `${promptText}\n\nJob Description Source:\n${combinedText.slice(0, 10000)}`;

      const { result: jdRes, modelUsed } = await withModelFailover(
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
              ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 1800 } : {}),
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
          })
      );

      const parsed = safeParseJsonServer<{
        jobTitle?: string;
        companyName?: string;
        mustHaveSkills?: string[];
        keyResponsibilities?: string[];
        focusSummary?: string;
        extractedText?: string;
      }>(jdRes.text, {});

      res.json({
        jobDescription: {
          jobTitle: parsed.jobTitle?.trim() || jobTitle?.trim() || 'Target Engineering Role',
          companyName: parsed.companyName?.trim() || companyName?.trim() || '',
          sourceUrl: resolvedUrl || undefined,
          rawText:
            (parsed.extractedText?.trim().length || 0) > 40
              ? parsed.extractedText!.trim()
              : combinedText,
          mustHaveSkills: Array.isArray(parsed.mustHaveSkills)
            ? parsed.mustHaveSkills.map(String).filter(Boolean).slice(0, 16)
            : [],
          keyResponsibilities: Array.isArray(parsed.keyResponsibilities)
            ? parsed.keyResponsibilities.map(String).filter(Boolean).slice(0, 6)
            : [],
          focusSummary:
            parsed.focusSummary?.trim() ||
            'Emphasize production ownership, scalable systems impact, and concrete alignment with the listed stack.',
        },
        modelUsed,
      });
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
              ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 120 } : {}),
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
        { attemptTimeoutMs: 5500 }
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
  }
  return fallback;
}

  // 3. Real-Time Interview & Consulting Answer Generation
  // Low-latency mode uses gemini-3.1-flash-lite; Deep Thinking mode uses gemini-4-hydrogen with ThinkingLevel.HIGH (no maxOutputTokens)
  app.post('/api/interview/answer', async (req, res) => {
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

      const ai = getAiClient();
      const resolvedCategory = resolveCoachingCategory(mode, question, engagementType);
      const resumeBlock = buildResumeContextBlock(resume, { compact: true });
      const consultingBlock =
        engagementType === 'consulting'
          ? buildConsultingContextBlock(consultingBrief, { compact: true })
          : '';
      const jdBlock =
        engagementType !== 'consulting'
          ? buildJobDescriptionContextBlock(jobDescription, { compact: true })
          : '';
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
${resumeBlock}${consultingBlock ? `\n\nActive Consulting Call Brief:\n${consultingBlock}` : ''}${
        jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''
      }${recentContext}

${
  isConsulting
    ? 'Speak as a confident, independent senior technical consultant advising a client/investor peer-to-peer. Provide objective market, pricing, latency/TCO, and architectural trade-offs strictly from public facts and general engineering experience without disclosing any confidential employer/client data.'
    : "If the question asks about experience or projects not covered in the candidate's resume or imported GitHub/portfolio context, provide an accurate, senior-level conceptual/technical answer cleanly without fabricating fake personal experience. Tailor terminology and priorities to the Target Job Description when provided."
}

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
          }),
        {
          attemptTimeoutMs: deepThinking ? 12000 : 8000,
          fallbackTimeoutMs: 12000,
        }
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

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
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
      const ai = getAiClient();
      const isConsulting = engagementType === 'consulting';
      const resolvedCategory = resolveCoachingCategory(mode, question, engagementType);
      const resumeBlock = buildResumeContextBlock(resume, { compact: true });
      const consultingBlock = isConsulting
        ? buildConsultingContextBlock(consultingBrief, { compact: true })
        : '';
      const jdBlock = !isConsulting
        ? buildJobDescriptionContextBlock(jobDescription, { compact: true })
        : '';
      const recentContext =
        conversationContext.length > 0
          ? `\nRecent context:\n${conversationContext.slice(-3).join('\n')}`
          : '';

      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

      const spokenPrompt = `${isConsulting ? 'Client / Analyst Question' : 'Interviewer Question'}: "${question}"
Category: ${resolvedCategory}
Engagement Mode: ${isConsulting ? 'Consulting / Expert Advisory Call' : 'Job Interview'}
${isConsulting ? 'Consultant Background (Portfolio & GitHub)' : 'Candidate Context (Resume, GitHub & Portfolio)'}:
${resumeBlock}${consultingBlock ? `\n\nActive Consulting Call Brief:\n${consultingBlock}` : ''}${
        jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''
      }${recentContext}

${
  isConsulting
    ? 'Write ONLY the natural, peer-to-peer first-person spoken advisory response (85-125 words) for a live consulting teleprompter. Deliver objective architectural, market, vendor, and cost/latency trade-offs grounded in public facts and independent hands-on experience. Never fabricate non-public insider metrics. Start immediately with the direct answer—no preamble, no markdown, no bullet points.'
    : "Write ONLY the natural, first-person spoken answer (85-120 words) that the candidate can read smoothly aloud on a teleprompter. Cite matching projects or skills from Candidate Context and align framing to Target Job Description requirements when relevant; if the question goes beyond the candidate's listed experience, answer cleanly with strong engineering principles without inventing fake personal projects. Start immediately with the direct answer—no preamble, no markdown, no bullet points."
}`;

      const categoryInstructions =
        resolvedCategory === 'technical'
          ? `Include "codeSnippet": { "language": "typescript", "code": "...concise <20 lines...", "complexity": "Time: O(...) · Space: O(...)" }.`
          : resolvedCategory === 'behavioral'
          ? `Include "starBreakdown": { "situation": "...", "task": "...", "action": "...", "result": "..." } referencing the candidate resume.`
          : resolvedCategory === 'system_design'
          ? `Include "architectureDiagram": { "title": "...", "nodes": [{ "id": "n1", "label": "...", "tier": "client|edge|service|async|data", "detail": "short" }], "edges": [{ "from": "n1", "to": "n2", "label": "short" }] } with 5 nodes and 4-5 edges.`
          : 'Do NOT include codeSnippet, starBreakdown, or architectureDiagram unless directly essential—just focus on crisp strategic advisory keyBullets and coachingTips.';

      // Minimal ~150-token context for cues/diagrams
      const miniMetaContext = [
        resume?.targetRole ? `Role: ${resume.targetRole}` : '',
        resume?.coreSkills?.length ? `Skills: ${resume.coreSkills.slice(0, 8).join(', ')}` : '',
        resume?.projects?.length
          ? `Projects: ${resume.projects
              .slice(0, 3)
              .map((p) => p.name)
              .join(', ')}`
          : '',
        !isConsulting && jobDescription?.jobTitle
          ? `Target JD: ${jobDescription.jobTitle}${
              jobDescription.companyName ? ` @ ${jobDescription.companyName}` : ''
            }`
          : '',
        isConsulting && consultingBrief?.targetCompanies
          ? `Vendors: ${consultingBrief.targetCompanies}`
          : '',
      ]
        .filter(Boolean)
        .join(' | ');

      // Open stream AND consume until first non-empty text token inside bounded timeout so empty/stalled streams fail over rapidly
      const streamSession = await withModelFailover(
        primaryModel,
        fallbackModel,
        async (modelToUse) => {
          const stream = await ai.models.generateContentStream({
            model: modelToUse,
            contents: spokenPrompt,
            config: {
              ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                : modelToUse === 'gemini-3.1-flash-lite'
                ? {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
                    maxOutputTokens: 300,
                  }
                : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
              systemInstruction: isConsulting
                ? 'You are Kestrel, an ultra-low-latency live consulting teleprompter helping an independent Cloud/MLOps/AI consultant deliver authoritative, NDA-safe advisory responses aloud.'
                : 'You are Kestrel, an ultra-low-latency live interview teleprompter. Speak in clean, conversational first-person prose ready to be read aloud immediately.',
            },
          });
          const iter = stream[Symbol.asyncIterator]();
          let firstNonEmpty = '';
          while (true) {
            const step = await iter.next();
            if (step.done) break;
            const txt = step.value?.text || '';
            if (txt) {
              firstNonEmpty = txt;
              break;
            }
          }
          if (!firstNonEmpty) {
            throw new Error(`Empty response stream from ${modelToUse}`);
          }
          return { iter, firstNonEmpty };
        },
        {
          attemptTimeoutMs: deepThinking ? 11000 : 6500,
          fallbackTimeoutMs: 10000,
          onFailover: (_from, to) => {
            sendEvent('ping', { stage: `switching_${to}` });
          },
        }
      );

      if (clientClosed) {
        if (!res.writableEnded) res.end();
        return;
      }

      // Emit first token immediately before starting background cues
      let fullSpoken = streamSession.result.firstNonEmpty;
      sendEvent('chunk', { text: fullSpoken });

      // Launch background metadata cues AFTER chunk #1 is delivered to eliminate t=0 API contention
      const metaPromise = withModelFailover(
        'gemini-3.1-flash-lite',
        'gemini-4-hydrogen',
        (modelToUse) =>
          ai.models.generateContent({
            model: modelToUse,
            contents: `Question: "${question}"\nCategory: ${resolvedCategory}\nMode: ${
              isConsulting ? 'Consulting Advisory' : 'Job Interview'
            }\n${miniMetaContext ? `Profile: ${miniMetaContext}\n` : ''}\nReturn compact JSON with:\n- "keyBullets": 3-4 short strings (<= 10 words each)\n- "coachingTips": 1-2 short strings\n${categoryInstructions}`,
            config: {
              thinkingConfig: {
                thinkingLevel:
                  modelToUse === 'gemini-3.1-flash-lite'
                    ? ThinkingLevel.MINIMAL
                    : ThinkingLevel.LOW,
              },
              ...(modelToUse === 'gemini-3.1-flash-lite' ? { maxOutputTokens: 700 } : {}),
              systemInstruction:
                'Return ONLY compact valid JSON with the requested cues and optional technical/STAR/diagram artifact.',
              responseMimeType: 'application/json',
            },
          }),
        { attemptTimeoutMs: 6500, fallbackTimeoutMs: 8000 }
      ).catch(() => null);

      for await (const chunk of {
        [Symbol.asyncIterator]: () => streamSession.result.iter,
      }) {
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

      // Signal immediately that spoken words are complete so HUD never blocks waiting on background diagrams
      sendEvent('spoken_done', {
        question,
        category: resolvedCategory,
        spokenAnswer: fullSpoken.trim(),
        modelUsed: streamSession.modelUsed,
        deepThinking,
      });

      // Bound background enrichment wait to max 3s after spoken stream completes
      const metaRes = await Promise.race([
        metaPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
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
        modelUsed: streamSession.modelUsed,
        deepThinking,
      });
      if (!res.writableEnded) res.end();
    } catch (err) {
      const { message } = formatGeminiError(err);
      sendEvent('error', { error: message });
      if (!res.writableEnded) res.end();
    } finally {
      clearInterval(pingTimer);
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

  // 5. Multi-Turn Interview & Consulting Coaching Chat
  app.post('/api/interview/chat', async (req, res) => {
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

      const ai = getAiClient();
      const isConsulting = engagementType === 'consulting';
      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
      const resumeBlock = buildResumeContextBlock(resume);
      const consultingBlock = isConsulting ? buildConsultingContextBlock(consultingBrief) : '';
      const jdBlock = !isConsulting ? buildJobDescriptionContextBlock(jobDescription) : '';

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
              systemInstruction: isConsulting
                ? `You are Kestrel, an elite technical consulting & expert-network advisor grounded in the consultant's profile and active call brief.\n\nConsultant Profile:\n${resumeBlock}${
                    consultingBlock ? `\n\nActive Call Brief:\n${consultingBlock}` : ''
                  }\n\nProvide crisp, high-signal advisory preparation: rate calibration, client outreach replies, vendor/market comparisons, architecture trade-offs, and non-confidentiality boundaries.`
                : `You are Kestrel, an elite personal interview coach grounded in the candidate's resume${
                    jdBlock ? ' and target job description' : ''
                  }.\n\n${resumeBlock}${
                    jdBlock ? `\n\nTarget Job Description:\n${jdBlock}` : ''
                  }\n\nProvide clear, tactical, high-signal advice for technical coding, behavioral STAR framing, and system design trade-offs aligned with the target role. Keep formatting crisp with concrete code or numbered steps when useful.`,
            },
          });
          return chat.sendMessage({ message });
        },
        { attemptTimeoutMs: deepThinking ? 32000 : 14000 }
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
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !hmrDisabled,
        ws: { server },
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
