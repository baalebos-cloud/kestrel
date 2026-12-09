import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRubricAuditInput,
  buildRubricAuditResultFromDecisions,
  computeDeterministicUtilization,
} from './rubricAudit.ts';
import { sanitizeDatasetEntry } from './personalDataset.ts';

test('computeDeterministicUtilization detects verified pinned facts in spoken answer', () => {
  const star = sanitizeDatasetEntry({
    entryType: 'star',
    title: 'Telemetry Pipeline Latency Fix',
    companyOrProject: 'Horizon Cloud',
    pinnedFacts: ['45k events/sec', 'p99 95ms', '38% DB CPU reduction'],
    action: 'Added Redis write-through and Kafka backpressure',
    result: 'Cut p99 latency to 95ms',
  });

  const groundedScore = computeDeterministicUtilization(
    'At Horizon Cloud, we scaled to 45k events/sec and cut p99 to 95ms with a 38% DB CPU reduction.',
    [star]
  );
  assert.ok(groundedScore >= 75, `Expected >= 75% utilization, got ${groundedScore}`);

  const genericScore = computeDeterministicUtilization(
    'Usually engineers just scale up vertical hardware and add generic load balancers.',
    [star]
  );
  assert.equal(genericScore, 0);
});

test('buildRubricAuditResultFromDecisions surfaces reground alert when grounding fails', () => {
  const star = sanitizeDatasetEntry({
    entryType: 'star',
    title: 'Telemetry Pipeline',
    companyOrProject: 'Horizon Cloud',
    pinnedFacts: ['45k events/sec', '95ms p99'],
    action: 'Added Redis',
    result: 'Faster latency',
  });

  const auditInput = buildRubricAuditInput({
    question: 'Tell me about a scaling bottleneck',
    category: 'behavioral',
    spokenAnswer: 'I worked at FakeCorp handling 10 million requests.',
    matchedEntries: [star],
  });
  assert.equal(auditInput.length, 2);

  const result = buildRubricAuditResultFromDecisions({
    answers: {
      grounding_passed: { type: 'noul', noul: 0.18, confidence: 0.82 },
      grounding_score: { type: 'score', score: 0.6, confidence: 0.88 },
      question_directness: { type: 'score', score: 2.2, confidence: 0.8 },
      rigor_depth: { type: 'score', score: 1.9, confidence: 0.78 },
      teleprompter_fit: { type: 'score', score: 2.6, confidence: 0.85 },
    },
    spokenAnswer: 'I worked at FakeCorp handling 10 million requests.',
    matchedEntries: [star],
  });

  assert.equal(result.groundingPassed, false);
  assert.equal(result.needsReground, true);
  assert.equal(result.status, 'complete');
});

test('buildRubricAuditInput includes candidateProfile ground truth when provided', () => {
  const auditInput = buildRubricAuditInput({
    question: 'Tell me about yourself',
    category: 'behavioral',
    spokenAnswer: 'I am a Cloud Engineer specializing in AWS and Terraform.',
    resumeSummary: 'Cloud Engineer building Kubernetes and Terraform automation.',
    candidateProfile: {
      fullName: 'Baalebos',
      targetRole: 'Cloud Engineer',
      coreSkills: ['AWS', 'Terraform', 'Kubernetes'],
      projectNames: ['TownScribe'],
    },
  });

  assert.equal(auditInput.length, 2);
  const groundTruth = JSON.parse(auditInput[1].text) as {
    candidateGroundTruth: {
      candidateProfile?: { targetRole?: string; projectNames?: string[] };
    };
  };
  assert.equal(groundTruth.candidateGroundTruth.candidateProfile?.targetRole, 'Cloud Engineer');
  assert.deepEqual(groundTruth.candidateGroundTruth.candidateProfile?.projectNames, ['TownScribe']);
});

