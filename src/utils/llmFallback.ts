import {
  ProviderEmptyResponseError,
  ProviderHttpError,
  ProviderNotConfiguredError,
  ProvidersExhaustedError,
} from './providerErrors.ts';
export type FallbackProviderId = 'groq' | 'openai' | 'openrouter';

export interface OpenAiCompatibleProvider {
  id: FallbackProviderId;
  label: string;
  apiKey: string;
  chatUrl: string;
  modelsUrl: string;
  audioUrl: string;
  model: string;
  fallbackModels: string[];
  audioModel: string;
  fallbackAudioModels: string[];
}

export interface ChatTurnMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const GROQ_CHAT_CANDIDATES = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'openai/gpt-oss-120b',
  'qwen/qwen3-32b',
  'openai/gpt-oss-20b',
];

const GROQ_AUDIO_CANDIDATES = ['whisper-large-v3-turbo', 'whisper-large-v3'];

const OPENAI_CHAT_CANDIDATES = ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o', 'gpt-5-mini'];

const OPENAI_AUDIO_CANDIDATES = ['gpt-4o-mini-transcribe', 'whisper-1'];

const OPENROUTER_CHAT_CANDIDATES = [
  'openai/gpt-4o-mini',
  'google/gemini-2.5-flash',
  'meta-llama/llama-3.3-70b-instruct',
  'anthropic/claude-3.5-haiku',
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
  'openrouter/auto',
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const workingModelCache = new Map<string, { model: string; expiresAt: number }>();
const discoveredModelsCache = new Map<string, { models: string[]; expiresAt: number }>();

export function clearFallbackModelCaches(): void {
  workingModelCache.clear();
  discoveredModelsCache.clear();
}

function getProviderCacheKey(provider: OpenAiCompatibleProvider): string {
  const keyTail = provider.apiKey.slice(-8);
  return `${provider.id}:${keyTail}:${provider.chatUrl}`;
}

function buildProviderHeaders(
  provider: OpenAiCompatibleProvider,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    Authorization: `Bearer ${provider.apiKey}`,
    ...(provider.id === 'openrouter' ? { 'X-Title': 'Kestrel Interview Copilot' } : {}),
    ...extra,
  };
}

export function getConfiguredFallbackProviders(
  env: Record<string, string | undefined> = process.env
): OpenAiCompatibleProvider[] {
  const providers: OpenAiCompatibleProvider[] = [];
  const groqKey = env.GROQ_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const openrouterKey = env.OPENROUTER_API_KEY?.trim();
  const customOpenAiBase = env.OPENAI_BASE_URL?.trim()?.replace(/\/+$/, '');

  if (groqKey) {
    const primaryModel = env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile';
    const primaryAudio = env.GROQ_AUDIO_MODEL?.trim() || 'whisper-large-v3-turbo';
    providers.push({
      id: 'groq',
      label: 'Groq',
      apiKey: groqKey,
      chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
      modelsUrl: 'https://api.groq.com/openai/v1/models',
      audioUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
      model: primaryModel,
      fallbackModels: GROQ_CHAT_CANDIDATES.filter((m) => m !== primaryModel),
      audioModel: primaryAudio,
      fallbackAudioModels: GROQ_AUDIO_CANDIDATES.filter((m) => m !== primaryAudio),
    });
  }

  const isOpenAiKeyOpenRouter = Boolean(
    openaiKey && (openaiKey.startsWith('sk-or-') || customOpenAiBase?.includes('openrouter.ai'))
  );

  if (openaiKey && !isOpenAiKeyOpenRouter) {
    const base = customOpenAiBase || 'https://api.openai.com/v1';
    const primaryModel = env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
    const primaryAudio = env.OPENAI_AUDIO_MODEL?.trim() || 'gpt-4o-mini-transcribe';
    providers.push({
      id: 'openai',
      label: 'OpenAI',
      apiKey: openaiKey,
      chatUrl: `${base}/chat/completions`,
      modelsUrl: `${base}/models`,
      audioUrl: `${base}/audio/transcriptions`,
      model: primaryModel,
      fallbackModels: OPENAI_CHAT_CANDIDATES.filter((m) => m !== primaryModel),
      audioModel: primaryAudio,
      fallbackAudioModels: OPENAI_AUDIO_CANDIDATES.filter((m) => m !== primaryAudio),
    });
  }

  const resolvedOpenRouterKey = openrouterKey || (isOpenAiKeyOpenRouter ? openaiKey : '');
  if (resolvedOpenRouterKey) {
    const primaryModel =
      env.OPENROUTER_MODEL?.trim() ||
      (isOpenAiKeyOpenRouter ? env.OPENAI_MODEL?.trim() : '') ||
      'openai/gpt-4o-mini';
    providers.push({
      id: 'openrouter',
      label: 'OpenRouter',
      apiKey: resolvedOpenRouterKey,
      chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
      modelsUrl: 'https://openrouter.ai/api/v1/models',
      audioUrl: '',
      model: primaryModel,
      fallbackModels: OPENROUTER_CHAT_CANDIDATES.filter((m) => m !== primaryModel),
      audioModel: '',
      fallbackAudioModels: [],
    });
  }

  return providers;
}

export function shouldTriggerProviderFallback(
  err: unknown,
  externalSignal?: AbortSignal
): boolean {
  if (externalSignal?.aborted) {
    return false;
  }
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('Client disconnected')) {
    return false;
  }
  if (!externalSignal && err instanceof Error && err.name === 'AbortError') {
    return false;
  }
  return Boolean(raw);
}

export function isModelAccessOrNotFoundError(status: number, errBody: string): boolean {
  const lower = errBody.toLowerCase();
  if (status === 404 || status === 402) return true;
  if (status === 400 || status === 403) {
    return (
      lower.includes('does not exist') ||
      lower.includes('do not have access') ||
      lower.includes('not have access') ||
      lower.includes('model_not_found') ||
      lower.includes('model_decommissioned') ||
      lower.includes('decommissioned') ||
      lower.includes('deprecated') ||
      lower.includes('invalid model') ||
      lower.includes('not a valid model id') ||
      lower.includes('no endpoints found') ||
      lower.includes('unsupported model') ||
      lower.includes('insufficient credits') ||
      (lower.includes('model') && lower.includes('not found'))
    );
  }
  return false;
}

function isResponseFormatError(status: number, errBody: string): boolean {
  if (status !== 400) return false;
  const lower = errBody.toLowerCase();
  return (
    lower.includes('response_format') ||
    lower.includes('json_object') ||
    lower.includes('json_validate_failed') ||
    lower.includes('validate json') ||
    lower.includes('failed_generation') ||
    lower.includes('failed to generate json')
  );
}

function stripThinkingTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function ensureJsonKeywordInMessages(messages: ChatTurnMessage[]): ChatTurnMessage[] {
  const hasJsonWord = messages.some((m) => m.content.toLowerCase().includes('json'));
  if (hasJsonWord) return messages;
  const copy = messages.map((m) => ({ ...m }));
  const sysIdx = copy.findIndex((m) => m.role === 'system');
  if (sysIdx !== -1) {
    copy[sysIdx].content = `${copy[sysIdx].content}\nRespond with valid JSON only.`;
  } else {
    copy.unshift({ role: 'system', content: 'Respond with valid JSON only.' });
  }
  return copy;
}

export function filterAndRankChatModels(
  providerId: FallbackProviderId,
  rawModels: Array<{ id?: string; active?: boolean }>
): string[] {
  const excludedSubstrings = [
    'whisper',
    'tts',
    'playai',
    'orpheus',
    'transcribe',
    'guard',
    'safeguard',
    'embed',
    'moderation',
    'dall-e',
    'image',
    'sora',
    'realtime',
    'audio',
    'search',
    'babbage',
    'davinci',
  ];

  const activeIds = rawModels
    .filter((m) => m && typeof m.id === 'string' && m.active !== false)
    .map((m) => m.id!.trim())
    .filter((id) => {
      if (!id) return false;
      const lower = id.toLowerCase();
      return !excludedSubstrings.some((ex) => lower.includes(ex));
    });

  const preferredOrder =
    providerId === 'groq'
      ? [
          'llama-3.3-70b-versatile',
          'llama-3.1-8b-instant',
          'meta-llama/llama-4-scout-17b-16e-instruct',
          'meta-llama/llama-4-maverick-17b-128e-instruct',
          'openai/gpt-oss-120b',
          'openai/gpt-oss-20b',
          'qwen/qwen3-32b',
          'moonshotai/kimi-k2-instruct',
          'gemma2-9b-it',
        ]
      : providerId === 'openrouter'
      ? OPENROUTER_CHAT_CANDIDATES
      : [
          'gpt-4o-mini',
          'gpt-4.1-mini',
          'gpt-5-mini',
          'gpt-4o',
          'gpt-4.1',
          'gpt-4.1-nano',
          'gpt-5-nano',
        ];

  const unique = Array.from(new Set(activeIds));
  return unique.sort((a, b) => {
    const idxA = preferredOrder.indexOf(a);
    const idxB = preferredOrder.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });
}

async function discoverProviderChatModels(
  provider: OpenAiCompatibleProvider,
  fetchFn: typeof fetch,
  externalSignal?: AbortSignal
): Promise<string[]> {
  const cacheKey = getProviderCacheKey(provider);
  const now = Date.now();
  const cached = discoveredModelsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.models;
  }

  const { signal, cleanup } = combineSignals(externalSignal, AbortSignal.timeout(3000));
  try {
    const res = await fetchFn(provider.modelsUrl, {
      method: 'GET',
      headers: buildProviderHeaders(provider),
      signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{ id?: string; active?: boolean }>;
    };
    const ranked = filterAndRankChatModels(provider.id, data.data || []);
    if (ranked.length > 0) {
      discoveredModelsCache.set(cacheKey, {
        models: ranked,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
    }
    return ranked;
  } catch {
    return [];
  } finally {
    cleanup();
  }
}

function getInitialCandidateModel(provider: OpenAiCompatibleProvider): string {
  const cacheKey = getProviderCacheKey(provider);
  const cached = workingModelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.model;
  }
  return provider.model;
}

function rememberWorkingModel(provider: OpenAiCompatibleProvider, model: string): void {
  workingModelCache.set(getProviderCacheKey(provider), {
    model,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (a?.aborted || b?.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  a?.addEventListener('abort', abort, { once: true });
  b?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a?.removeEventListener('abort', abort);
      b?.removeEventListener('abort', abort);
    },
  };
}

export interface OpenAiCompletionRequest {
  systemInstruction?: string;
  messages: ChatTurnMessage[];
  jsonMode?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  externalSignal?: AbortSignal;
  providers?: OpenAiCompatibleProvider[];
  fetchImpl?: typeof fetch;
}

export async function completeWithOpenAiCompatibleFallback(
  opts: OpenAiCompletionRequest
): Promise<{ text: string; modelUsed: string; providerId: FallbackProviderId }> {
  const providers = opts.providers ?? getConfiguredFallbackProviders();
  if (providers.length === 0) {
    throw new ProviderNotConfiguredError('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: unknown[] = [];

  for (const provider of providers) {
    if (opts.externalSignal?.aborted) {
      throw new DOMException('Client disconnected', 'AbortError');
    }

    const fullMessages: ChatTurnMessage[] = [
      ...(opts.systemInstruction
        ? [{ role: 'system' as const, content: opts.systemInstruction }]
        : []),
      ...opts.messages,
    ];

    const triedModels = new Set<string>();
    const candidateQueue: string[] = [getInitialCandidateModel(provider)];
    let discoveredLoaded = false;

    while (candidateQueue.length > 0) {
      if (opts.externalSignal?.aborted) {
        throw new DOMException('Client disconnected', 'AbortError');
      }

      const modelToTry = candidateQueue.shift()!;
      if (triedModels.has(modelToTry)) continue;
      triedModels.add(modelToTry);

      let allowJsonFormat = Boolean(opts.jsonMode);

      for (let formatAttempt = 0; formatAttempt < 2; formatAttempt++) {
        const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 6500);
        const { signal, cleanup } = combineSignals(opts.externalSignal, timeoutSignal);
        const isReasoningModel =
          modelToTry.includes('gpt-oss') || modelToTry.includes('qwen3');
        const effectiveMaxTokens = opts.maxTokens
          ? isReasoningModel
            ? Math.max(opts.maxTokens, 1800)
            : opts.maxTokens
          : undefined;
        const payloadMessages = allowJsonFormat
          ? ensureJsonKeywordInMessages(fullMessages)
          : fullMessages;

        try {
          const res = await fetchFn(provider.chatUrl, {
            method: 'POST',
            headers: buildProviderHeaders(provider, {
              'Content-Type': 'application/json',
            }),
            signal,
            body: JSON.stringify({
              model: modelToTry,
              messages: payloadMessages,
              temperature: 0.3,
              ...(effectiveMaxTokens ? { max_tokens: effectiveMaxTokens } : {}),
              ...(allowJsonFormat ? { response_format: { type: 'json_object' } } : {}),
            }),
          });

          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            if (allowJsonFormat && isResponseFormatError(res.status, errBody)) {
              allowJsonFormat = false;
              continue;
            }
            if (isModelAccessOrNotFoundError(res.status, errBody)) {
              errors.push(new ProviderHttpError(provider.id, res.status, `${provider.label} (${modelToTry}) unavailable: ${errBody.slice(0, 140)}`));
              if (!discoveredLoaded) {
                discoveredLoaded = true;
                const discovered = await discoverProviderChatModels(
                  provider,
                  fetchFn,
                  opts.externalSignal
                );
                for (const m of [...discovered, ...provider.fallbackModels]) {
                  if (!triedModels.has(m)) candidateQueue.push(m);
                }
              }
              break;
            }
            if (res.status === 401 || res.status === 429) {
              candidateQueue.length = 0;
            }
            throw new ProviderHttpError(provider.id, res.status, `${provider.label} HTTP ${res.status}: ${errBody.slice(0, 200)}`);
          }

          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: string | null } }>;
          };
          const rawText = (data.choices?.[0]?.message?.content || '').trim();
          const text = stripThinkingTags(rawText);
          if (!text) {
            throw new ProviderEmptyResponseError(`${provider.label} (${modelToTry}) returned empty response`);
          }

          rememberWorkingModel(provider, modelToTry);
          return {
            text,
            modelUsed: `${provider.id}/${modelToTry}`,
            providerId: provider.id,
          };
        } catch (err) {
          if (opts.externalSignal?.aborted) {
            throw err;
          }
          errors.push(err);
          break;
        } finally {
          cleanup();
        }
      }

      if (triedModels.size >= 3) break;
    }
  }

  throw new ProvidersExhaustedError(errors, 'Fallback providers failed.');
}

/**
 * Parses OpenAI-compatible SSE stream lines into incremental text deltas.
 */
export async function* iterateOpenAiSseDeltas(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payloadStr) as {
            choices?: Array<{ delta?: { content?: string | null } }>;
          };
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            yield delta;
          }
        } catch {
          // Ignore partial or malformed keepalive frames
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export interface OpenAiStreamResult {
  modelUsed: string;
  providerId: FallbackProviderId;
  firstDelta: string;
  rest: AsyncGenerator<string>;
}

export async function streamWithOpenAiCompatibleFallback(opts: {
  systemInstruction: string;
  prompt: string;
  maxTokens?: number;
  firstTokenTimeoutMs?: number;
  externalSignal?: AbortSignal;
  providers?: OpenAiCompatibleProvider[];
  fetchImpl?: typeof fetch;
}): Promise<OpenAiStreamResult> {
  const providers = opts.providers ?? getConfiguredFallbackProviders();
  if (providers.length === 0) {
    throw new ProviderNotConfiguredError('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: unknown[] = [];

  for (const provider of providers) {
    if (opts.externalSignal?.aborted) {
      throw new DOMException('Client disconnected', 'AbortError');
    }

    const triedModels = new Set<string>();
    const candidateQueue: string[] = [getInitialCandidateModel(provider)];
    let discoveredLoaded = false;

    while (candidateQueue.length > 0) {
      if (opts.externalSignal?.aborted) {
        throw new DOMException('Client disconnected', 'AbortError');
      }

      const modelToTry = candidateQueue.shift()!;
      if (triedModels.has(modelToTry)) continue;
      triedModels.add(modelToTry);

      const timeoutController = new AbortController();
      const timer = setTimeout(
        () => timeoutController.abort(),
        opts.firstTokenTimeoutMs ?? 4500
      );
      const { signal, cleanup } = combineSignals(opts.externalSignal, timeoutController.signal);
      const isReasoningModel =
        modelToTry.includes('gpt-oss') || modelToTry.includes('qwen3');
      const effectiveMaxTokens = opts.maxTokens
        ? isReasoningModel
          ? Math.max(opts.maxTokens, 1800)
          : opts.maxTokens
        : undefined;

      try {
        const res = await fetchFn(provider.chatUrl, {
          method: 'POST',
          headers: buildProviderHeaders(provider, {
            'Content-Type': 'application/json',
          }),
          signal,
          body: JSON.stringify({
            model: modelToTry,
            messages: [
              { role: 'system', content: opts.systemInstruction },
              { role: 'user', content: opts.prompt },
            ],
            temperature: 0.3,
            stream: true,
            ...(effectiveMaxTokens ? { max_tokens: effectiveMaxTokens } : {}),
          }),
        });

        if (!res.ok || !res.body) {
          const errBody = await res.text().catch(() => '');
          clearTimeout(timer);
          cleanup();
          if (isModelAccessOrNotFoundError(res.status, errBody)) {
            errors.push(new ProviderHttpError(provider.id, res.status, `${provider.label} (${modelToTry}) unavailable: ${errBody.slice(0, 140)}`));
            if (!discoveredLoaded) {
              discoveredLoaded = true;
              const discovered = await discoverProviderChatModels(
                provider,
                fetchFn,
                opts.externalSignal
              );
              for (const m of [...discovered, ...provider.fallbackModels]) {
                if (!triedModels.has(m)) candidateQueue.push(m);
              }
            }
            if (triedModels.size < 3) continue;
            break;
          }
          if (res.status === 401 || res.status === 429) {
            candidateQueue.length = 0;
          }
          throw new ProviderHttpError(provider.id, res.status, `${provider.label} stream HTTP ${res.status}: ${errBody.slice(0, 200)}`);
        }

        const deltaGen = iterateOpenAiSseDeltas(res.body);
        let firstDelta = '';
        while (true) {
          const step = await deltaGen.next();
          if (step.done) break;
          if (step.value) {
            firstDelta = step.value;
            break;
          }
        }
        clearTimeout(timer);
        cleanup();

        if (!firstDelta) {
          throw new ProviderEmptyResponseError(`${provider.label} (${modelToTry}) opened empty SSE stream`);
        }

        rememberWorkingModel(provider, modelToTry);
        return {
          modelUsed: `${provider.id}/${modelToTry}`,
          providerId: provider.id,
          firstDelta,
          rest: deltaGen,
        };
      } catch (err) {
        clearTimeout(timer);
        cleanup();
        if (opts.externalSignal?.aborted) {
          throw err;
        }
        errors.push(err);
        if (candidateQueue.length === 0 || triedModels.size >= 3) break;
      }
    }
  }

  throw new ProvidersExhaustedError(errors, 'All fallback streams failed.');
}

export async function transcribeWithFallbackProviders(opts: {
  audioBase64: string;
  mimeType: string;
  providers?: OpenAiCompatibleProvider[];
  fetchImpl?: typeof fetch;
}): Promise<{ transcript: string; modelUsed: string }> {
  const providers = (opts.providers ?? getConfiguredFallbackProviders()).filter((p) =>
    Boolean(p.audioUrl)
  );
  if (providers.length === 0) {
    throw new ProviderNotConfiguredError('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: unknown[] = [];

  const ext = opts.mimeType.includes('mp4')
    ? 'mp4'
    : opts.mimeType.includes('wav')
    ? 'wav'
    : opts.mimeType.includes('mpeg') || opts.mimeType.includes('mp3')
    ? 'mp3'
    : 'webm';
  const rawBuffer = Buffer.from(opts.audioBase64, 'base64');

  for (const provider of providers) {
    const audioModels = Array.from(
      new Set([provider.audioModel, ...provider.fallbackAudioModels].filter(Boolean))
    );

    for (const audioModel of audioModels) {
      try {
        const form = new FormData();
        form.append('file', new Blob([rawBuffer], { type: opts.mimeType }), `audio.${ext}`);
        form.append('model', audioModel);

        const res = await fetchFn(provider.audioUrl, {
          method: 'POST',
          headers: buildProviderHeaders(provider),
          signal: AbortSignal.timeout(20000),
          body: form,
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (isModelAccessOrNotFoundError(res.status, errBody)) {
            errors.push(new ProviderHttpError(provider.id, res.status, `${provider.label} (${audioModel}) unavailable: ${errBody.slice(0, 120)}`));
            continue;
          }
          throw new ProviderHttpError(provider.id, res.status, `${provider.label} audio HTTP ${res.status}: ${errBody.slice(0, 160)}`);
        }
        const data = (await res.json()) as { text?: string };
        return {
          transcript: (data.text || '').trim(),
          modelUsed: `${provider.id}/${audioModel}`,
        };
      } catch (err) {
        errors.push(err);
        break;
      }
    }
  }

  throw new ProvidersExhaustedError(errors, 'Fallback transcription failed.');
}
