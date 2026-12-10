/**
 * Per-principal token-bucket rate limiting.
 *
 * The in-memory store is correct for a single instance. With more than one
 * instance, set REDIS_URL so `RedisTokenBucketStore` (redisRateLimiter.ts)
 * enforces one shared budget across all of them.
 */
import type { RequestHandler, Request } from 'express';
import { rateLimitRejections } from './metrics.ts';

export interface RateLimitRule {
  /** Bucket capacity: the burst allowance and the steady-state budget per window. */
  max: number;
  /** Window over which `max` tokens refill. */
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  limit: number;
}

export interface RateLimitStore {
  consume(key: string, rule: RateLimitRule, now?: number): RateLimitDecision | Promise<RateLimitDecision>;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class MemoryTokenBucketStore implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxKeys: number;

  constructor(maxKeys = 100_000) {
    this.maxKeys = maxKeys;
  }

  consume(key: string, rule: RateLimitRule, now = Date.now()): RateLimitDecision {
    const ratePerMs = rule.max / rule.windowMs;
    const existing = this.buckets.get(key);
    const tokens = existing
      ? Math.min(rule.max, existing.tokens + (now - existing.updatedAt) * ratePerMs)
      : rule.max;

    if (tokens >= 1) {
      this.set(key, { tokens: tokens - 1, updatedAt: now });
      return { allowed: true, remaining: Math.floor(tokens - 1), retryAfterMs: 0, limit: rule.max };
    }
    this.set(key, { tokens, updatedAt: now });
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.ceil((1 - tokens) / ratePerMs),
      limit: rule.max,
    };
  }

  /** Drops buckets that have fully refilled (they carry no state). */
  sweep(maxIdleMs: number, now = Date.now()): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > maxIdleMs) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }

  private set(key: string, bucket: Bucket): void {
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      // Evict the oldest-inserted key to bound memory under key-flooding.
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
  }
}

/** Authenticated users are limited per UID; anonymous callers per client IP. */
export function principalKey(req: Request): string {
  const uid = (req as Request & { authUid?: string }).authUid;
  return uid ? `uid:${uid}` : `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
}

export function rateLimit(
  store: RateLimitStore,
  name: string,
  rule: RateLimitRule,
  keyFn: (req: Request) => string = principalKey
): RequestHandler {
  return async (req, res, next) => {
    let decision: RateLimitDecision;
    try {
      decision = await store.consume(`${name}:${keyFn(req)}`, rule);
    } catch (err) {
      next(err);
      return;
    }
    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    if (decision.allowed) {
      next();
      return;
    }
    rateLimitRejections.inc({ budget: name });
    const retryAfterSec = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: `Too many requests. Please wait ${retryAfterSec}s and try again.`,
      retryAfterSec,
    });
  };
}

/** Reads a positive scale factor from env so ops can tune all budgets at once. */
export function scaledRule(rule: RateLimitRule, scale: number): RateLimitRule {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return { ...rule, max: Math.max(1, Math.round(rule.max * safeScale)) };
}
