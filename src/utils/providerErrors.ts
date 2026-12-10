/**
 * Typed errors for LLM provider calls. Error *classes* and numeric statuses are
 * the contract; messages are for server logs only and are never sent to clients
 * verbatim (see server/errors.ts).
 *
 * Dependency-free so both the fallback layer and the server can use it.
 */

/** No API key is configured for the provider(s) a request needed. */
export class ProviderNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderNotConfiguredError';
  }
}

/** An upstream provider answered with a non-success HTTP status. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly provider: string;

  constructor(provider: string, status: number, message: string) {
    super(message);
    this.name = 'ProviderHttpError';
    this.provider = provider;
    this.status = status;
  }
}

/** The provider answered successfully but with no usable content. */
export class ProviderEmptyResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderEmptyResponseError';
  }
}

/** Primary provider is in cooldown and no fallback was available or succeeded. */
export class ProviderCooldownError extends Error {
  constructor(message = 'Primary provider cooldown active.') {
    super(message);
    this.name = 'ProviderCooldownError';
  }
}

/** Every provider in a fallback chain failed; keeps each attempt's status. */
export class ProvidersExhaustedError extends Error {
  readonly statuses: number[];
  readonly causes: unknown[];

  constructor(causes: unknown[], fallbackMessage: string) {
    const messages = causes.map((c) => (c instanceof Error ? c.message : String(c)));
    super(messages.join(' | ') || fallbackMessage);
    this.name = 'ProvidersExhaustedError';
    this.causes = causes;
    this.statuses = causes
      .map((c) => statusOf(c))
      .filter((s): s is number => typeof s === 'number');
  }
}

/** HTTP status carried by an error, if any (provider errors and the Gemini SDK's ApiError). */
export function statusOf(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600) {
      return status;
    }
  }
  return undefined;
}

export function isAbortLike(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    'name' in err &&
    ((err as { name: unknown }).name === 'AbortError' || (err as { name: unknown }).name === 'TimeoutError')
  );
}
