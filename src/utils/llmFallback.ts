export type FallbackProviderId = 'groq' | 'openai';

export interface OpenAiCompatibleProvider {
  id: FallbackProviderId;
  label: string;
  apiKey: string;
  chatUrl: string;
  audioUrl: string;
  model: string;
  audioModel: string;
}

export interface ChatTurnMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export function getConfiguredFallbackProviders(
  env: Record<string, string | undefined> = process.env
): OpenAiCompatibleProvider[] {
  const providers: OpenAiCompatibleProvider[] = [];
  const groqKey = env.GROQ_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();

  if (groqKey) {
    providers.push({
      id: 'groq',
      label: 'Groq',
      apiKey: groqKey,
      chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
      audioUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
      model: env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile',
      audioModel: env.GROQ_AUDIO_MODEL?.trim() || 'whisper-large-v3-turbo',
    });
  }

  if (openaiKey) {
    providers.push({
      id: 'openai',
      label: 'OpenAI',
      apiKey: openaiKey,
      chatUrl: 'https://api.openai.com/v1/chat/completions',
      audioUrl: 'https://api.openai.com/v1/audio/transcriptions',
      model: env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
      audioModel: env.OPENAI_AUDIO_MODEL?.trim() || 'gpt-4o-mini-transcribe',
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
    throw new Error('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: string[] = [];

  for (const provider of providers) {
    if (opts.externalSignal?.aborted) {
      throw new DOMException('Client disconnected', 'AbortError');
    }

    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 12000);
    const { signal, cleanup } = combineSignals(opts.externalSignal, timeoutSignal);

    try {
      const fullMessages: ChatTurnMessage[] = [
        ...(opts.systemInstruction
          ? [{ role: 'system' as const, content: opts.systemInstruction }]
          : []),
        ...opts.messages,
      ];

      const res = await fetchFn(provider.chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        signal,
        body: JSON.stringify({
          model: provider.model,
          messages: fullMessages,
          temperature: 0.3,
          ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
          ...(opts.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`${provider.label} HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const text = (data.choices?.[0]?.message?.content || '').trim();
      if (!text) {
        throw new Error(`${provider.label} returned empty response`);
      }

      return {
        text,
        modelUsed: `${provider.id}/${provider.model}`,
        providerId: provider.id,
      };
    } catch (err) {
      if (opts.externalSignal?.aborted) {
        throw err;
      }
      errors.push(err instanceof Error ? err.message : String(err));
    } finally {
      cleanup();
    }
  }

  throw new Error(errors.join(' | ') || 'Fallback providers failed.');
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
    throw new Error('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: string[] = [];

  for (const provider of providers) {
    if (opts.externalSignal?.aborted) {
      throw new DOMException('Client disconnected', 'AbortError');
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      opts.firstTokenTimeoutMs ?? 9000
    );
    const { signal, cleanup } = combineSignals(opts.externalSignal, timeoutController.signal);

    try {
      const res = await fetchFn(provider.chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        signal,
        body: JSON.stringify({
          model: provider.model,
          messages: [
            { role: 'system', content: opts.systemInstruction },
            { role: 'user', content: opts.prompt },
          ],
          temperature: 0.3,
          stream: true,
          ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
        }),
      });

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`${provider.label} stream HTTP ${res.status}: ${errBody.slice(0, 200)}`);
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
        throw new Error(`${provider.label} opened empty SSE stream`);
      }

      return {
        modelUsed: `${provider.id}/${provider.model}`,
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
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  throw new Error(errors.join(' | ') || 'All fallback streams failed.');
}

export async function transcribeWithFallbackProviders(opts: {
  audioBase64: string;
  mimeType: string;
  providers?: OpenAiCompatibleProvider[];
  fetchImpl?: typeof fetch;
}): Promise<{ transcript: string; modelUsed: string }> {
  const providers = opts.providers ?? getConfiguredFallbackProviders();
  if (providers.length === 0) {
    throw new Error('No Groq or OpenAI fallback API key configured.');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const errors: string[] = [];

  const ext = opts.mimeType.includes('mp4')
    ? 'mp4'
    : opts.mimeType.includes('wav')
    ? 'wav'
    : opts.mimeType.includes('mpeg') || opts.mimeType.includes('mp3')
    ? 'mp3'
    : 'webm';
  const rawBuffer = Buffer.from(opts.audioBase64, 'base64');

  for (const provider of providers) {
    try {
      const form = new FormData();
      form.append('file', new Blob([rawBuffer], { type: opts.mimeType }), `audio.${ext}`);
      form.append('model', provider.audioModel);

      const res = await fetchFn(provider.audioUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
        },
        signal: AbortSignal.timeout(20000),
        body: form,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`${provider.label} audio HTTP ${res.status}: ${errBody.slice(0, 160)}`);
      }
      const data = (await res.json()) as { text?: string };
      return {
        transcript: (data.text || '').trim(),
        modelUsed: `${provider.id}/${provider.audioModel}`,
      };
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  throw new Error(errors.join(' | ') || 'Fallback transcription failed.');
}
