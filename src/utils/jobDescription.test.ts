import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildJobDescriptionContextBlock,
  computeResumeJobOverlap,
} from './jobDescription.ts';

test('buildJobDescriptionContextBlock includes role, company, must-have skills, and tailoring rule', () => {
  const block = buildJobDescriptionContextBlock({
    jobTitle: 'Staff Infrastructure Engineer',
    companyName: 'Vercel',
    mustHaveSkills: ['TypeScript', 'Kubernetes', 'Go', 'Distributed Systems'],
    keyResponsibilities: ['Scale edge routing clusters', 'Reduce p99 cold start latency'],
    focusSummary: 'Emphasize edge compute reliability and telemetry pipelines.',
    rawText: 'Build global low-latency edge compute infrastructure.',
  });

  assert.match(block, /Target Role: Staff Infrastructure Engineer/);
  assert.match(block, /Target Company: Vercel/);
  assert.match(block, /TypeScript, Kubernetes, Go/);
  assert.match(block, /Scale edge routing clusters/);
  assert.match(block, /Tailoring Rule:/);
});

test('buildJobDescriptionContextBlock returns empty string when empty', () => {
  assert.equal(buildJobDescriptionContextBlock(null), '');
  assert.equal(buildJobDescriptionContextBlock({}), '');
});

test('computeResumeJobOverlap identifies matched skills and gaps accurately', () => {
  const overlap = computeResumeJobOverlap(
    {
      coreSkills: ['TypeScript', 'React', 'Kubernetes', 'PostgreSQL'],
      summary: 'Built Go microservices and Redis caching pipelines.',
      rawText: 'Docker and AWS production deployments.',
    },
    {
      mustHaveSkills: ['TypeScript', 'Kubernetes', 'Redis', 'Rust', 'Terraform'],
    }
  );

  assert.deepEqual(overlap.matchedSkills, ['TypeScript', 'Kubernetes', 'Redis']);
  assert.deepEqual(overlap.gapSkills, ['Rust', 'Terraform']);
  assert.equal(overlap.overlapPercent, 60);
});
