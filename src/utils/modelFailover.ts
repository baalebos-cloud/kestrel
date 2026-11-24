export function isTransientModelError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  return (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('high demand') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.includes('429') ||
    raw.includes('ECONNRESET') ||
    raw.includes('ETIMEDOUT') ||
    raw.includes('TIMED_OUT') ||
    raw.includes('DEADLINE_EXCEEDED') ||
    raw.includes('ECONNABORTED') ||
    raw.includes('Empty response stream')
  );
}

export function isTimeoutModelError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.includes('ETIMEDOUT') || raw.includes('TIMED_OUT');
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label = 'Model request'
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out (ETIMEDOUT after ${timeoutMs}ms)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface FailoverOptions {
  /** Maximum milliseconds to wait for primary model attempt before failing over. */
  attemptTimeoutMs?: number;
  /** Maximum milliseconds to wait for fallback model attempt. Defaults to max(attemptTimeoutMs, 10000). */
  fallbackTimeoutMs?: number;
  /** Delay before retrying on 503/429. Default 150ms. */
  retryDelayMs?: number;
  /** Skip final 3rd retry on primary model when external providers (Groq/OpenAI) are available. */
  skipThirdAttempt?: boolean;
  /** External AbortSignal (e.g. client HTTP close) to cancel immediately without failing over. */
  externalSignal?: AbortSignal;
  /** Optional status callback invoked when switching to fallback. */
  onFailover?: (fromModel: string, toModel: string, reason: string) => void;
}

export class ProviderCooldownTracker {
  private cooldownUntil = 0;

  shouldAttemptPrimary(hasFallbackProviders: boolean, now = Date.now()): boolean {
    if (!hasFallbackProviders) return true;
    return now >= this.cooldownUntil;
  }

  isCoolingDown(now = Date.now()): boolean {
    return now < this.cooldownUntil;
  }

  recordPrimaryFailure(
    err: unknown,
    hasFallbackProviders: boolean,
    now = Date.now()
  ): void {
    if (!hasFallbackProviders) return;
    const raw = err instanceof Error ? err.message : String(err);
    if (
      (err instanceof Error && err.name === 'AbortError') ||
      raw.includes('Client disconnected')
    ) {
      return;
    }

    const isQuotaOrKeyIssue =
      raw.includes('429') ||
      raw.includes('RESOURCE_EXHAUSTED') ||
      raw.includes('403') ||
      raw.includes('PERMISSION_DENIED') ||
      raw.includes('API_KEY_INVALID');

    if (isQuotaOrKeyIssue) {
      this.cooldownUntil = now + 120_000;
      return;
    }

    if (isTransientModelError(err)) {
      this.cooldownUntil = now + 60_000;
    }
  }

  recordPrimarySuccess(): void {
    this.cooldownUntil = 0;
  }

  reset(): void {
    this.cooldownUntil = 0;
  }
}

export async function withModelFailover<T>(
  primaryModel: string,
  fallbackModel: string,
  run: (modelToUse: string, signal: AbortSignal) => Promise<T>,
  options: FailoverOptions = {}
): Promise<{ result: T; modelUsed: string }> {
  const {
    attemptTimeoutMs = 0,
    fallbackTimeoutMs,
    retryDelayMs = 150,
    skipThirdAttempt = false,
    externalSignal,
    onFailover,
  } = options;

  const invoke = async (model: string, timeoutMs: number): Promise<T> => {
    if (externalSignal?.aborted) {
      throw new DOMException('Client disconnected', 'AbortError');
    }

    const attemptController = new AbortController();
    const onExternalAbort = () => attemptController.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const work = run(model, attemptController.signal);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return await work;
      }
      return await Promise.race([
        work.catch((err) => {
          if (timedOut && !externalSignal?.aborted) {
            throw new Error(`Model ${model} timed out (ETIMEDOUT after ${timeoutMs}ms)`);
          }
          throw err;
        }),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            attemptController.abort();
            reject(new Error(`Model ${model} timed out (ETIMEDOUT after ${timeoutMs}ms)`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };

  try {
    const result = await invoke(primaryModel, attemptTimeoutMs);
    return { result, modelUsed: primaryModel };
  } catch (err) {
    if (externalSignal?.aborted || !isTransientModelError(err)) {
      throw err;
    }

    const reason = err instanceof Error ? err.message : String(err);
    const hasDistinctFallback = Boolean(fallbackModel && fallbackModel !== primaryModel);

    if (hasDistinctFallback) {
      onFailover?.(primaryModel, fallbackModel, reason);
      if (!isTimeoutModelError(err) && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
      if (externalSignal?.aborted) {
        throw new DOMException('Client disconnected', 'AbortError');
      }
      const fbTimeout =
        fallbackTimeoutMs ?? (attemptTimeoutMs > 0 ? Math.max(attemptTimeoutMs, 10000) : 0);
      try {
        const result = await invoke(fallbackModel, fbTimeout);
        return { result, modelUsed: fallbackModel };
      } catch (fbErr) {
        if (skipThirdAttempt || externalSignal?.aborted || !isTransientModelError(fbErr)) {
          throw fbErr;
        }
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        if (externalSignal?.aborted) {
          throw new DOMException('Client disconnected', 'AbortError');
        }
        onFailover?.(
          fallbackModel,
          primaryModel,
          fbErr instanceof Error ? fbErr.message : String(fbErr)
        );
        const result = await invoke(primaryModel, attemptTimeoutMs);
        return { result, modelUsed: primaryModel };
      }
    }

    if (skipThirdAttempt) {
      throw err;
    }

    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    const result = await invoke(primaryModel, attemptTimeoutMs);
    return { result, modelUsed: primaryModel };
  }
}
