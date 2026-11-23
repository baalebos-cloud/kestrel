import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DelimitedStreamParser } from './streamDelimiter.ts';

describe('DelimitedStreamParser', () => {
  it('streams spoken text cleanly even when <<<META>>> marker splits across chunks', () => {
    const parser = new DelimitedStreamParser();
    const chunks = [
      'Lists are ',
      'mutable while tuples ',
      'are immutable.\n<<<ME',
      'TA>>>\n{"keyBullets":["Lists mutate","Tuples hashable"]}',
    ];

    let spoken = '';
    for (const c of chunks) {
      spoken += parser.push(c);
    }
    const { remainingSpoken, rawMeta } = parser.finish();
    spoken += remainingSpoken;

    assert.equal(spoken, 'Lists are mutable while tuples are immutable.');
    assert.equal(rawMeta, '{"keyBullets":["Lists mutate","Tuples hashable"]}');
  });

  it('flushes all spoken prose if model omits the metadata marker', () => {
    const parser = new DelimitedStreamParser();
    let spoken = '';
    spoken += parser.push('Use tuples for fixed ');
    spoken += parser.push('records and dict keys.');
    const { remainingSpoken, rawMeta } = parser.finish();
    spoken += remainingSpoken;

    assert.equal(spoken, 'Use tuples for fixed records and dict keys.');
    assert.equal(rawMeta, '');
  });
});
