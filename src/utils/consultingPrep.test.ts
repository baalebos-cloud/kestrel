import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildConsultingContextBlock,
  getQuickPromptsForEngagement,
  resolveCoachingCategory,
} from './consultingPrep.ts';
import type { ConsultingBrief } from '../types.ts';

const sampleBrief: ConsultingBrief = {
  id: 'brief-1',
  clientTopic: 'AI Inference Infrastructure Providers',
  targetCompanies: 'Prime Intellect, Applied Compute, Tinker',
  hourlyRate: '$300/hr',
  rawBrief: 'Looking to speak with experts familiar with Prime Intellect, Applied Compute, and Tinker.',
  advisorSummary: 'Focus on inference latency, decentralized compute trade-offs, and cloud MLOps.',
  prepTalkingPoints: [
    'Compare decentralized vs managed GPU SLA guarantees',
    'Discuss cold-start and token-per-dollar trade-offs',
  ],
  recommendedRateRange: '$250-$400/hr',
  replyDraft: 'Hi, happy to connect for 10 minutes...',
  updatedAt: 1000,
};

test('resolveCoachingCategory routes consulting market/rate questions to advisory and infra to system_design', () => {
  assert.equal(
    resolveCoachingCategory(
      'auto',
      'How do Prime Intellect and Tinker compare on pricing and reliability?',
      'consulting'
    ),
    'advisory'
  );
  assert.equal(
    resolveCoachingCategory(
      'auto',
      'How should we architect our GPU inference cluster for sub-200ms p99 latency?',
      'consulting'
    ),
    'system_design'
  );
  assert.equal(
    resolveCoachingCategory(
      'auto',
      'Tell me about a time you resolved a production outage',
      'interview'
    ),
    'behavioral'
  );
});

test('buildConsultingContextBlock includes topic, companies, rate, and NDA compliance note', () => {
  const block = buildConsultingContextBlock(sampleBrief);
  assert.match(block, /AI Inference Infrastructure Providers/);
  assert.match(block, /Prime Intellect, Applied Compute, Tinker/);
  assert.match(block, /\$300\/hr/);
  assert.match(block, /never disclose confidential/i);
});

test('getQuickPromptsForEngagement dynamically reflects target companies in consulting mode', () => {
  const prompts = getQuickPromptsForEngagement('consulting', sampleBrief);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0].question, /Prime Intellect, Applied Compute, Tinker/);

  const interviewPrompts = getQuickPromptsForEngagement('interview', sampleBrief);
  assert.match(interviewPrompts[0].label, /LRU Cache/);
});
