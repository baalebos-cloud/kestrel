import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Redis from 'ioredis';
import { MemoryTokenBucketStore } from './rateLimiter.ts';
import { REDIS_CLIENT_OPTIONS, RedisTokenBucketStore, createRedisRateLimitStore } from './redisRateLimiter.ts';

describe('Redis client options', () => {
  it('resolves IPv4 and IPv6 so IPv6-only private networks (Railway) connect', () => {
    assert.equal(REDIS_CLIENT_OPTIONS.family, 0);
    assert.equal(REDIS_CLIENT_OPTIONS.enableOfflineQueue, false);
  });
});

describe('RedisTokenBucketStore fallback', () => {
  it('decides locally when Redis rejects, so limits still apply', async () => {
    const broken = {
      defineCommand() {},
      tokenBucket: async () => Promise.reject(new Error('ECONNREFUSED')),
    } as unknown as Redis;
    const fallback = new MemoryTokenBucketStore();
    const store = new RedisTokenBucketStore(broken, { commandTimeoutMs: 50, fallback });
    const rule = { max: 2, windowMs: 60_000 };
    assert.equal((await store.consume('k', rule)).allowed, true);
    assert.equal((await store.consume('k', rule)).allowed, true);
    assert.equal((await store.consume('k', rule)).allowed, false);
    assert.equal(fallback.size, 1);
  });

  it('decides locally when Redis is slower than the command budget', async () => {
    const slow = {
      defineCommand() {},
      tokenBucket: () => new Promise((resolve) => setTimeout(() => resolve([1, 9, 0]), 500)),
    } as unknown as Redis;
    const store = new RedisTokenBucketStore(slow, { commandTimeoutMs: 30 });
    const started = Date.now();
    const decision = await store.consume('k', { max: 5, windowMs: 60_000 });
    assert.equal(decision.allowed, true);
    assert.equal(decision.remaining, 4); // came from the local bucket, not the late reply
    assert.ok(Date.now() - started < 300);
  });
});

/**
 * Integration tests against a real Redis. CI provides one as a service
 * container; locally: `REDIS_TEST_URL=redis://127.0.0.1:6379 bun run test`.
 */
const REDIS_TEST_URL = process.env.REDIS_TEST_URL;

describe('RedisTokenBucketStore against Redis', { skip: REDIS_TEST_URL ? false : 'REDIS_TEST_URL not set' }, () => {
  let clients: Redis[] = [];
  const prefix = `kestrel:test:${process.pid}:${Date.now()}:`;
  const newStore = () => {
    const client = new Redis(REDIS_TEST_URL!, { maxRetriesPerRequest: 1 });
    clients.push(client);
    return new RedisTokenBucketStore(client, { commandTimeoutMs: 1000, keyPrefix: prefix });
  };

  before(async () => {
    clients = [];
  });

  after(async () => {
    const admin = new Redis(REDIS_TEST_URL!);
    const keys = await admin.keys(`${prefix}*`);
    if (keys.length) await admin.del(...keys);
    await admin.quit();
    await Promise.all(clients.map((c) => c.quit()));
  });

  it('allows a burst up to max, then blocks with a retry hint', async () => {
    const store = newStore();
    const rule = { max: 3, windowMs: 60_000 };
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await store.consume('burst', rule));
    assert.deepEqual(results.map((r) => r.allowed), [true, true, true, false]);
    assert.deepEqual(results.map((r) => r.remaining), [2, 1, 0, 0]);
    assert.ok(results[3].retryAfterMs > 19_000 && results[3].retryAfterMs <= 20_000);
  });

  it('shares one budget across instances (separate connections)', async () => {
    const a = newStore();
    const b = newStore();
    const rule = { max: 10, windowMs: 60_000 };
    const decisions = await Promise.all(
      Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).consume('shared', rule))
    );
    assert.equal(decisions.filter((d) => d.allowed).length, 10);
  });

  it('refills over time', async () => {
    const store = newStore();
    const rule = { max: 2, windowMs: 400 }; // one token every 200 ms
    await store.consume('refill', rule);
    await store.consume('refill', rule);
    assert.equal((await store.consume('refill', rule)).allowed, false);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal((await store.consume('refill', rule)).allowed, true);
  });

  it('connects through the production client factory by hostname', async () => {
    const url = REDIS_TEST_URL!.replace('127.0.0.1', 'localhost');
    const store = createRedisRateLimitStore(url, 1000);
    try {
      // The client connects in the background; early calls may be decided
      // locally. Pass once any call is answered by Redis itself.
      let answeredByRedis = false;
      for (let i = 0; i < 30 && !answeredByRedis; i++) {
        const before = store.fallback.size;
        await store.consume(`factory:${i}`, { max: 5, windowMs: 60_000 });
        answeredByRedis = store.fallback.size === before;
        if (!answeredByRedis) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(answeredByRedis, 'never reached Redis by hostname; every call fell back to local limits');
    } finally {
      await store.close();
    }
  });

  it('expires idle buckets once they would be full', async () => {
    const store = newStore();
    await store.consume('ttl', { max: 5, windowMs: 60_000 });
    const admin = clients[clients.length - 1];
    const ttl = await admin.pttl(`${prefix}ttl`);
    // One token spent refills in 12 s, plus the 1 s margin.
    assert.ok(ttl > 12_000 && ttl <= 13_000, `ttl=${ttl}`);
  });
});
