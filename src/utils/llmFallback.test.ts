import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  completeWithOpenAiCompatibleFallback,
  getConfiguredFallbackProviders,
  shouldTriggerProviderFallback,
  streamWithOpenAiCompatibleFallback,
  transcribeWithFallbackProviders,
} from './llmFallback.ts';
import { DelimitedStreamParser, META_MARKER } from './streamDelimiter.ts';

describe('llmFallback', () => {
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
});
