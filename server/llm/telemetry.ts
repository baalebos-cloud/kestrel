import {
  ProviderCooldownError,
  ProviderNotConfiguredError,
} from '../../src/utils/providerErrors.ts';
import { logger } from '../logger.ts';
import { llmTokens } from '../metrics.ts';

/** 'gemini-3.1-flash-lite' -> 'gemini'; 'groq/llama-3.3-70b' -> 'groq'. */
export function providerOfModel(model: string): string {
  if (!model) return 'unknown';
  if (model.startsWith('gemini')) return 'gemini';
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : 'other';
}

export type FailoverReason = 'cooldown' | 'not_configured' | 'error';

export function failoverReason(primaryError: unknown): FailoverReason {
  if (primaryError instanceof ProviderCooldownError) return 'cooldown';
  if (primaryError instanceof ProviderNotConfiguredError) return 'not_configured';
  return 'error';
}

interface UsageMetadataLike {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

/**
 * Record token usage from a Gemini response (no-op when the provider did not
 * report it). Emits a metric per model and an `llm_usage` log line that carries
 * the request id and hashed user from the request context, for per-user cost.
 */
export function recordGeminiUsage(model: string, response: unknown): void {
  const usage = (response as { usageMetadata?: UsageMetadataLike } | null)?.usageMetadata;
  if (!usage) return;
  const input = count(usage.promptTokenCount);
  const output = count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount);
  if (input === 0 && output === 0) return;
  llmTokens.inc({ model, direction: 'input' }, input);
  llmTokens.inc({ model, direction: 'output' }, output);
  logger.info({ event: 'llm_usage', model, inputTokens: input, outputTokens: output }, 'llm usage');
}
