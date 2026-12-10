import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectCompletedQuestion,
  inferQuestionCategory,
  isBackchannelOrNoise,
  normalizeCoachingAnswer,
  safeParseJson,
} from './questionDetector.ts';

test('filters short backchannels and filler phrases', () => {
  assert.equal(isBackchannelOrNoise('okay'), true);
  assert.equal(isBackchannelOrNoise('Makes sense.'), true);
  assert.equal(
    isBackchannelOrNoise('How would you design a distributed rate limiter?'),
    false
  );
});

test('categorizes technical, behavioral, and system design questions accurately', () => {
  assert.equal(
    inferQuestionCategory('Tell me about a time you resolved a conflict with a teammate.'),
    'behavioral'
  );
  assert.equal(
    inferQuestionCategory('How would you design a scalable real-time notification system?'),
    'system_design'
  );
  assert.equal(
    inferQuestionCategory('Implement an LRU cache with O(1) get and put operations.'),
    'technical'
  );
});

test('detectCompletedQuestion ignores already answered questions and captures new ones', () => {
  const chunks = [
    'Great, thanks for sharing.',
    'How would you design a URL shortener for 100 million daily active users?',
  ];
  const detected = detectCompletedQuestion(chunks, []);
  assert.equal(
    detected,
    'How would you design a URL shortener for 100 million daily active users?'
  );

  // Duplicate check should return null
  const duplicate = detectCompletedQuestion(chunks, [
    'How would you design a URL shortener for 100 million daily active users',
  ]);
  assert.equal(duplicate, null);

  // Spoken question starting with conversational filler without a question mark
  const spoken = detectCompletedQuestion(
    ['Okay, so walk us through how you would debug a slow database query in production'],
    []
  );
  assert.equal(
    spoken,
    'Okay, so walk us through how you would debug a slow database query in production'
  );
});

test('safeParseJson handles markdown fenced JSON cleanly', () => {
  const parsed = safeParseJson<{ spokenAnswer: string }>(
    '```json\n{"spokenAnswer": "Start with assumptions."}\n```'
  );
  assert.equal(parsed?.spokenAnswer, 'Start with assumptions.');
});

test('normalizeCoachingAnswer fills defaults safely', () => {
  const ans = normalizeCoachingAnswer(
    {
      spokenAnswer: 'Use consistent hashing.',
      keyBullets: ['Minimize key movement', 'Virtual nodes'],
    },
    'Design a distributed cache',
    'gemini-3.1-flash-lite',
    false
  );
  assert.equal(ans.category, 'system_design');
  assert.equal(ans.keyBullets.length, 2);
  assert.equal(ans.modelUsed, 'gemini-3.1-flash-lite');
});
