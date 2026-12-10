/**
 * Central server configuration.
 *
 * Every environment variable the server reads for tuning lives here, is parsed
 * once at startup, and is validated: a malformed value fails fast with a list of
 * every problem rather than surfacing later as NaN or an unknown-model error
 * mid-interview. Secrets (API keys) are deliberately not part of this object.
 */

export interface GeminiModels {
  /** Low-latency model for detection, extraction and default answers. */
  fast: string;
  /** Higher-quality model used for Deep Thinking and as the fast model's failover. */
  reasoning: string;
  embedding: string;
  /** Zero-output-token rubric decision model. */
  audit: string;
  live: string;
  transcribe: string;
  transcribeLive: string;
}

export interface ServerConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  trustProxyHops: number;
  rateLimitScale: number;
  /**
   * Shared rate-limit store (Redis / Memorystore). When unset, each instance
   * keeps its own in-memory budget.
   */
  redisUrl: string | undefined;
  datasetCacheMaxBytes: number;
  readerProxyEnabled: boolean;
  /** User-Agent sent to upstream APIs and fetched sites. */
  userAgent: string;
  models: GeminiModels;
  timeouts: {
    serverHeadersMs: number;
    /** Per-command budget for the Redis rate limiter before it fails open to memory. */
    redisCommandMs: number;
    /** SIGTERM drain window; keep below the platform's kill deadline (Cloud Run: 10 s). */
    shutdownGraceMs: number;
    serverRequestMs: number;
    /** Direct fetch of a portfolio / job-description page. */
    pageFetchMs: number;
    /** Reader-proxy (r.jina.ai) fallback for JS-rendered pages. */
    readerFetchMs: number;
    /** Primary GitHub REST calls (user, repo). */
    githubApiMs: number;
    /** Secondary GitHub calls (extra repo pages, single README). */
    githubSecondaryMs: number;
    /** README fetches fanned out across a profile's top repos. */
    githubReadmeFanoutMs: number;
  };
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid server configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export const DEFAULT_MODELS: Readonly<GeminiModels> = Object.freeze({
  fast: 'gemini-3.1-flash-lite',
  reasoning: 'gemini-4-hydrogen',
  embedding: 'gemini-embedding-2',
  audit: 'gemini-decision-1',
  live: 'gemini-3.8-live',
  transcribe: 'gemini-3.5-transcribe',
  transcribeLive: 'gemini-3.5-transcribe-live',
});

const MODEL_ENV: Record<keyof GeminiModels, string> = {
  fast: 'GEMINI_MODEL_FAST',
  reasoning: 'GEMINI_MODEL_REASONING',
  embedding: 'GEMINI_MODEL_EMBEDDING',
  audit: 'GEMINI_MODEL_AUDIT',
  live: 'GEMINI_MODEL_LIVE',
  transcribe: 'GEMINI_MODEL_TRANSCRIBE',
  transcribeLive: 'GEMINI_MODEL_TRANSCRIBE_LIVE',
};

const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._\-/]{1,127}$/i;

type Env = Record<string, string | undefined>;

export function loadServerConfig(env: Env = process.env): ServerConfig {
  const problems: string[] = [];

  const raw = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };

  const number = (
    name: string,
    fallback: number,
    { min, max, integer = true }: { min: number; max: number; integer?: boolean }
  ): number => {
    const value = raw(name);
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed)) || parsed < min || parsed > max) {
      problems.push(`${name}=${JSON.stringify(value)} must be ${integer ? 'an integer' : 'a number'} in [${min}, ${max}]`);
      return fallback;
    }
    return parsed;
  };

  const flag = (name: string, fallback: boolean): boolean => {
    const value = raw(name)?.toLowerCase();
    if (value === undefined) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    problems.push(`${name}=${JSON.stringify(value)} must be true or false`);
    return fallback;
  };

  const models = { ...DEFAULT_MODELS };
  for (const key of Object.keys(MODEL_ENV) as Array<keyof GeminiModels>) {
    const value = raw(MODEL_ENV[key]);
    if (value === undefined) continue;
    if (!MODEL_ID_PATTERN.test(value)) {
      problems.push(`${MODEL_ENV[key]}=${JSON.stringify(value)} is not a valid model id`);
      continue;
    }
    models[key] = value;
  }

  const redisUrl = raw('REDIS_URL');
  if (redisUrl !== undefined && !/^rediss?:\/\/[^\s]+$/.test(redisUrl)) {
    problems.push('REDIS_URL must be a redis:// or rediss:// URL');
  }

  const nodeEnv = raw('NODE_ENV') ?? 'development';
  const config: ServerConfig = {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    port: number('PORT', 3000, { min: 1, max: 65535 }),
    trustProxyHops: number('TRUST_PROXY_HOPS', 1, { min: 0, max: 10 }),
    rateLimitScale: number('RATE_LIMIT_SCALE', 1, { min: 0.01, max: 100, integer: false }),
    redisUrl,
    datasetCacheMaxBytes: number('DATASET_CACHE_MAX_MB', 256, { min: 1, max: 16384 }) * 1024 * 1024,
    readerProxyEnabled: flag('READER_PROXY_ENABLED', true),
    userAgent: 'kestrel-interview-copilot',
    models,
    timeouts: {
      serverHeadersMs: 65_000,
      redisCommandMs: number('REDIS_COMMAND_TIMEOUT_MS', 250, { min: 20, max: 5000 }),
      shutdownGraceMs: number('SHUTDOWN_GRACE_MS', 8000, { min: 0, max: 600_000 }),
      serverRequestMs: 120_000,
      pageFetchMs: number('PAGE_FETCH_TIMEOUT_MS', 7000, { min: 500, max: 60_000 }),
      readerFetchMs: number('READER_FETCH_TIMEOUT_MS', 8000, { min: 500, max: 60_000 }),
      githubApiMs: number('GITHUB_API_TIMEOUT_MS', 8000, { min: 500, max: 60_000 }),
      githubSecondaryMs: 6000,
      githubReadmeFanoutMs: 3500,
    },
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze(config);
}

/** Process-wide configuration, validated on first import. */
export const config: ServerConfig = loadServerConfig();
export const MODELS: Readonly<GeminiModels> = config.models;
