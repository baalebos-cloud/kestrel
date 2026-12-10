import { failoverReason, recordGeminiUsage } from './telemetry.ts';
import { providerFailovers } from '../metrics.ts';
import { ProviderCooldownError, ProviderEmptyResponseError, ProviderNotConfiguredError } from '../../src/utils/providerErrors.ts';
import { config, MODELS } from '../config.ts';
import { GoogleGenAI } from '@google/genai';
import { l2Normalize } from '../../src/utils/hybridRetrieval.ts';
import { ProviderCooldownTracker } from '../../src/utils/modelFailover.ts';
import {
  completeWithOpenAiCompatibleFallback,
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  type ChatTurnMessage,
} from '../../src/utils/llmFallback.ts';
import type { PersonalDatasetEntry } from '../../src/types.ts';

export const aiClientCache = new Map<string, GoogleGenAI>();
export const geminiCooldown = new ProviderCooldownTracker();

export async function embedTextsWithGemini(
  texts: string[],
  timeoutMs = 5000
): Promise<{ vectors: number[][]; modelUsed: string }> {
  const ai = getAiClient();
  const cleanTexts = texts.map((t) => t.trim().slice(0, 4000) || ' ');
  const runEmbed = async (withOutputDim: boolean) => {
    const res = await ai.models.embedContent({
      model: MODELS.embedding,
      contents: cleanTexts,
      config: {
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...(withOutputDim ? { outputDimensionality: 256 } : {}),
      },
    });
    const list = res.embeddings || [];
    return list.map((item) => l2Normalize((item.values || []).slice(0, 256)));
  };

  try {
    const vectors = await runEmbed(true);
    if (vectors.length === cleanTexts.length) {
      return { vectors, modelUsed: MODELS.embedding };
    }
  } catch {
    // Fallback without outputDimensionality if unsupported by runtime endpoint
  }
  const vectors = await runEmbed(false);
  return { vectors, modelUsed: MODELS.embedding };
}

export async function embedQueryFastForRetrieval(
  question: string,
  entries: PersonalDatasetEntry[]
): Promise<number[] | null> {
  if (!hasGeminiKey()) return null;
  const hasEntryVectors = entries.some((e) => e.embedding && e.embedding.length > 0);
  if (!hasEntryVectors) return null;
  const hasExternalFallback = getConfiguredFallbackProviders().length > 0;
  if (!geminiCooldown.shouldAttemptPrimary(hasExternalFallback)) return null;
  try {
    const { vectors } = await embedTextsWithGemini([question], 650);
    return vectors[0] || null;
  } catch {
    return null;
  }
}

export function hasGeminiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

export function getAiClient(apiVersion?: string): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ProviderNotConfiguredError('GEMINI_API_KEY is not configured in the environment.');
  }
  const cacheKey = `${apiKey}:${apiVersion || 'default'}`;
  const existing = aiClientCache.get(cacheKey);
  if (existing) {
    return existing;
  }
  const client = new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': config.userAgent,
      },
    },
  });
  aiClientCache.set(cacheKey, client);
  return client;
}

export async function runTextWithGeminiOrFallback(opts: {
  geminiFn?: () => Promise<{ result: { text?: string }; modelUsed: string }>;
  systemInstruction: string;
  prompt?: string | (() => Promise<string | undefined>);
  messages?: ChatTurnMessage[];
  jsonMode?: boolean;
  maxTokens?: number;
  fallbackTimeoutMs?: number;
  externalSignal?: AbortSignal;
  /** Route label for failover metrics. */
  metricRoute?: string;
}): Promise<{ text: string; modelUsed: string }> {
  const fallbackProviders = getConfiguredFallbackProviders();
  const hasExternalFallback = fallbackProviders.length > 0;
  let lastGeminiErr: unknown = null;

  if (
    geminiCooldown.shouldAttemptPrimary(hasExternalFallback) &&
    hasGeminiKey() &&
    opts.geminiFn
  ) {
    try {
      const { result, modelUsed } = await opts.geminiFn();
      const text = (result.text || '').trim();
      recordGeminiUsage(modelUsed, result);
      if (text) {
        geminiCooldown.recordPrimarySuccess();
        return { text, modelUsed };
      }
      lastGeminiErr = new ProviderEmptyResponseError('Gemini returned empty response');
      geminiCooldown.recordPrimaryFailure(lastGeminiErr, hasExternalFallback);
    } catch (err) {
      if (
        opts.externalSignal?.aborted ||
        !shouldTriggerProviderFallback(err, opts.externalSignal)
      ) {
        throw err;
      }
      lastGeminiErr = err;
      geminiCooldown.recordPrimaryFailure(err, hasExternalFallback);
    }
  } else if (!hasGeminiKey()) {
    lastGeminiErr = new ProviderNotConfiguredError('GEMINI_API_KEY is not configured in the environment.');
  } else {
    lastGeminiErr = new ProviderCooldownError('Gemini cooldown active; routing directly to fallback provider.');
  }

  if (hasExternalFallback) {
    const resolvedPrompt =
      typeof opts.prompt === 'function' ? await opts.prompt() : opts.prompt;
    const msgs: ChatTurnMessage[] =
      opts.messages && opts.messages.length > 0
        ? opts.messages
        : resolvedPrompt
        ? [{ role: 'user', content: resolvedPrompt }]
        : [];
    if (msgs.length > 0) {
      providerFailovers.inc({ route: opts.metricRoute ?? 'text', reason: failoverReason(lastGeminiErr) });
      const fb = await completeWithOpenAiCompatibleFallback({
        systemInstruction: opts.systemInstruction,
        messages: msgs,
        jsonMode: opts.jsonMode,
        maxTokens: opts.maxTokens,
        timeoutMs: opts.fallbackTimeoutMs ?? 6500,
        externalSignal: opts.externalSignal,
        providers: fallbackProviders,
      });
      return { text: fb.text, modelUsed: fb.modelUsed };
    }
  }

  throw lastGeminiErr ?? new Error('No LLM provider succeeded.');
}
