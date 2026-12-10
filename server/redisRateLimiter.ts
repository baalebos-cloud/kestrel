/**
 * Shared token-bucket rate limiting on Redis / Memorystore.
 *
 * One Lua script per request makes read-refill-consume atomic, and it uses the
 * Redis server clock so instances with clock drift still share one exact
 * budget. Buckets expire once they would have fully refilled, so idle users
 * cost nothing.
 *
 * Availability over strictness: if Redis is slow or unreachable the request is
 * decided by a local in-memory bucket instead (per-instance limits, as before
 * Redis), and the failure is logged and counted. A Redis outage therefore never
 * takes the API down, and limits never disappear entirely.
 */
import Redis, { type RedisOptions } from 'ioredis';
import { logger } from './logger.ts';
import { rateLimitBackendErrors } from './metrics.ts';
import {
  MemoryTokenBucketStore,
  type RateLimitDecision,
  type RateLimitRule,
  type RateLimitStore,
} from './rateLimiter.ts';

/**
 * KEYS[1] bucket key. ARGV: max, windowMs.
 * Returns { allowed (0/1), remaining (floor), retryAfterMs }.
 */
export const TOKEN_BUCKET_LUA = `
local max = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local rate = max / window
local state = redis.call('HMGET', KEYS[1], 't', 'u')
local tokens = tonumber(state[1])
local updated = tonumber(state[2])
if tokens == nil or updated == nil then
  tokens = max
else
  tokens = math.min(max, tokens + math.max(0, now - updated) * rate)
end
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil((1 - tokens) / rate)
end
redis.call('HSET', KEYS[1], 't', tostring(tokens), 'u', now)
redis.call('PEXPIRE', KEYS[1], math.ceil((max - tokens) / rate) + 1000)
return { allowed, math.floor(tokens), retry }
`;

type BucketClient = Redis & {
  tokenBucket(key: string, max: number, windowMs: number): Promise<[number, number, number]>;
};

export interface RedisStoreOptions {
  keyPrefix?: string;
  /** Per-command budget; beyond it the request is decided locally. */
  commandTimeoutMs: number;
  /** Local store used while Redis is unavailable. */
  fallback?: MemoryTokenBucketStore;
}

export class RedisTokenBucketStore implements RateLimitStore {
  readonly fallback: MemoryTokenBucketStore;
  private readonly client: BucketClient;
  private readonly prefix: string;
  private readonly timeoutMs: number;
  private lastErrorLogAt = 0;

  constructor(client: Redis, options: RedisStoreOptions) {
    client.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
    this.client = client as BucketClient;
    this.prefix = options.keyPrefix ?? 'kestrel:rl:';
    this.fallback = options.fallback ?? new MemoryTokenBucketStore();
    this.timeoutMs = options.commandTimeoutMs;
  }

  async consume(key: string, rule: RateLimitRule): Promise<RateLimitDecision> {
    try {
      const [allowed, remaining, retryAfterMs] = await withTimeout(
        this.client.tokenBucket(this.prefix + key, rule.max, rule.windowMs),
        this.timeoutMs
      );
      return { allowed: allowed === 1, remaining, retryAfterMs, limit: rule.max };
    } catch (err) {
      this.reportFailure(err);
      return this.fallback.consume(key, rule);
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  private reportFailure(err: unknown): void {
    rateLimitBackendErrors.inc();
    const now = Date.now();
    // One log line per 30 s is enough to page on; the counter carries the rate.
    if (now - this.lastErrorLogAt < 30_000) return;
    this.lastErrorLogAt = now;
    logger.warn(
      { event: 'rate_limit_redis_unavailable', detail: err instanceof Error ? err.message : String(err) },
      'Redis rate limiter unavailable; using per-instance limits'
    );
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis command exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * `family: 0` resolves both A and AAAA records. Private networks such as
 * Railway's (`*.railway.internal`) can be IPv6-only, where an IPv4-only lookup
 * fails and every request would silently fall back to per-instance limits.
 * Pinned explicitly so a client-library default change cannot regress it.
 */
export const REDIS_CLIENT_OPTIONS: RedisOptions = Object.freeze({
  family: 0,
  lazyConnect: false,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  connectTimeout: 2000,
  retryStrategy: (attempt: number) => Math.min(attempt * 200, 5000),
});

/**
 * Connects lazily and never blocks startup: while connecting or reconnecting,
 * commands fail fast (no offline queue) and fall back to local limits.
 */
export function createRedisRateLimitStore(url: string, commandTimeoutMs: number): RedisTokenBucketStore {
  const client = new Redis(url, REDIS_CLIENT_OPTIONS);
  let connectedOnce = false;
  client.on('ready', () => {
    logger.info({ event: connectedOnce ? 'redis_reconnected' : 'redis_connected' }, 'Redis rate limiter connected');
    connectedOnce = true;
  });
  // Errors surface through commands (and reportFailure); this keeps ioredis
  // from printing unhandled-error noise on every reconnect attempt.
  client.on('error', () => {});
  return new RedisTokenBucketStore(client, { commandTimeoutMs });
}
