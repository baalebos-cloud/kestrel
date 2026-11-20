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
  /** Optional status callback invoked when switching to fallback. */
  onFailover?: (fromModel: string, toModel: string, reason: string) => void;
}

export async function withModelFailover<T>(
  primaryModel: string,
  fallbackModel: string,
  run: (modelToUse: string) => Promise<T>,
  options: FailoverOptions = {}
): Promise<{ result: T; modelUsed: string }> {
  const {
    attemptTimeoutMs = 0,
    fallbackTimeoutMs,
    retryDelayMs = 150,
    onFailover,
  } = options;

  const invoke = (model: string, timeoutMs: number) =>
    timeoutMs > 0
      ? raceWithTimeout(run(model), timeoutMs, `Model ${model}`)
      : run(model);

  try {
    const result = await invoke(primaryModel, attemptTimeoutMs);
    return { result, modelUsed: primaryModel };
  } catch (err) {
    if (!isTransientModelError(err)) {
      throw err;
    }

    const reason = err instanceof Error ? err.message : String(err);
    const hasDistinctFallback = Boolean(fallbackModel && fallbackModel !== primaryModel);

    if (hasDistinctFallback) {
      onFailover?.(primaryModel, fallbackModel, reason);
      if (!isTimeoutModelError(err) && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
      const fbTimeout =
        fallbackTimeoutMs ?? (attemptTimeoutMs > 0 ? Math.max(attemptTimeoutMs, 10000) : 0);
      try {
        const result = await invoke(fallbackModel, fbTimeout);
        return { result, modelUsed: fallbackModel };
      } catch (fbErr) {
        // If fallback also failed transiently, give primary one last fast shot
        if (!isTransientModelError(fbErr)) {
          throw fbErr;
        }
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        onFailover?.(fallbackModel, primaryModel, fbErr instanceof Error ? fbErr.message : String(fbErr));
        const result = await invoke(primaryModel, attemptTimeoutMs);
        return { result, modelUsed: primaryModel };
      }
    }

    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    const result = await invoke(primaryModel, attemptTimeoutMs);
    return { result, modelUsed: primaryModel };
  }
}
