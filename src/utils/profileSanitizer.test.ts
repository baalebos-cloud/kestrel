import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
  sanitizeConsultingBrief,
  sanitizeJobDescriptionProfile,
  sanitizeResumeProfile,
} from './profileSanitizer.ts';

test('profileSanitizer', async (t) => {
  await t.test('safeTrimmedString coerces numbers, arrays, and objects without throwing on .trim()', () => {
    assert.equal(safeTrimmedString('  Alice  '), 'Alice');
    assert.equal(safeTrimmedString(6), '6');
    assert.equal(safeTrimmedString(['Go', 'Python']), 'Go, Python');
    assert.equal(safeTrimmedString({ name: '  Telemetry  ' }), 'Telemetry');
    assert.equal(safeTrimmedString(null, 'Fallback'), 'Fallback');
  });

  await t.test('normalizeStringList flattens mixed LLM skill objects cleanly', () => {
    const out = normalizeStringList([
      ' TypeScript ',
      { name: 'Go' },
      { category: 'Cloud', skills: ['AWS', 'Kubernetes'] },
      null,
      42,
      'typescript',
    ]);
    assert.deepEqual(out, ['TypeScript', 'Go', 'AWS', 'Kubernetes', '42']);
  });

  await t.test('normalizeResumeProjects handles malformed project entries safely', () => {
    const projects = normalizeResumeProjects([
      'Standalone Legacy App',
      { title: 'TelemetryMesh', description: ['Cut p99 45%'], technologies: 'Go, Kafka, Redis' },
      { impact: 'missing name ignored' },
      null,
    ]);
    assert.equal(projects.length, 2);
    assert.equal(projects[0].name, 'Standalone Legacy App');
    assert.equal(projects[1].name, 'TelemetryMesh');
    assert.equal(projects[1].impact, 'Cut p99 45%');
    assert.deepEqual(projects[1].techStack, ['Go', 'Kafka', 'Redis']);
  });

  await t.test('sanitizeResumeProfile, sanitizeJobDescriptionProfile, sanitizeConsultingBrief handle non-string fields', () => {
    const resume = sanitizeResumeProfile({
      fullName: { name: 'Jordan Rivera' },
      yearsExperience: 6,
      coreSkills: [{ name: 'Kubernetes' }, { items: ['Terraform', 'AWS'] }],
      projects: [{ name: 'EdgeProxy', impact: 99, techStack: 'Rust, Envoy' }],
    });
    assert.equal(resume.fullName, 'Jordan Rivera');
    assert.equal(resume.yearsExperience, '6');
    assert.deepEqual(resume.coreSkills, ['Kubernetes', 'Terraform', 'AWS']);
    assert.equal(resume.projects[0].impact, '99');

    const jd = sanitizeJobDescriptionProfile({
      jobTitle: ['Staff Engineer'],
      mustHaveSkills: [{ name: 'Go' }, 'gRPC'],
      keyResponsibilities: [{ text: 'Scale ingestion' }],
    });
    assert.equal(jd.jobTitle, 'Staff Engineer');
    assert.deepEqual(jd.mustHaveSkills, ['Go', 'gRPC']);
    assert.deepEqual(jd.keyResponsibilities, ['Scale ingestion']);

    const brief = sanitizeConsultingBrief({
      clientTopic: 123,
      prepTalkingPoints: [{ label: 'Unit economics' }],
    });
    assert.equal(brief.clientTopic, '123');
    assert.deepEqual(brief.prepTalkingPoints, ['Unit economics']);
  });
});
