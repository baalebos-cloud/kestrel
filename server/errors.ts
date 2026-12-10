import { logger } from './logger.ts';
import {
  isAbortLike,
  ProviderCooldownError,
  ProviderEmptyResponseError,
  ProviderNotConfiguredError,
  ProvidersExhaustedError,
  statusOf,
} from '../src/utils/providerErrors.ts';

/**
 * What a client is told about a failed AI request. `message` is fixed,
 * user-facing copy: upstream error text (which can include request IDs, model
 * names, quota details or echoed input) is logged server-side only.
 */
export interface ClientError {
  status: number;
  code:
    | 'NO_PROVIDER_CONFIGURED'
    | 'PROVIDER_AUTH'
    | 'RATE_LIMITED'
    | 'UPSTREAM_UNAVAILABLE'
    | 'UPSTREAM_REJECTED'
    | 'INTERNAL';
  message: string;
}

const CLIENT_ERRORS: Record<ClientError['code'], ClientError> = {
  NO_PROVIDER_CONFIGURED: {
    status: 503,
    code: 'NO_PROVIDER_CONFIGURED',
    message: 'No live cloud API key configured (Gemini, Groq, or OpenAI). Offline Vault mode remains ready.',
  },
  // The server's own provider key was rejected: an operator problem, not the user's.
  PROVIDER_AUTH: {
    status: 503,
    code: 'PROVIDER_AUTH',
    message: 'The AI provider rejected the server credentials. Offline Vault mode remains ready.',
  },
  RATE_LIMITED: {
    status: 429,
    code: 'RATE_LIMITED',
    message: 'Rate limit reached across active cloud providers. Offline Vault remains ready.',
  },
  UPSTREAM_UNAVAILABLE: {
    status: 503,
    code: 'UPSTREAM_UNAVAILABLE',
    message:
      'Live model upstream stalled or hit high demand. Retrying or using Offline Vault keeps your answer moving.',
  },
  UPSTREAM_REJECTED: {
    status: 502,
    code: 'UPSTREAM_REJECTED',
    message: 'The AI provider could not process this request. Try rephrasing or shortening it.',
  },
  INTERNAL: {
    status: 500,
    code: 'INTERNAL',
    message: 'Unexpected server error.',
  },
};

function fromStatuses(statuses: number[]): ClientError | null {
  if (statuses.length === 0) return null;
  if (statuses.includes(429)) return CLIENT_ERRORS.RATE_LIMITED;
  if (statuses.some((s) => s >= 500 || s === 408 || s === 404 || s === 402)) {
    return CLIENT_ERRORS.UPSTREAM_UNAVAILABLE;
  }
  if (statuses.every((s) => s === 401 || s === 403)) return CLIENT_ERRORS.PROVIDER_AUTH;
  if (statuses.some((s) => s >= 400 && s < 500)) return CLIENT_ERRORS.UPSTREAM_REJECTED;
  return null;
}

/** Map any error from an AI call to a client-safe status, code and message. */
export function classifyProviderError(err: unknown): ClientError {
  if (err instanceof ProviderNotConfiguredError) return CLIENT_ERRORS.NO_PROVIDER_CONFIGURED;
  if (
    isAbortLike(err) ||
    err instanceof ProviderCooldownError ||
    err instanceof ProviderEmptyResponseError
  ) {
    return CLIENT_ERRORS.UPSTREAM_UNAVAILABLE;
  }

  if (err instanceof ProvidersExhaustedError) {
    const causes = err.causes;
    if (causes.length > 0 && causes.every((c) => c instanceof ProviderNotConfiguredError)) {
      return CLIENT_ERRORS.NO_PROVIDER_CONFIGURED;
    }
    // Network failures and timeouts carry no status: the chain was reachable-but-down.
    return fromStatuses(err.statuses) ?? CLIENT_ERRORS.UPSTREAM_UNAVAILABLE;
  }

  // Gemini SDK ApiError and ProviderHttpError both expose a numeric status.
  const status = statusOf(err);
  if (status !== undefined) {
    return fromStatuses([status]) ?? CLIENT_ERRORS.INTERNAL;
  }

  // fetch() network failures (DNS, reset, TLS) surface as TypeError.
  if (err instanceof TypeError && /fetch failed|network/i.test(err.message)) {
    return CLIENT_ERRORS.UPSTREAM_UNAVAILABLE;
  }
  return CLIENT_ERRORS.INTERNAL;
}

/** Classify, log the full detail server-side, and return the client-safe view. */
export function toClientError(err: unknown, context: string): ClientError {
  const clientError = classifyProviderError(err);
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  logger.error(
    { event: 'provider_error', context, code: clientError.code, status: clientError.status, detail: detail.slice(0, 1000) },
    'AI request failed'
  );
  return clientError;
}
