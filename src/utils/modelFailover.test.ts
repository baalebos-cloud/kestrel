import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ProviderCooldownTracker,
  isTransientModelError,
  raceWithTimeout,
  withModelFailover,
} from './modelFailover.ts';

describe('modelFailover', () => {
  it('detects transient timeout and capacity errors', () => {
    assert.equal(isTransientModelError(new Error('503 UNAVAILABLE')), true);
    assert.equal(isTransientModelError(new Error('Request timed out (ETIMEDOUT)')), true);
    assert.equal(isTransientModelError(new Error('400 INVALID_ARGUMENT')), false);
  });

  it('fails over immediately to fallback model when primary hangs past attemptTimeoutMs', async () => {
    const called: string[] = [];
    const { result, modelUsed } = await withModelFailover(
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
      async (model) => {
        called.push(model);
        if (model === 'gemini-3.1-flash-lite') {
          await new Promise((r) => setTimeout(r, 400));
          return 'slow-primary';
        }
        return 'fast-fallback';
      },
      { attemptTimeoutMs: 40, retryDelayMs: 5 }
    );

    assert.equal(modelUsed, 'gemini-4-hydrogen');
    assert.equal(result, 'fast-fallback');
    assert.deepEqual(called, ['gemini-3.1-flash-lite', 'gemini-4-hydrogen']);
  });

  it('does not swallow non-transient errors', async () => {
    await assert.rejects(
      () =>
        withModelFailover(
          'gemini-3.1-flash-lite',
          'gemini-4-hydrogen',
          async () => {
            throw new Error('403 PERMISSION_DENIED');
          },
          { attemptTimeoutMs: 500 }
        ),
      /PERMISSION_DENIED/
    );
  });

  it('rejects stalled promises in raceWithTimeout', async () => {
    await assert.rejects(
      () => raceWithTimeout(new Promise(() => {}), 25, 'Stream open'),
      /ETIMEDOUT/
    );
  });

  it('recovers if fallback also fails transiently and primary succeeds on final attempt', async () => {
    let primaryAttempts = 0;
    const { result, modelUsed } = await withModelFailover(
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
      async (model) => {
        if (model === 'gemini-3.1-flash-lite') {
          primaryAttempts += 1;
          if (primaryAttempts === 1) throw new Error('503 UNAVAILABLE');
          return 'recovered-primary';
        }
        throw new Error('503 high demand');
      },
      { attemptTimeoutMs: 200, fallbackTimeoutMs: 200, retryDelayMs: 5 }
    );

    assert.equal(modelUsed, 'gemini-3.1-flash-lite');
    assert.equal(result, 'recovered-primary');
    assert.equal(primaryAttempts, 2);
  });

  it('skips 3rd attempt when skipThirdAttempt is enabled for fast external fallback', async () => {
    const attempts: string[] = [];
    await assert.rejects(
      () =>
        withModelFailover(
          'gemini-3.1-flash-lite',
          'gemini-4-hydrogen',
          async (model) => {
            attempts.push(model);
            throw new Error('503 UNAVAILABLE');
          },
          { attemptTimeoutMs: 200, fallbackTimeoutMs: 200, retryDelayMs: 5, skipThirdAttempt: true }
        ),
      /503 UNAVAILABLE/
    );

    assert.deepEqual(attempts, ['gemini-3.1-flash-lite', 'gemini-4-hydrogen']);
  });

  it('activates cooldown on transient failure only when fallback providers exist and resets on success', () => {
    const tracker = new ProviderCooldownTracker();
    const t0 = 1_000_000;

    // Without fallback providers, always attempt primary even after failure
    tracker.recordPrimaryFailure(new Error('503 UNAVAILABLE'), false, t0);
    assert.equal(tracker.shouldAttemptPrimary(false, t0 + 1000), true);

    // With fallback providers, failure starts 60s cooldown
    tracker.recordPrimaryFailure(new Error('503 UNAVAILABLE'), true, t0);
    assert.equal(tracker.shouldAttemptPrimary(true, t0 + 1000), false);
    assert.equal(tracker.shouldAttemptPrimary(true, t0 + 61_000), true);

    // Success clears cooldown immediately
    tracker.recordPrimaryFailure(new Error('429 RESOURCE_EXHAUSTED'), true, t0);
    assert.equal(tracker.shouldAttemptPrimary(true, t0 + 10_000), false);
    tracker.recordPrimarySuccess();
    assert.equal(tracker.shouldAttemptPrimary(true, t0 + 10_001), true);
  });

  it('aborts immediately without failover when externalSignal aborts', async () => {
    const ext = new AbortController();
    let calls = 0;
    const p = withModelFailover(
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
      async (_model, sig) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new Error('503 aborted')), { once: true });
        });
      },
      { attemptTimeoutMs: 5000, externalSignal: ext.signal }
    );
    setTimeout(() => ext.abort(), 15);
    await assert.rejects(() => p);
    assert.equal(calls, 1);
  });
});
