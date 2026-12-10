import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PersonalDatasetEntry } from '../types.ts';
import { createDatasetSyncClient, DATASET_RESYNC_CODE } from './datasetSync.ts';
import {
  compactEmbedding,
  EMPTY_DATASET_FINGERPRINT,
  fingerprintDataset,
  isDatasetFingerprint,
  MAX_SYNCED_DATASET_ENTRIES,
} from './datasetFingerprint.ts';

function entry(id: string, updatedAt = 1, embedding?: number[]): PersonalDatasetEntry {
  return {
    id,
    entryType: 'qa',
    category: 'technical',
    title: `Title ${id}`,
    question: 'q',
    answer: 'a',
    situation: '',
    task: '',
    action: '',
    result: '',
    companyOrProject: '',
    pinnedFacts: [],
    tags: [],
    triggerPrompts: [],
    priorityWeight: 1,
    embedding,
    createdAt: 1,
    updatedAt,
  };
}

describe('fingerprintDataset', () => {
  it('is order-independent and changes on edit, add, remove and re-embed', () => {
    const a = entry('a', 1);
    const b = entry('b', 1);
    const base = fingerprintDataset([a, b]);
    assert.equal(fingerprintDataset([b, a]), base);
    assert.notEqual(fingerprintDataset([a, entry('b', 2)]), base);
    assert.notEqual(fingerprintDataset([a, b, entry('c')]), base);
    assert.notEqual(fingerprintDataset([a]), base);
    assert.notEqual(fingerprintDataset([a, entry('b', 1, [0.1, 0.2])]), base);
    assert.equal(isDatasetFingerprint(base), true);
  });

  it('uses a sentinel for empty datasets', () => {
    assert.equal(fingerprintDataset([]), EMPTY_DATASET_FINGERPRINT);
    assert.equal(isDatasetFingerprint(EMPTY_DATASET_FINGERPRINT), true);
    assert.equal(isDatasetFingerprint('../../etc/passwd'), false);
  });

  it('compacts embeddings without materially changing them', () => {
    const v = [0.123456789, -0.987654321];
    assert.deepEqual(compactEmbedding(v), [0.12346, -0.98765]);
    assert.equal(compactEmbedding([]), undefined);
  });
});

describe('createDatasetSyncClient', () => {
  function harness(responses: Array<{ status: number; body: unknown }>) {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method || 'GET',
        body: JSON.parse(String(init?.body || '{}')),
      });
      const next = url === '/api/dataset/context' ? { status: 200, body: {} } : responses.shift()!;
      return new Response(JSON.stringify(next.body), { status: next.status });
    };
    const client = createDatasetSyncClient({ fetchFn, getHeaders: async (h = {}) => h });
    return { client, calls };
  }

  it('uploads once, then sends only the fingerprint on subsequent requests', async () => {
    const { client, calls } = harness([
      { status: 200, body: { ok: 1 } },
      { status: 200, body: { ok: 2 } },
    ]);
    const data = [entry('a', 1, [0.1234567])];
    await client.postWithDataset('/api/interview/chat', { message: 'hi' }, data);
    await client.postWithDataset('/api/interview/chat', { message: 'again' }, data);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['PUT /api/dataset/context', 'POST /api/interview/chat', 'POST /api/interview/chat']
    );
    const upload = calls[0].body as { entries: PersonalDatasetEntry[] };
    assert.deepEqual(upload.entries[0].embedding, [0.12346]);
    assert.equal(calls[1].body.datasetFingerprint, fingerprintDataset(data));
    assert.equal('datasetEntries' in calls[1].body, false);
  });

  it('syncs at most the server retrieval limit so large vaults are not rejected', async () => {
    const { client, calls } = harness([{ status: 200, body: { ok: 1 } }]);
    const data = Array.from({ length: MAX_SYNCED_DATASET_ENTRIES + 50 }, (_, i) => entry(`e${i}`));
    await client.postWithDataset('/api/interview/answer', { question: 'q' }, data);

    const upload = calls[0].body as { entries: PersonalDatasetEntry[]; fingerprint: string };
    assert.equal(upload.entries.length, MAX_SYNCED_DATASET_ENTRIES);
    const bounded = data.slice(0, MAX_SYNCED_DATASET_ENTRIES);
    assert.equal(upload.fingerprint, fingerprintDataset(bounded));
    assert.equal(calls[1].body.datasetFingerprint, fingerprintDataset(bounded));
  });

  it('re-uploads once and retries when the server cache misses', async () => {
    const { client, calls } = harness([
      { status: 409, body: { code: DATASET_RESYNC_CODE } },
      { status: 200, body: { reply: 'ok' } },
    ]);
    const res = await client.postWithDataset('/api/interview/chat', {}, [entry('a')]);
    assert.equal(res.status, 200);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        'PUT /api/dataset/context',
        'POST /api/interview/chat',
        'PUT /api/dataset/context',
        'POST /api/interview/chat',
      ]
    );
  });

  it('does not retry unrelated 409s and skips upload for empty datasets', async () => {
    const { client, calls } = harness([{ status: 409, body: { error: 'conflict' } }]);
    const res = await client.postWithDataset('/api/interview/chat', {}, []);
    assert.equal(res.status, 409);
    assert.deepEqual(calls.map((c) => c.url), ['/api/interview/chat']);
    assert.equal(calls[0].body.datasetFingerprint, EMPTY_DATASET_FINGERPRINT);
  });
});
