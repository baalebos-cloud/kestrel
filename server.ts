import 'dotenv/config';
import fs from 'fs';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { getApp, getApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth, type Auth as AdminAuth } from 'firebase-admin/auth';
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
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
  sanitizeResumeProfile,
} from './src/utils/profileSanitizer.ts';
import {
  buildEntrySearchableText,
  isSampleDatasetEntry,
  sanitizeDatasetEntry,
} from './src/utils/personalDataset.ts';
import {
  formatGroundedDatasetPromptBlock,
  l2Normalize,
  retrieveTopDatasetEntries,
  type RetrievedDatasetMatch,
} from './src/utils/hybridRetrieval.ts';
import {
  buildRubricAuditInput,
  buildRubricAuditResultFromDecisions,
  RUBRIC_QUESTIONS,
  type RawDecisionAnswersMap,
} from './src/utils/rubricAudit.ts';
import {
  ProviderCooldownTracker,
  withModelFailover,
} from './src/utils/modelFailover.ts';
import { extractPdfTextFromBase64 } from './src/utils/pdfExtractor.ts';
import { resolveAuthPolicy, type AuthPolicy } from './server/authPolicy.ts';
import {
  MemoryTokenBucketStore,
  principalKey,
  rateLimit,
  scaledRule,
  type RateLimitRule,
} from './server/rateLimiter.ts';
import { readTextCapped, safeFetch, UnsafeUrlError } from './server/safeFetch.ts';
import { DatasetContextCache } from './server/datasetCache.ts';
import {
  EMPTY_DATASET_FINGERPRINT,
  isDatasetFingerprint,
  MAX_SYNCED_DATASET_ENTRIES,
} from './src/utils/datasetFingerprint.ts';
import {
  ConcurrentSessionRegistry,
  isAllowedOrigin,
  loadWsLimits,
  MessageRateGuard,
  parseAllowedOrigins,
  parseAuthFrame,
} from './server/wsGuard.ts';
import { mergeWithHeuristicFallback } from './src/utils/resumeFallbackParser.ts';
import { DelimitedStreamParser, META_MARKER } from './src/utils/streamDelimiter.ts';
import {
  completeWithOpenAiCompatibleFallback,
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  streamWithOpenAiCompatibleFallback,
  transcribeWithFallbackProviders,
  type ChatTurnMessage,
} from './src/utils/llmFallback.ts';
import type {
  ConsultingBrief,
  DatasetCitation,
  EngagementType,
  JobDescriptionProfile,
  PersonalDatasetEntry,
  QuestionCategory,
} from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const aiClientCache = new Map<string, GoogleGenAI>();
const geminiCooldown = new ProviderCooldownTracker();

let cachedAdminAuth: AdminAuth | null | undefined;
function getAdminAuthInstance(): AdminAuth | null {
  if (cachedAdminAuth !== undefined) return cachedAdminAuth;
  try {
    let projectId = process.env.FIREBASE_PROJECT_ID?.trim() || '';
    if (!projectId) {
      const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: string };
        projectId = raw?.projectId?.trim() || '';
      }
    }
    if (!projectId || projectId === 'remixed-project-id') {
      cachedAdminAuth = null;
      return null;
    }
    const app = getApps().length ? getApp() : initializeAdminApp({ projectId });
    cachedAdminAuth = getAdminAuth(app);
    return cachedAdminAuth;
  } catch (err) {
    console.error('Firebase Admin initialisation failed:', err instanceof Error ? err.message : err);
    cachedAdminAuth = null;
    return null;
  }
}

let cachedAuthPolicy: AuthPolicy | undefined;
function getAuthPolicy(): AuthPolicy {
  if (!cachedAuthPolicy) {
    cachedAuthPolicy = resolveAuthPolicy({
      nodeEnv: process.env.NODE_ENV,
      authDisabledFlag: process.env.AUTH_DISABLED,
      adminAvailable: Boolean(getAdminAuthInstance()),
    });
  }
  return cachedAuthPolicy;
}

class AuthError extends Error {}

/** Returns the verified UID. Throws AuthError when the token is missing or invalid. */
async function verifyBearerToken(authHeader?: string): Promise<string> {
  const adminAuth = getAdminAuthInstance();
  if (!adminAuth) {
    throw new AuthError('Authentication service is not configured.');
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AuthError('Authentication required. Please sign in with Google.');
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    throw new AuthError('Missing Firebase authentication token.');
  }
  let decoded: Awaited<ReturnType<AdminAuth['verifyIdToken']>>;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch {
    throw new AuthError('Your session has expired or is invalid. Please sign in again.');
  }
  if (decoded.email && decoded.email_verified === false) {
    throw new AuthError('Verified email required to access Kestrel cloud services.');
  }
  return decoded.uid;
}

const requireFirebaseAuth: express.RequestHandler = async (req, res, next) => {
  const policy = getAuthPolicy();
  if (policy.mode === 'disabled') {
    next();
    return;
  }
  if (policy.mode === 'unavailable') {
    res.status(503).json({ error: 'Authentication service is not configured on this server.' });
    return;
  }
  try {
    const uid = await verifyBearerToken(req.headers.authorization);
    (req as express.Request & { authUid?: string }).authUid = uid;
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof AuthError ? err.message : 'Unauthorized request.',
    });
  }
};

async function embedTextsWithGemini(
  texts: string[],
  timeoutMs = 5000
): Promise<{ vectors: number[][]; modelUsed: string }> {
  const ai = getAiClient();
  const cleanTexts = texts.map((t) => t.trim().slice(0, 4000) || ' ');
  const runEmbed = async (withOutputDim: boolean) => {
    const res = await ai.models.embedContent({
      model: 'gemini-embedding-2',
      contents: cleanTexts,
      config: {
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...(withOutputDim ? { outputDimensionality: 256 } : {}),
      },
    });
    const list = res.embeddings || [];
    return list.map((item) => l2Normalize((item.values || []).slice(0, 256)));
  };

  try {
    const vectors = await runEmbed(true);
    if (vectors.length === cleanTexts.length) {
      return { vectors, modelUsed: 'gemini-embedding-2' };
    }
  } catch {
    // Fallback without outputDimensionality if unsupported by runtime endpoint
  }
  const vectors = await runEmbed(false);
  return { vectors, modelUsed: 'gemini-embedding-2' };
}

async function embedQueryFastForRetrieval(
  question: string,
  entries: PersonalDatasetEntry[]
): Promise<number[] | null> {
  if (!hasGeminiKey()) return null;
  const hasEntryVectors = entries.some((e) => e.embedding && e.embedding.length > 0);
  if (!hasEntryVectors) return null;
  const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
  if (!geminiCooldown.shouldAttemptPrimary(hasExternalFallback)) return null;
  try {
    const { vectors } = await embedTextsWithGemini([question], 650);
    return vectors[0] || null;
  } catch {
    return null;
  }
}

async function retrieveDatasetContextForPrompt(opts: {
  question: string;
  categoryHint?: QuestionCategory;
  /** Already-sanitised entries (from the dataset cache or sanitiseDatasetPayload). */
  entries: PersonalDatasetEntry[];
  hasCandidateResume?: boolean;
  topK?: number;
}): Promise<{
  matches: RetrievedDatasetMatch[];
  citations: DatasetCitation[];
  promptBlock: string;
}> {
  const allEntries = opts.entries;
  if (allEntries.length === 0) {
    return { matches: [], citations: [], promptBlock: '' };
  }

  const nonSampleEntries = allEntries.filter((e) => !isSampleDatasetEntry(e));
  const safeEntries =
    opts.hasCandidateResume || nonSampleEntries.length > 0 ? nonSampleEntries : allEntries;

  if (safeEntries.length === 0) {
    return { matches: [], citations: [], promptBlock: '' };
  }

  const isIntroPrompt =
    /\b(tell me (?:more )?about yourself|introduce yourself|walk me through your (?:background|resume|experience)|your background)\b/i.test(
      opts.question
    );

  const queryEmbedding = await embedQueryFastForRetrieval(opts.question, safeEntries);
  const matches = retrieveTopDatasetEntries({
    query: opts.question,
    queryEmbedding,
    categoryHint: opts.categoryHint,
    entries: safeEntries,
    topK: opts.topK ?? 4,
    minScore: isIntroPrompt ? 0.28 : 0.22,
  });

  return {
    matches,
    citations: matches.map((m) => m.citation),
    promptBlock: formatGroundedDatasetPromptBlock(matches),
  };
}

const MAX_DATASET_ENTRIES = MAX_SYNCED_DATASET_ENTRIES;

function sanitiseDatasetPayload(raw: unknown): PersonalDatasetEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_DATASET_ENTRIES)
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => sanitizeDatasetEntry(item));
}

const datasetCache = new DatasetContextCache({
  maxBytes: (Number.parseInt(process.env.DATASET_CACHE_MAX_MB || '', 10) || 256) * 1024 * 1024,
});
setInterval(() => datasetCache.sweep(), 10 * 60_000).unref();

const DATASET_RESYNC_RESPONSE = {
  error: 'Personal dataset context needs to be re-synced.',
  code: 'DATASET_RESYNC_REQUIRED',
} as const;

/**
 * Resolves the dataset for an AI request. Clients send `datasetFingerprint`
 * (cached copy) or, for backward compatibility, the full `datasetEntries`.
 * Returns null when the fingerprint is not cached here: respond 409 so the
 * client re-uploads once and retries.
 */
function resolveRequestDataset(
  req: express.Request,
  body: { datasetEntries?: unknown; datasetFingerprint?: unknown }
): PersonalDatasetEntry[] | null {
  if (Array.isArray(body.datasetEntries)) {
    return sanitiseDatasetPayload(body.datasetEntries);
  }
  const fingerprint = body.datasetFingerprint;
  if (!isDatasetFingerprint(fingerprint) || fingerprint === EMPTY_DATASET_FINGERPRINT) {
    return [];
  }
  return datasetCache.get(principalKey(req), fingerprint) ?? null;
}

function hasGeminiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function getAiClient(apiVersion?: string): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the environment.');
  }
  const cacheKey = `${apiKey}:${apiVersion || 'default'}`;
  const existing = aiClientCache.get(cacheKey);
  if (existing) {
    return existing;
  }
  const client = new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  aiClientCache.set(cacheKey, client);
  return client;
}

async function runTextWithGeminiOrFallback(opts: {
  geminiFn?: () => Promise<{ result: { text?: string }; modelUsed: string }>;
  systemInstruction: string;
  prompt?: string | (() => Promise<string | undefined>);
  messages?: ChatTurnMessage[];
  jsonMode?: boolean;
  maxTokens?: number;
  fallbackTimeoutMs?: number;
  externalSignal?: AbortSignal;
}): Promise<{ text: string; modelUsed: string }> {
  const fallbackProviders = getConfiguredFallbackProviders();
  const hasExternalFallback = fallbackProviders.length > 0;
  let lastGeminiErr: unknown = null;

  if (
    geminiCooldown.shouldAttemptPrimary(hasExternalFallback) &&
    hasGeminiKey() &&
    opts.geminiFn
  ) {
    try {
      const { result, modelUsed } = await opts.geminiFn();
      const text = (result.text || '').trim();
      if (text) {
        geminiCooldown.recordPrimarySuccess();
        return { text, modelUsed };
      }
      lastGeminiErr = new Error('Gemini returned empty response');
      geminiCooldown.recordPrimaryFailure(lastGeminiErr, hasExternalFallback);
    } catch (err) {
      if (
        opts.externalSignal?.aborted ||
        !shouldTriggerProviderFallback(err, opts.externalSignal)
      ) {
        throw err;
      }
      lastGeminiErr = err;
      geminiCooldown.recordPrimaryFailure(err, hasExternalFallback);
    }
  } else if (!hasGeminiKey()) {
    lastGeminiErr = new Error('GEMINI_API_KEY is not configured in the environment.');
  } else {
    lastGeminiErr = new Error('Gemini cooldown active; routing directly to fallback provider.');
  }

  if (hasExternalFallback) {
    const resolvedPrompt =
      typeof opts.prompt === 'function' ? await opts.prompt() : opts.prompt;
    const msgs: ChatTurnMessage[] =
      opts.messages && opts.messages.length > 0
        ? opts.messages
        : resolvedPrompt
        ? [{ role: 'user', content: resolvedPrompt }]
        : [];
    if (msgs.length > 0) {
      const fb = await completeWithOpenAiCompatibleFallback({
        systemInstruction: opts.systemInstruction,
        messages: msgs,
        jsonMode: opts.jsonMode,
        maxTokens: opts.maxTokens,
        timeoutMs: opts.fallbackTimeoutMs ?? 6500,
        externalSignal: opts.externalSignal,
        providers: fallbackProviders,
      });
      return { text: fb.text, modelUsed: fb.modelUsed };
    }
  }

  throw lastGeminiErr ?? new Error('No LLM provider succeeded.');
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
      message: 'Rate limit reached across active cloud providers. Offline Vault remains ready.',
    };
  }
  if (
    raw.includes('GEMINI_API_KEY is not configured') ||
    raw.includes('No Groq or OpenAI fallback API key configured')
  ) {
    return {
      status: 503,
      message:
        'No live cloud API key configured (Gemini, Groq, or OpenAI). Offline Vault mode remains ready.',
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
    return 'No candidate resume uploaded yet. Provide crisp, senior-level conceptual engineering examples without inventing fake employers or project names.';
  }
  const compact = Boolean(options.compact);
  const safeProjects = normalizeResumeProjects(resume.projects, compact ? 8 : 12);
  const safeSkills = normalizeStringList(resume.coreSkills, compact ? 18 : 24);
  const safeSummary = safeTrimmedString(resume.summary);
  const safeRawText = safeTrimmedString(resume.rawText);
  const projectLines = safeProjects
    .map(
      (p) =>
        `- ${p.name}: ${p.impact}${p.techStack.length ? ` [${p.techStack.join(', ')}]` : ''}`
    )
    .join('\n');

  const hasStructured =
    Boolean(safeSummary) ||
    safeSkills.length >= 3 ||
    safeProjects.length > 0;

  return [
    `Candidate: ${safeTrimmedString(resume.fullName) || 'Candidate'}`,
    `Target Role: ${safeTrimmedString(resume.targetRole) || 'Software Engineer'}`,
    resume.githubUrl ? `GitHub: ${safeTrimmedString(resume.githubUrl)}` : '',
    resume.portfolioUrl ? `Portfolio: ${safeTrimmedString(resume.portfolioUrl)}` : '',
    safeSummary ? `Summary: ${safeSummary}` : '',
    safeSkills.length ? `Core Skills: ${safeSkills.join(', ')}` : '',
    projectLines ? `Key Projects & Repositories:\n${projectLines}` : '',
    safeRawText
      ? `Resume & Portfolio Excerpt:\n${safeRawText.slice(
          0,
          compact ? (hasStructured ? 900 : 1800) : 5000
        )}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const GITHUB_FETCH_HEADERS = {
  'User-Agent': 'kestrel-interview-copilot',
  Accept: 'application/vnd.github+json',
};

// r.jina.ai renders JS-heavy pages server-side. It receives the user's URL, so
// it can be switched off with READER_PROXY_ENABLED=false for stricter privacy.
const readerProxyEnabled = (process.env.READER_PROXY_ENABLED || 'true').trim().toLowerCase() !== 'false';

async function fetchReadableViaJina(url: string): Promise<string> {
  if (!readerProxyEnabled || !isSafePublicUrl(url)) return '';
  try {
    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers: {
        'User-Agent': 'KestrelInterviewCopilot/1.0',
        Accept: 'text/plain, text/markdown;q=0.9',
        'X-Return-Format': 'markdown',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return '';
    const text = (await readTextCapped(res, 1024 * 1024))
      .replace(/\s+\n/g, '\n')
      .trim();
    return text.slice(0, 12000);
  } catch {
    return '';
  }
}

async function fetchPublicHtmlText(
  url: string
): Promise<{ text: string; isSparse: boolean; viaReader?: boolean }> {
  let directError: Error | null = null;
  try {
    // safeFetch validates every redirect hop and every resolved IP (SSRF guard).
    const res = await safeFetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await readTextCapped(res, 2 * 1024 * 1024);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const text = contentType.includes('text/plain')
      ? body.trim().slice(0, 10000)
      : extractReadableHtmlText(body, 10000);
    if (text.length >= 320) {
      return { text, isSparse: false };
    }
    // Sparse JS/SPA page — try headless markdown reader before returning partial text
    const readerText = await fetchReadableViaJina(url);
    if (readerText.length >= 160) {
      return { text: readerText, isSparse: false, viaReader: true };
    }
    return { text, isSparse: true };
  } catch (err) {
    directError = err instanceof Error ? err : new Error(String(err));
    // undici wraps connect-time errors; surface SSRF refusals without retrying via the reader.
    const cause = (err as { cause?: unknown })?.cause;
    if (err instanceof UnsafeUrlError || cause instanceof UnsafeUrlError) {
      throw new Error('URL points to a restricted or non-public host.');
    }
    const readerText = await fetchReadableViaJina(url);
    if (readerText.length >= 160) {
      return { text: readerText, isSparse: false, viaReader: true };
    }
    throw directError;
  }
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
  type GhRepoRow = {
    name: string;
    description?: string | null;
    language?: string | null;
    stargazers_count?: number;
    topics?: string[];
    homepage?: string | null;
    fork?: boolean;
  };

  try {
    const [userRes, page1Res] = await Promise.all([
      fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        headers: GITHUB_FETCH_HEADERS,
        signal: AbortSignal.timeout(8000),
      }),
      fetch(
        `https://api.github.com/users/${encodeURIComponent(
          owner
        )}/repos?sort=updated&per_page=100&page=1&type=owner`,
        {
          headers: GITHUB_FETCH_HEADERS,
          signal: AbortSignal.timeout(8000),
        }
      ),
    ]);

    if (userRes.status === 403 || page1Res.status === 403) {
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

    const page1Repos = page1Res.ok ? ((await page1Res.json()) as GhRepoRow[]) : [];
    const reposRaw: GhRepoRow[] = [...page1Repos];

    // Paginate additional pages (up to 300 public repositories total) when page 1 is full
    if (page1Repos.length === 100) {
      for (const pageNum of [2, 3]) {
        const nextRes = await fetch(
          `https://api.github.com/users/${encodeURIComponent(
            owner
          )}/repos?sort=updated&per_page=100&page=${pageNum}&type=owner`,
          {
            headers: GITHUB_FETCH_HEADERS,
            signal: AbortSignal.timeout(6000),
          }
        ).catch(() => null);
        if (!nextRes || !nextRes.ok) break;
        const pageItems = (await nextRes.json()) as GhRepoRow[];
        if (!Array.isArray(pageItems) || pageItems.length === 0) break;
        reposRaw.push(...pageItems);
        if (pageItems.length < 100) break;
      }
    }

    const prioritizedRepos = [...reposRaw]
      .filter((r) => !r.fork || (r.stargazers_count || 0) > 0 || Boolean(r.description))
      .sort((a, b) => {
        const scoreA =
          (a.fork ? 0 : 10) +
          (a.description ? 5 : 0) +
          (a.homepage ? 3 : 0) +
          Math.min(a.stargazers_count || 0, 20);
        const scoreB =
          (b.fork ? 0 : 10) +
          (b.description ? 5 : 0) +
          (b.homepage ? 3 : 0) +
          Math.min(b.stargazers_count || 0, 20);
        return scoreB - scoreA;
      });

    const profileReadmeRepo = prioritizedRepos.find(
      (r) => r.name.toLowerCase() === owner.toLowerCase()
    );
    const readmeCandidates = Array.from(
      new Set([
        ...(profileReadmeRepo ? [profileReadmeRepo] : []),
        ...prioritizedRepos.filter((r) => r.name.toLowerCase() !== owner.toLowerCase()).slice(0, 5),
      ])
    );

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
              signal: AbortSignal.timeout(3500),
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

    const fallbackProjects = prioritizedRepos.slice(0, 36).map((r) => {
      const readmeExcerpt = readmeMap.get(r.name);
      const stack = Array.from(
        new Set([r.language || '', ...(r.topics || [])].filter(Boolean))
      );
      return {
        name: r.name,
        impact:
          r.description?.trim() ||
          (readmeExcerpt ? readmeExcerpt.slice(0, 180) : '') ||
          `Public GitHub repository${stack.length ? ` (${stack.join(', ')})` : ''}${
            r.homepage ? ` deployed at ${r.homepage}` : ''
          }`,
        techStack: stack,
      };
    });

    const lines: string[] = [
      `GitHub Profile: ${originalUrl}`,
      user.name ? `Name: ${user.name}` : `Username: ${user.login || owner}`,
      user.bio ? `Bio: ${user.bio}` : '',
      user.company ? `Company: ${user.company}` : '',
      user.location ? `Location: ${user.location}` : '',
      user.blog ? `Website: ${user.blog}` : '',
      `Public Repositories (${prioritizedRepos.length} of ${user.public_repos ?? prioritizedRepos.length} indexed):`,
      ...prioritizedRepos.slice(0, 60).map((r) => {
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
  app.disable('x-powered-by');
  // Cloud Run / load balancers append the client IP to X-Forwarded-For; trust
  // exactly that many hops so req.ip cannot be spoofed by the client.
  app.set('trust proxy', Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10) || 0);

  // Body limits sized per route instead of one global 15 MB allowance.
  const largeUploadJson = express.json({ limit: '15mb' }); // base64 PDFs / audio
  const contextJson = express.json({ limit: '4mb' }); // resume + request context
  // 250 entries at the sanitiser's per-field maximums plus compacted embeddings
  // is ~6.5 MB, so the one-off dataset sync gets headroom above that.
  const datasetSyncJson = express.json({ limit: '8mb' });
  app.use('/api/dataset/context', datasetSyncJson);
  app.use(['/api/resume/parse', '/api/job/parse', '/api/interview/transcribe'], largeUploadJson);
  app.use(
    [
      '/api/interview/answer-stream',
      '/api/interview/answer',
      '/api/interview/chat',
      '/api/interview/audit',
      '/api/dataset/embed',
      '/api/resume/import-links',
      '/api/consulting/prep',
    ],
    contextJson
  );
  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', (_req, res) => {
    const fallbackProviders = getConfiguredFallbackProviders();
    res.json({
      ok: true,
      hasKey: hasGeminiKey(),
      hasGroqKey: Boolean(process.env.GROQ_API_KEY?.trim()),
      hasOpenAiKey: Boolean(
        process.env.OPENAI_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim()
      ),
      fallbackProviders: fallbackProviders.map((p) => p.label),
      geminiCoolingDown: geminiCooldown.isCoolingDown(),
      authEnabled: getAuthPolicy().mode === 'enforce',
    });
  });

  // Protect all AI & user-data routes with verified Firebase ID tokens when configured
  app.use('/api/resume', requireFirebaseAuth);
  app.use('/api/consulting', requireFirebaseAuth);
  app.use('/api/job', requireFirebaseAuth);
  app.use('/api/dataset', requireFirebaseAuth);
  app.use('/api/interview', requireFirebaseAuth);

  // Per-user (or per-IP when auth is disabled in dev) budgets on every paid AI
  // route. RATE_LIMIT_SCALE multiplies all budgets (e.g. 2 doubles them).
  const rateLimitStore = new MemoryTokenBucketStore();
  const rateScale = Number.parseFloat(process.env.RATE_LIMIT_SCALE || '1');
  const perMinute = (max: number): RateLimitRule => scaledRule({ max, windowMs: 60_000 }, rateScale);
  const sweepTimer = setInterval(() => rateLimitStore.sweep(2 * 60 * 60_000), 5 * 60_000);
  sweepTimer.unref();

  const routeBudgets: Array<[string[], string, RateLimitRule]> = [
    [['/api/interview/detect-question'], 'detect', perMinute(90)],
    [['/api/interview/answer-stream', '/api/interview/answer'], 'answer', perMinute(30)],
    [['/api/interview/transcribe'], 'transcribe', perMinute(30)],
    [['/api/interview/audit'], 'audit', perMinute(30)],
    [['/api/interview/chat'], 'chat', perMinute(20)],
    [['/api/dataset/embed'], 'embed', perMinute(20)],
    [['/api/dataset/context'], 'dataset-sync', perMinute(30)],
    [['/api/resume'], 'resume', perMinute(10)],
    [['/api/job'], 'job', perMinute(10)],
    [['/api/consulting'], 'consulting', perMinute(10)],
  ];
  // Hourly ceiling across all AI routes caps total spend per user.
  app.use(
    ['/api/interview', '/api/dataset', '/api/resume', '/api/job', '/api/consulting'],
    rateLimit(rateLimitStore, 'ai-hourly', scaledRule({ max: 600, windowMs: 60 * 60_000 }, rateScale))
  );
  for (const [paths, name, rule] of routeBudgets) {
    app.use(paths, rateLimit(rateLimitStore, name, rule));
  }

  // Personal dataset context sync: uploaded once per change, then referenced by
  // fingerprint from answer/chat requests instead of re-sent with every question.
  app.put('/api/dataset/context', (req, res) => {
    const { fingerprint, entries } = (req.body || {}) as {
      fingerprint?: unknown;
      entries?: unknown;
    };
    if (!isDatasetFingerprint(fingerprint) || !Array.isArray(entries)) {
      res.status(400).json({ error: 'A dataset fingerprint and entries array are required.' });
      return;
    }
    if (entries.length > MAX_DATASET_ENTRIES) {
      res.status(413).json({ error: `At most ${MAX_DATASET_ENTRIES} dataset entries can be synced.` });
      return;
    }
    const principal = principalKey(req);
    if (fingerprint === EMPTY_DATASET_FINGERPRINT || entries.length === 0) {
      datasetCache.delete(principal);
      res.json({ fingerprint: EMPTY_DATASET_FINGERPRINT, count: 0 });
      return;
    }
    const sanitised = sanitiseDatasetPayload(entries);
    datasetCache.put(principal, fingerprint, sanitised);
    res.json({ fingerprint, count: sanitised.length });
  });

  // 0. Personal Dataset Batch Vectorization via gemini-embedding-2
  app.post('/api/dataset/embed', async (req, res) => {
    try {
      const { entries } = req.body as {
        entries?: Array<{ id?: string; text?: string } | Record<string, unknown>>;
      };
      if (!Array.isArray(entries) || entries.length === 0) {
        res.status(400).json({ error: 'At least one dataset entry is required for indexing.' });
        return;
      }
      if (!hasGeminiKey()) {
        res.status(503).json({ error: 'GEMINI_API_KEY is required for Gemini Embedding-2 indexing.' });
        return;
      }

      const capped = entries.slice(0, 40);
      const ids: string[] = [];
      const texts: string[] = [];
      for (const item of capped) {
        const id = safeTrimmedString((item as { id?: unknown }).id) || `ds-${ids.length}`;
        const directText = safeTrimmedString((item as { text?: unknown }).text);
        const searchText =
          directText || buildEntrySearchableText(sanitizeDatasetEntry(item as Record<string, unknown>));
        ids.push(id);
        texts.push(searchText || id);
      }

      const { vectors, modelUsed } = await embedTextsWithGemini(texts, 8000);
      res.json({
        vectors: ids.map((id, idx) => ({
          id,
          embedding: vectors[idx] || [],
          modelUsed,
        })),
        modelUsed,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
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
          geminiFn: () => {
            const ai = getAiClient();
            return withModelFailover(
              'gemini-3.1-flash-lite',
              'gemini-4-hydrogen',
              (modelToUse, signal) =>
                ai.models.generateContent({
                  model: modelToUse,
                  contents,
                  config: {
                    abortSignal: signal,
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
            'gemini-4-hydrogen',
            'gemini-3.1-flash-lite',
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
          geminiFn: () => {
            const ai = getAiClient();
            return withModelFailover(
              'gemini-3.1-flash-lite',
              'gemini-4-hydrogen',
              (modelToUse, signal) =>
                ai.models.generateContent({
                  model: modelToUse,
                  contents: extractionPrompt,
                  config: {
                    abortSignal: signal,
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
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            'gemini-3.1-flash-lite',
            'gemini-4-hydrogen',
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: prepPrompt,
                config: {
                  abortSignal: signal,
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
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            'gemini-3.1-flash-lite',
            'gemini-4-hydrogen',
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents,
                config: {
                  abortSignal: signal,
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
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 2. Automatic Question Detection from Rolling Audio Transcript (gemini-3.1-flash-lite + Groq/OpenAI fallback)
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

      const detectPrompt = `Analyze this live interviewer speech transcript window and determine if the interviewer has just asked or prompted a new substantive interview question (technical coding, behavioral, or system design) that is NOT in the already-answered list. Return JSON with keys: hasNewQuestion (boolean), question (string), category (string).\n\nAlready answered:\n${JSON.stringify(
        recentlyAnswered || []
      )}\n\nLatest transcript window:\n"${transcriptWindow.slice(-1600)}"`;

      const fallbackCount = getConfiguredFallbackProviders().length;
      const { text: rawDetectText } = await runTextWithGeminiOrFallback({
        geminiFn: () => {
          const ai = getAiClient();
          return withModelFailover(
            'gemini-3.1-flash-lite',
            'gemini-4-hydrogen',
            (modelToUse, signal) =>
              ai.models.generateContent({
                model: modelToUse,
                contents: detectPrompt,
                config: {
                  abortSignal: signal,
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
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

function safeParseJsonServer<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const trimmed = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      const slice = candidate.slice(start, end + 1);
      try {
        return JSON.parse(slice) as T;
      } catch {
        try {
          return JSON.parse(slice.replace(/[\r\n]+/g, ' ')) as T;
        } catch {
          return fallback;
        }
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

      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

      const reqAbort = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) reqAbort.abort();
      });

      const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
      const { text: rawAnswerText, modelUsed } = await runTextWithGeminiOrFallback({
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
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 3b. Real-Time Streaming Teleprompter Answer (SSE) — Gemini primary with Groq -> OpenAI instant fallback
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

      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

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
                  ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                    : modelToUse === 'gemini-3.1-flash-lite'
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
          const activeParser = streamSession.result.parser;
          fullSpoken = streamSession.result.initialSpoken;
          sendEvent('chunk', { text: fullSpoken });

          rawMeta = streamSession.result.preParsedMeta;
          if (!streamSession.result.alreadyFinished) {
            for await (const chunk of {
              [Symbol.asyncIterator]: () => streamSession.result.iter,
            }) {
              if (clientClosed) break;
              const textPart = chunk.text || '';
              if (textPart) {
                const safeSpoken = activeParser.push(textPart);
                if (safeSpoken) {
                  fullSpoken += safeSpoken;
                  sendEvent('chunk', { text: safeSpoken });
                }
              }
            }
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
        lastGeminiErr = new Error('GEMINI_API_KEY is not configured in the environment.');
      } else {
        lastGeminiErr = new Error('Gemini cooldown active; routing directly to fallback provider.');
      }

      if (!geminiSucceeded && !clientClosed) {
        if (!hasExternalFallback) {
          throw lastGeminiErr ?? new Error('GEMINI_API_KEY is not configured in the environment.');
        }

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
      const { message } = formatGeminiError(err);
      sendEvent('error', { error: message });
      if (!res.writableEnded) res.end();
    } finally {
      clearInterval(pingTimer);
    }
  });

  // 3c. Calibrated Async Rubric Audit via gemini-decision-1 (v1beta, zero output tokens)
  app.post('/api/interview/audit', async (req, res) => {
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
        model: 'gemini-decision-1',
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
        modelUsed: 'gemini-decision-1',
      });

      res.json({
        audit,
        totalOutputTokens: result.usage?.total_output_tokens ?? 0,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 4. Audio Transcription Endpoint using gemini-3.5-transcribe with Groq/OpenAI Whisper fallback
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

      const fallbackProviders = getConfiguredFallbackProviders();
      const hasExternalFallback = fallbackProviders.length > 0;
      let lastGeminiErr: unknown = null;

      if (geminiCooldown.shouldAttemptPrimary(hasExternalFallback) && hasGeminiKey()) {
        try {
          const ai = getAiClient('v1beta');
          const { result: response, modelUsed } = await withModelFailover(
            'gemini-3.5-transcribe',
            'gemini-3.1-flash-lite',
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
        lastGeminiErr = new Error('GEMINI_API_KEY is not configured in the environment.');
      } else {
        lastGeminiErr = new Error('Gemini cooldown active; routing audio to fallback provider.');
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
      const primaryModel = deepThinking ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';
      const fallbackModel = deepThinking ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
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
                  ...(deepThinking && modelToUse === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
                    : modelToUse === 'gemini-3.1-flash-lite'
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
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  const server = http.createServer(app);
  server.headersTimeout = 65_000;
  server.requestTimeout = 120_000;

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
    if (getAuthPolicy().mode === 'unavailable') {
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

    const shutdown = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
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
      sendJson(clientWs, {
        type: 'ready',
        model: isTranscribeOnly ? 'gemini-3.5-transcribe-live' : 'gemini-3.8-live',
      });
    } catch (err) {
      const { message } = formatGeminiError(err);
      sendJson(clientWs, { type: 'error', message });
      shutdown(1011, 'Upstream connect failed');
    }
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
    const policy = getAuthPolicy();
    const log = policy.mode === 'enforce' ? console.log : console.error;
    log(`[auth] mode=${policy.mode}: ${policy.reason}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
