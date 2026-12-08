import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractResumeFieldsHeuristically,
  mergeWithHeuristicFallback,
} from './resumeFallbackParser.ts';
import { sanitizeResumeProfile } from './profileSanitizer.ts';

describe('resumeFallbackParser & profileSanitizer', () => {
  it('extracts name, role, skills, summary, and projects from raw resume text', () => {
    const sampleResume = `
Adeola Okafor
Senior Full-Stack & Cloud Engineer
adeola@example.com | github.com/adeola | 6+ years experience

Professional Summary
Senior Full-Stack Engineer building low-latency React, TypeScript, and Node.js applications backed by PostgreSQL, Redis, and AWS microservices.

Technical Skills
Languages & Frameworks: TypeScript, JavaScript, React, Next.js, Node.js, Python, Go
Cloud & Data: PostgreSQL, Redis, Kafka, Docker, Kubernetes, AWS, Terraform

Key Projects
- Kestrel Distributed Telemetry: Reduced p99 ingestion latency by 44% across Kafka and Go worker pools.
- Realtime Billing Ledger: Built idempotent Stripe webhook pipeline using PostgreSQL and Node.js.
`;

    const extracted = extractResumeFieldsHeuristically(sampleResume);
    assert.equal(extracted.fullName, 'Adeola Okafor');
    assert.equal(extracted.targetRole, 'Senior Full-Stack & Cloud Engineer');
    assert.ok(extracted.coreSkills?.includes('TypeScript'));
    assert.ok(extracted.coreSkills?.includes('React'));
    assert.ok(extracted.coreSkills?.includes('PostgreSQL'));
    assert.ok(extracted.coreSkills?.includes('AWS'));
    assert.ok(extracted.summary && extracted.summary.includes('low-latency React'));
    assert.equal(extracted.projects?.length, 2);
    assert.equal(extracted.projects?.[0].name, 'Kestrel Distributed Telemetry');
  });

  it('fills placeholder Candidate/empty fields when LLM JSON returned partial/empty data', () => {
    const emptyLlmSanitized = sanitizeResumeProfile(
      {},
      { rawText: 'Jordan Rivera\nStaff Backend Engineer\nSkills: Python, FastAPI, PostgreSQL, Docker, AWS\nSummary\nBuilt high-throughput backend APIs in Python and PostgreSQL for 8+ years.' }
    );
    assert.equal(emptyLlmSanitized.fullName, 'Candidate');
    assert.equal(emptyLlmSanitized.coreSkills.length, 0);

    const merged = mergeWithHeuristicFallback(
      emptyLlmSanitized,
      emptyLlmSanitized.rawText
    );
    assert.equal(merged.fullName, 'Jordan Rivera');
    assert.equal(merged.targetRole, 'Staff Backend Engineer');
    assert.ok(merged.coreSkills.includes('Python'));
    assert.ok(merged.coreSkills.includes('FastAPI'));
    assert.ok(merged.summary.includes('high-throughput backend APIs'));
  });

  it('unwraps nested { profile: { ... } } and snake_case LLM resume responses', () => {
    const profile = sanitizeResumeProfile({
      profile: {
        full_name: 'Maya Chen',
        target_role: 'Principal ML Systems Engineer',
        years_experience: '7 years',
        professional_summary: 'Architects scalable PyTorch inference pipelines and RAG systems.',
        core_skills: ['Python', 'PyTorch', 'Kubernetes', 'GCP'],
        projects: [{ name: 'Vector Reranker', impact: 'Cut search latency 38%', techStack: ['Python', 'PyTorch'] }],
      },
    });
    assert.equal(profile.fullName, 'Maya Chen');
    assert.equal(profile.targetRole, 'Principal ML Systems Engineer');
    assert.equal(profile.yearsExperience, '7 years');
    assert.equal(profile.summary, 'Architects scalable PyTorch inference pipelines and RAG systems.');
    assert.deepEqual(profile.coreSkills, ['Python', 'PyTorch', 'Kubernetes', 'GCP']);
    assert.equal(profile.projects.length, 1);
  });
});
