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
    raw.includes('ECONNABORTED')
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
  /** Maximum milliseconds to wait for each model attempt before failing over. */
  attemptTimeoutMs?: number;
  /** Delay before retrying primary when primary === fallback. Default 150ms. */
  retryDelayMs?: number;
}

export async function withModelFailover<T>(
  primaryModel: string,
  fallbackModel: string,
  run: (modelToUse: string) => Promise<T>,
  options: FailoverOptions = {}
): Promise<{ result: T; modelUsed: string }> {
  const { attemptTimeoutMs = 0, retryDelayMs = 150 } = options;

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

    // If a distinct fallback exists, switch immediately on timeout or after brief jitter on 503/429
    if (fallbackModel && fallbackModel !== primaryModel) {
      if (!isTimeoutModelError(err) && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
      const fallbackTimeoutMs = attemptTimeoutMs > 0 ? Math.max(attemptTimeoutMs, 18000) : 0;
      const result = await invoke(fallbackModel, fallbackTimeoutMs);
      return { result, modelUsed: fallbackModel };
    }

    // Same primary & fallback: perform one jittered retry
    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    const result = await invoke(primaryModel, attemptTimeoutMs);
    return { result, modelUsed: primaryModel };
  }
}
