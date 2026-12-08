import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearFallbackModelCaches,
  completeWithOpenAiCompatibleFallback,
  filterAndRankChatModels,
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  streamWithOpenAiCompatibleFallback,
  transcribeWithFallbackProviders,
} from './llmFallback.ts';
import { DelimitedStreamParser, META_MARKER } from './streamDelimiter.ts';

describe('llmFallback', () => {
  beforeEach(() => {
    clearFallbackModelCaches();
  });

  it('orders Groq ahead of OpenAI when both keys are configured', () => {
    const providers = getConfiguredFallbackProviders({
      GROQ_API_KEY: 'gsk_test',
      OPENAI_API_KEY: 'sk_test',
    });
    assert.deepEqual(
      providers.map((p) => p.id),
      ['groq', 'openai']
    );
    assert.equal(providers[0].model, 'llama-3.3-70b-versatile');
    assert.equal(providers[1].model, 'gpt-4o-mini');
  });

  it('respects custom GROQ_MODEL and OPENAI_MODEL overrides', () => {
    const providers = getConfiguredFallbackProviders({
      GROQ_API_KEY: 'gsk_test',
      GROQ_MODEL: 'llama-3.1-8b-instant',
      OPENAI_API_KEY: 'sk_test',
      OPENAI_MODEL: 'gpt-4.1-mini',
    });
    assert.equal(providers[0].model, 'llama-3.1-8b-instant');
    assert.equal(providers[1].model, 'gpt-4.1-mini');
  });

  it('filters out whisper, tts, and guard models when ranking discovered chat models', () => {
    const ranked = filterAndRankChatModels('groq', [
      { id: 'whisper-large-v3-turbo', active: true },
      { id: 'meta-llama/llama-guard-4-12b', active: true },
      { id: 'openai/gpt-oss-safeguard-20b', active: true },
      { id: 'playai-tts', active: true },
      { id: 'llama-3.1-8b-instant', active: true },
      { id: 'openai/gpt-oss-120b', active: true },
      { id: 'deprecated-inactive', active: false },
    ]);
    assert.deepEqual(ranked, ['llama-3.1-8b-instant', 'openai/gpt-oss-120b']);
  });

  it('does not trigger fallback on client abort but does on transient/provider errors', () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    assert.equal(shouldTriggerProviderFallback(abortErr), false);
    assert.equal(shouldTriggerProviderFallback(new Error('Client disconnected')), false);
    assert.equal(shouldTriggerProviderFallback(new Error('503 UNAVAILABLE')), true);
  });

  it('falls back from Groq to OpenAI when Groq returns HTTP 429', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('groq.com')) {
        return new Response('rate limit', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"answer":"ok"}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await completeWithOpenAiCompatibleFallback({
      messages: [{ role: 'user', content: 'Explain tuple vs list' }],
      jsonMode: true,
      providers: getConfiguredFallbackProviders({
        GROQ_API_KEY: 'gsk_test',
        OPENAI_API_KEY: 'sk_test',
      }),
      fetchImpl: mockFetch,
    });

    assert.equal(res.providerId, 'openai');
    assert.equal(res.modelUsed, 'openai/gpt-4o-mini');
    assert.equal(res.text, '{"answer":"ok"}');
    assert.equal(calledUrls.length, 2);
  });

  it('auto-discovers accessible Groq model when llama-3.3-70b-versatile is inaccessible', async () => {
    const triedModels: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'whisper-large-v3-turbo', active: true },
              { id: 'llama-3.1-8b-instant', active: true },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      triedModels.push(String(body.model));
      if (body.model === 'llama-3.3-70b-versatile') {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'The model `llama-3.3-70b-versatile` does not exist or you do not have access to it.',
              code: 'model_not_found',
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const encoder = new TextEncoder();
      const sseBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"Tuples are immutable sequences."}}]}\n\ndata: [DONE]\n\n'
            )
          );
          controller.close();
        },
      });
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const providers = getConfiguredFallbackProviders({ GROQ_API_KEY: 'gsk_discovery_test' });
    const stream = await streamWithOpenAiCompatibleFallback({
      systemInstruction: 'Concise teleprompter',
      prompt: 'tuple vs list',
      providers,
      fetchImpl: mockFetch,
    });

    assert.equal(stream.modelUsed, 'groq/llama-3.1-8b-instant');
    assert.equal(stream.firstDelta, 'Tuples are immutable sequences.');
    assert.deepEqual(triedModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);

    // Second call uses the cached working model immediately without re-trying 70b-versatile
    triedModels.length = 0;
    const second = await streamWithOpenAiCompatibleFallback({
      systemInstruction: 'Concise teleprompter',
      prompt: 'process vs thread',
      providers,
      fetchImpl: mockFetch,
    });
    assert.equal(second.modelUsed, 'groq/llama-3.1-8b-instant');
    assert.deepEqual(triedModels, ['llama-3.1-8b-instant']);
  });

  it('streams OpenAI-compatible SSE chunks cleanly through DelimitedStreamParser', async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"Lists are mutable "}}]}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            `data: {"choices":[{"delta":{"content":"while tuples are immutable.\\n${META_MARKER}\\n{\\"keyBullets\\":[\\"Ordered collections\\"]}"}}]}\n\ndata: [DONE]\n\n`
          )
        );
        controller.close();
      },
    });

    const mockFetch: typeof fetch = async () =>
      new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

    const stream = await streamWithOpenAiCompatibleFallback({
      systemInstruction: 'Concise teleprompter',
      prompt: 'tuple vs list',
      providers: getConfiguredFallbackProviders({ GROQ_API_KEY: 'gsk_test' }),
      fetchImpl: mockFetch,
    });

    assert.equal(stream.providerId, 'groq');
    const parser = new DelimitedStreamParser(META_MARKER);
    let spoken = parser.push(stream.firstDelta);
    for await (const delta of stream.rest) {
      spoken += parser.push(delta);
    }
    const tail = parser.finish();
    spoken += tail.remainingSpoken;

    assert.equal(spoken.trim(), 'Lists are mutable while tuples are immutable.');
    assert.deepEqual(JSON.parse(tail.rawMeta), { keyBullets: ['Ordered collections'] });
  });

  it('falls back audio transcription from Groq Whisper to OpenAI transcribe', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const form = init?.body as FormData;
      const model = String(form.get('model') || '');
      calledModels.push(model);
      if (model.includes('whisper')) {
        return new Response('busy', { status: 503 });
      }
      return new Response(JSON.stringify({ text: 'Walk me through your system design.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const out = await transcribeWithFallbackProviders({
      audioBase64: Buffer.from('fake-audio').toString('base64'),
      mimeType: 'audio/webm',
      providers: getConfiguredFallbackProviders({
        GROQ_API_KEY: 'gsk_test',
        OPENAI_API_KEY: 'sk_test',
      }),
      fetchImpl: mockFetch,
    });

    assert.deepEqual(calledModels, ['whisper-large-v3-turbo', 'gpt-4o-mini-transcribe']);
    assert.equal(out.transcript, 'Walk me through your system design.');
    assert.equal(out.modelUsed, 'openai/gpt-4o-mini-transcribe');
  });

  it('switches Groq audio model from whisper-large-v3-turbo to whisper-large-v3 on 404', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const form = init?.body as FormData;
      const model = String(form.get('model') || '');
      calledModels.push(model);
      if (model === 'whisper-large-v3-turbo') {
        return new Response('model not found', { status: 404 });
      }
      return new Response(JSON.stringify({ text: 'Tell me about caching.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const out = await transcribeWithFallbackProviders({
      audioBase64: Buffer.from('fake-audio').toString('base64'),
      mimeType: 'audio/webm',
      providers: getConfiguredFallbackProviders({ GROQ_API_KEY: 'gsk_test' }),
      fetchImpl: mockFetch,
    });

    assert.deepEqual(calledModels, ['whisper-large-v3-turbo', 'whisper-large-v3']);
    assert.equal(out.modelUsed, 'groq/whisper-large-v3');
    assert.equal(out.transcript, 'Tell me about caching.');
  });

  it('auto-detects sk-or- keys as OpenRouter and skips them for audio transcription', async () => {
    const providers = getConfiguredFallbackProviders({
      GROQ_API_KEY: 'gsk_test',
      OPENAI_API_KEY: 'sk-or-v1-example-key-78c2',
    });

    assert.deepEqual(
      providers.map((p) => ({ id: p.id, label: p.label, chatUrl: p.chatUrl })),
      [
        {
          id: 'groq',
          label: 'Groq',
          chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
        },
        {
          id: 'openrouter',
          label: 'OpenRouter',
          chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
        },
      ]
    );
    assert.equal(providers[1].audioUrl, '');

    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response('rate limit', { status: 429 });
    };

    await assert.rejects(
      () =>
        transcribeWithFallbackProviders({
          audioBase64: Buffer.from('fake-audio').toString('base64'),
          mimeType: 'audio/webm',
          providers,
          fetchImpl: mockFetch,
        }),
      /Groq audio HTTP 429/
    );
    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0].includes('groq.com'));
  });

  it('retries Groq without response_format on 400 json_validate_failed and strips <think> tags', async () => {
    const requests: Array<{ model?: string; hasResponseFormat: boolean }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'llama-3.1-8b-instant', active: true }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const body = JSON.parse(String(init?.body || '{}')) as {
        model?: string;
        response_format?: unknown;
      };
      requests.push({
        model: body.model,
        hasResponseFormat: Boolean(body.response_format),
      });

      if (body.model === 'llama-3.3-70b-versatile') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'The model `llama-3.3-70b-versatile` does not exist.',
              code: 'model_not_found',
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (body.response_format) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Failed to validate JSON. Please adjust your prompt.",
              type: 'invalid_request_error',
              code: 'json_validate_failed',
              failed_generation: '',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '<think>reasoning step</think>{"fullName":"Ada Lovelace"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await completeWithOpenAiCompatibleFallback({
      messages: [{ role: 'user', content: 'Extract profile' }],
      jsonMode: true,
      providers: getConfiguredFallbackProviders({ GROQ_API_KEY: 'gsk_test' }),
      fetchImpl: mockFetch,
    });

    assert.equal(res.modelUsed, 'groq/llama-3.1-8b-instant');
    assert.equal(res.text, '{"fullName":"Ada Lovelace"}');
    assert.deepEqual(requests, [
      { model: 'llama-3.3-70b-versatile', hasResponseFormat: true },
      { model: 'llama-3.1-8b-instant', hasResponseFormat: true },
      { model: 'llama-3.1-8b-instant', hasResponseFormat: false },
    ]);
  });

  it('falls back to free OpenRouter models on HTTP 402 insufficient credits', async () => {
    const triedModels: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'openrouter/free' }, { id: 'openai/gpt-4o-mini' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      triedModels.push(String(body.model));
      if (body.model === 'openai/gpt-4o-mini') {
        return new Response(
          JSON.stringify({ error: { message: 'Insufficient credits.' } }),
          { status: 402, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"summary":"Ready"}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await completeWithOpenAiCompatibleFallback({
      messages: [{ role: 'user', content: 'Summarize' }],
      jsonMode: true,
      providers: getConfiguredFallbackProviders({
        OPENAI_API_KEY: 'sk-or-v1-example-key-78c2',
      }),
      fetchImpl: mockFetch,
    });

    assert.equal(res.providerId, 'openrouter');
    assert.equal(res.modelUsed, 'openrouter/openrouter/free');
    assert.equal(res.text, '{"summary":"Ready"}');
    assert.deepEqual(triedModels, ['openai/gpt-4o-mini', 'openrouter/free']);
  });
});
