import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PersonalDatasetEntry } from '../src/types.ts';
import { DatasetContextCache, estimateEntriesBytes } from './datasetCache.ts';

function entries(n: number, textLen = 100): PersonalDatasetEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `e${i}`,
    entryType: 'qa',
    category: 'technical',
    title: 't',
    question: 'q'.repeat(textLen),
    answer: '',
    situation: '',
    task: '',
    action: '',
    result: '',
    companyOrProject: '',
    pinnedFacts: [],
    tags: [],
    triggerPrompts: [],
    priorityWeight: 1,
    embedding: new Array(256).fill(0.1),
    createdAt: 0,
    updatedAt: 0,
  }));
}

describe('DatasetContextCache', () => {
  it('returns entries only for the matching fingerprint', () => {
    const cache = new DatasetContextCache();
    const data = entries(3);
    cache.put('uid:a', 'fp1', data);
    assert.equal(cache.get('uid:a', 'fp1'), data);
    assert.equal(cache.get('uid:a', 'fp2'), undefined);
    assert.equal(cache.get('uid:b', 'fp1'), undefined);
  });

  it('replaces a user’s previous version and keeps byte accounting exact', () => {
    const cache = new DatasetContextCache();
    cache.put('uid:a', 'fp1', entries(5));
    cache.put('uid:a', 'fp2', entries(2));
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, estimateEntriesBytes(entries(2)));
    cache.delete('uid:a');
    assert.equal(cache.bytes, 0);
  });

  it('evicts least-recently-used users past the byte budget', () => {
    const one = estimateEntriesBytes(entries(10));
    const cache = new DatasetContextCache({ maxBytes: one * 2 });
    cache.put('uid:a', 'fp', entries(10), 0);
    cache.put('uid:b', 'fp', entries(10), 1);
    cache.get('uid:a', 'fp', 2); // a is now most recent
    cache.put('uid:c', 'fp', entries(10), 3);
    assert.ok(cache.get('uid:a', 'fp', 4));
    assert.equal(cache.get('uid:b', 'fp', 4), undefined);
    assert.ok(cache.get('uid:c', 'fp', 4));
  });

  it('expires idle entries', () => {
    const cache = new DatasetContextCache({ idleTtlMs: 1000 });
    cache.put('uid:a', 'fp', entries(1), 0);
    assert.ok(cache.get('uid:a', 'fp', 999));
    assert.equal(cache.get('uid:a', 'fp', 2500), undefined);
    assert.equal(cache.size, 0);
  });
});
