import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOfflineCoachingAnswer,
  exportSessionToMarkdown,
  filterSessions,
} from './offlineVault.ts';
import type { ResumeProfile, SavedSession } from '../types';

const sampleResume: ResumeProfile = {
  id: 'res-1',
  fullName: 'Jordan Vance',
  targetRole: 'Staff Backend Engineer',
  yearsExperience: '8 years',
  rawText: 'Built low-latency payment pipelines...',
  summary: 'Staff Backend Engineer specializing in distributed payment systems.',
  coreSkills: ['Go', 'TypeScript', 'Kafka', 'PostgreSQL'],
  projects: [
    {
      name: 'LedgerCore',
      impact: 'Cut p99 settlement latency by 42% at 15k TPS',
      techStack: ['Go', 'Kafka', 'PostgreSQL'],
    },
  ],
  updatedAt: 1000,
};

const sampleSession: SavedSession = {
  id: 'sess-1',
  title: 'Stripe Architecture Loop',
  company: 'Stripe',
  role: 'Staff Engineer',
  createdAt: 1000,
  updatedAt: 2000,
  transcript: [
    {
      id: 't1',
      timestamp: 1500,
      speaker: 'interviewer',
      text: 'How do you guarantee idempotency in payment APIs?',
      isFinal: true,
    },
  ],
  answers: [
    {
      id: 'a1',
      timestamp: 1600,
      question: 'How do you guarantee idempotency in payment APIs?',
      category: 'system_design',
      spokenAnswer: 'Use a client-generated idempotency key stored atomically.',
      keyBullets: ['Atomic DB lock', 'Replay cached response'],
      coachingTips: ['Mention race conditions'],
      modelUsed: 'gemini-3.1-flash-lite',
      deepThinking: false,
      source: 'live',
    },
  ],
  notes: 'Strong follow-up on retry jitter.',
};

test('filterSessions matches by company, transcript, or answer text', () => {
  assert.equal(filterSessions([sampleSession], 'stripe').length, 1);
  assert.equal(filterSessions([sampleSession], 'idempotency').length, 1);
  assert.equal(filterSessions([sampleSession], 'nonexistent').length, 0);
});

test('exportSessionToMarkdown includes metadata, answers, and transcript', () => {
  const md = exportSessionToMarkdown(sampleSession);
  assert.match(md, /# Stripe Architecture Loop/);
  assert.match(md, /Atomic DB lock/);
  assert.match(md, /Interviewer:/);
});

test('buildOfflineCoachingAnswer matches saved vault Q&A first, then falls back to resume', () => {
  const matched = buildOfflineCoachingAnswer(
    'How do you guarantee idempotency in payment APIs?',
    [sampleSession],
    sampleResume
  );
  assert.equal(matched.source, 'offline');
  assert.match(matched.spokenAnswer, /idempotency key/);

  const behavioral = buildOfflineCoachingAnswer(
    'Tell me about a time you led a critical migration.',
    [],
    sampleResume
  );
  assert.equal(behavioral.category, 'behavioral');
  assert.match(behavioral.spokenAnswer, /LedgerCore/);

  const tupleVsList = buildOfflineCoachingAnswer(
    "what's the difference between tuple and list",
    [],
    sampleResume
  );
  assert.equal(tupleVsList.category, 'technical');
  assert.match(tupleVsList.spokenAnswer, /mutable|immutable/i);
  assert.doesNotMatch(tupleVsList.spokenAnswer, /brute-force|sliding window/i);
  assert.equal(tupleVsList.codeSnippet?.language, 'python');
});
