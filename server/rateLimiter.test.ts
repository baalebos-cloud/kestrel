import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { MemoryTokenBucketStore, principalKey, rateLimit, scaledRule } from './rateLimiter.ts';

describe('MemoryTokenBucketStore', () => {
  const rule = { max: 3, windowMs: 60_000 };

  it('allows a burst up to max, then blocks with a retry hint', () => {
    const store = new MemoryTokenBucketStore();
    const t0 = 1_000_000;
    assert.equal(store.consume('k', rule, t0).allowed, true);
    assert.equal(store.consume('k', rule, t0).allowed, true);
    assert.equal(store.consume('k', rule, t0).allowed, true);
    const blocked = store.consume('k', rule, t0);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterMs, 20_000); // 1 token refills every 60s/3
  });

  it('refills continuously over time', () => {
    const store = new MemoryTokenBucketStore();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) store.consume('k', rule, t0);
    assert.equal(store.consume('k', rule, t0 + 19_999).allowed, false);
    assert.equal(store.consume('k', rule, t0 + 40_000).allowed, true);
  });

  it('isolates keys', () => {
    const store = new MemoryTokenBucketStore();
    for (let i = 0; i < 3; i++) store.consume('a', rule, 0);
    assert.equal(store.consume('a', rule, 0).allowed, false);
    assert.equal(store.consume('b', rule, 0).allowed, true);
  });

  it('bounds memory under key flooding and sweeps idle keys', () => {
    const store = new MemoryTokenBucketStore(10);
    for (let i = 0; i < 50; i++) store.consume(`k${i}`, rule, 0);
    assert.equal(store.size, 10);
    store.sweep(1000, 5000);
    assert.equal(store.size, 0);
  });
});

describe('rateLimit middleware', () => {
  function mockRes() {
    const headers: Record<string, string> = {};
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      setHeader(k: string, v: string) {
        headers[k] = v;
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
    };
    return { res, headers };
  }

  it('returns 429 with Retry-After once the budget is spent, keyed by uid', async () => {
    const mw = rateLimit(new MemoryTokenBucketStore(), 'test', { max: 1, windowMs: 60_000 });
    const req = { authUid: 'user-1', ip: '1.2.3.4', socket: {} } as unknown as Request;

    let nextCalls = 0;
    const first = mockRes();
    await mw(req, first.res as unknown as Response, () => nextCalls++);
    assert.equal(nextCalls, 1);

    const second = mockRes();
    await mw(req, second.res as unknown as Response, () => nextCalls++);
    assert.equal(nextCalls, 1);
    assert.equal(second.res.statusCode, 429);
    assert.equal(second.headers['Retry-After'], '60');
  });

  it('passes store errors to next() instead of hanging the request', async () => {
    const failing = { consume: async () => Promise.reject(new Error('boom')) };
    const mw = rateLimit(failing, 'test', { max: 1, windowMs: 60_000 });
    const req = { ip: '1.2.3.4', socket: {} } as unknown as Request;
    let forwarded: unknown;
    await mw(req, mockRes().res as unknown as Response, (err?: unknown) => {
      forwarded = err;
    });
    assert.ok(forwarded instanceof Error);
  });

  it('keys anonymous callers by IP', () => {
    assert.equal(principalKey({ ip: '9.9.9.9', socket: {} } as unknown as Request), 'ip:9.9.9.9');
    assert.equal(
      principalKey({ authUid: 'abc', ip: '9.9.9.9', socket: {} } as unknown as Request),
      'uid:abc'
    );
  });
});

describe('scaledRule', () => {
  it('scales budgets and ignores invalid scales', () => {
    assert.equal(scaledRule({ max: 10, windowMs: 1 }, 2).max, 20);
    assert.equal(scaledRule({ max: 10, windowMs: 1 }, Number.NaN).max, 10);
    assert.equal(scaledRule({ max: 10, windowMs: 1 }, -1).max, 10);
    assert.equal(scaledRule({ max: 1, windowMs: 1 }, 0.01).max, 1);
  });
});
