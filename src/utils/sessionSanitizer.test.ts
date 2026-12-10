import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeCoachingAnswers, sanitizeTranscriptEntries } from './sessionSanitizer.ts';

describe('sanitizeTranscriptEntries', () => {
  it('keeps valid lines and drops malformed ones anywhere in the list', () => {
    const out = sanitizeTranscriptEntries([
      { id: 't1', timestamp: 1, speaker: 'candidate', text: 'hello', isFinal: false },
      'not-a-map',
      { text: 42 },
      null,
      { text: 'last line' },
    ]);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { id: 't1', timestamp: 1, speaker: 'candidate', text: 'hello', isFinal: false });
    assert.equal(out[1].text, 'last line');
    assert.equal(out[1].speaker, 'interviewer');
    assert.ok(out[1].id);
  });
  it('returns [] for non-arrays', () => {
    assert.deepEqual(sanitizeTranscriptEntries({ text: 'x' }), []);
  });
});

describe('sanitizeCoachingAnswers', () => {
  it('requires question and spokenAnswer and normalises list fields', () => {
    const out = sanitizeCoachingAnswers([
      { id: 'a1', question: 'q', spokenAnswer: 's', keyBullets: ['b', 3], coachingTips: 'x', category: 'behavioral' },
      { question: 'missing answer' },
      7,
    ]);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].keyBullets, ['b']);
    assert.deepEqual(out[0].coachingTips, []);
    assert.equal(out[0].category, 'behavioral');
  });
  it('drops malformed optional sections instead of passing them to renderers', () => {
    const [a] = sanitizeCoachingAnswers([
      { question: 'q', spokenAnswer: 's', codeSnippet: 'oops', starBreakdown: { situation: 'x' }, citations: [1, { entryId: 'e' }] },
    ]);
    assert.equal('codeSnippet' in a, false);
    assert.deepEqual(a.starBreakdown, { situation: 'x' });
    assert.deepEqual(a.citations, [{ entryId: 'e' }]);
  });
});
