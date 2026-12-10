import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '@google/genai';
import { classifyProviderError, toClientError } from './errors.ts';
import {
  ProviderCooldownError,
  ProviderEmptyResponseError,
  ProviderHttpError,
  ProviderNotConfiguredError,
  ProvidersExhaustedError,
} from '../src/utils/providerErrors.ts';

const code = (err: unknown) => classifyProviderError(err).code;

describe('classifyProviderError', () => {
  it('maps missing keys to 503 NO_PROVIDER_CONFIGURED', () => {
    const r = classifyProviderError(new ProviderNotConfiguredError('GEMINI_API_KEY is not configured'));
    assert.deepEqual([r.status, r.code], [503, 'NO_PROVIDER_CONFIGURED']);
    assert.equal(
      code(new ProvidersExhaustedError([new ProviderNotConfiguredError('a')], 'x')),
      'NO_PROVIDER_CONFIGURED'
    );
  });

  it('uses the Gemini SDK ApiError status, not message text', () => {
    assert.equal(classifyProviderError(new ApiError({ message: 'quota', status: 429 })).status, 429);
    assert.equal(code(new ApiError({ message: 'overloaded', status: 503 })), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new ApiError({ message: 'bad key', status: 403 })), 'PROVIDER_AUTH');
    const rejected = classifyProviderError(new ApiError({ message: 'invalid argument', status: 400 }));
    assert.deepEqual([rejected.status, rejected.code], [502, 'UPSTREAM_REJECTED']);
  });

  it('treats a rejected server key as an operator problem (503), not a client 403', () => {
    const r = classifyProviderError(new ProviderHttpError('groq', 401, 'Groq HTTP 401: invalid key'));
    assert.deepEqual([r.status, r.code], [503, 'PROVIDER_AUTH']);
  });

  it('summarises an exhausted fallback chain by its worst actionable status', () => {
    const chain = (...statuses: number[]) =>
      new ProvidersExhaustedError(
        statuses.map((s) => new ProviderHttpError('p', s, `HTTP ${s}`)),
        'all failed'
      );
    assert.equal(code(chain(401, 429)), 'RATE_LIMITED');
    assert.equal(code(chain(401, 403)), 'PROVIDER_AUTH');
    assert.equal(code(chain(400, 502)), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new ProvidersExhaustedError([new TypeError('fetch failed')], 'x')), 'UPSTREAM_UNAVAILABLE');
  });

  it('maps timeouts, cooldown and empty responses to 503', () => {
    assert.equal(code(new DOMException('timed out', 'TimeoutError')), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new DOMException('aborted', 'AbortError')), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new ProviderCooldownError()), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new ProviderEmptyResponseError('empty')), 'UPSTREAM_UNAVAILABLE');
    assert.equal(code(new TypeError('fetch failed')), 'UPSTREAM_UNAVAILABLE');
  });

  it('no longer misreads numbers inside unrelated messages', () => {
    // The old substring matcher turned this into a 403 "API key" error.
    const r = classifyProviderError(new Error('Parsed 403 bullet points from resume'));
    assert.deepEqual([r.status, r.code], [500, 'INTERNAL']);
  });

  it('never returns upstream text to the client', () => {
    const secret = 'req-id 9f2c project 1234567890 quota exceeded for billing account 01ABCD';
    for (const err of [
      new Error(secret),
      new ApiError({ message: secret, status: 400 }),
      new ProviderHttpError('openai', 500, secret),
      new ProvidersExhaustedError([new Error(secret)], secret),
    ]) {
      const original = console.error;
      console.error = () => {};
      try {
        assert.ok(!toClientError(err, 'test').message.includes('1234567890'));
      } finally {
        console.error = original;
      }
    }
  });
});
