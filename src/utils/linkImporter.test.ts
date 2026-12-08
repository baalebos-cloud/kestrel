import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractReadableHtmlText,
  isSafePublicUrl,
  mergeProfileWithImportedLinks,
  normalizeUrlInput,
  parseGitHubUrl,
  parseUrlList,
} from './linkImporter.ts';
import type { ResumeProfile } from '../types.ts';

test('normalizeUrlInput and isSafePublicUrl allow public links and block private SSRF targets', () => {
  assert.equal(normalizeUrlInput('github.com/baalebos-cloud/'), 'https://github.com/baalebos-cloud');
  assert.equal(normalizeUrlInput('https://portfolio.baalebo.xyz'), 'https://portfolio.baalebo.xyz');
  assert.equal(normalizeUrlInput('ftp://example.com'), null);

  assert.equal(isSafePublicUrl('https://github.com/baalebos-cloud'), true);
  assert.equal(isSafePublicUrl('https://portfolio.baalebo.xyz'), true);

  assert.equal(isSafePublicUrl('http://localhost:3000'), false);
  assert.equal(isSafePublicUrl('http://127.0.0.1:8080'), false);
  assert.equal(isSafePublicUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafePublicUrl('http://10.0.0.5'), false);
  assert.equal(isSafePublicUrl('http://192.168.1.10'), false);
  assert.equal(isSafePublicUrl('http://[::1]:3000'), false);
  assert.equal(isSafePublicUrl('http://internal.service.local'), false);
});

test('parseUrlList splits and deduplicates comma and newline separated links', () => {
  const list = parseUrlList(
    'https://github.com/baalebos-cloud,\nportfolio.baalebo.xyz\nhttps://github.com/baalebos-cloud'
  );
  assert.deepEqual(list, [
    'https://github.com/baalebos-cloud',
    'https://portfolio.baalebo.xyz',
  ]);
});

test('parseGitHubUrl distinguishes profiles, repositories, and reserved GitHub routes', () => {
  assert.deepEqual(parseGitHubUrl('https://github.com/baalebos-cloud'), {
    kind: 'user',
    owner: 'baalebos-cloud',
  });
  assert.deepEqual(parseGitHubUrl('https://github.com/baalebos-cloud/kestrel.git'), {
    kind: 'repo',
    owner: 'baalebos-cloud',
    repo: 'kestrel',
  });
  assert.equal(parseGitHubUrl('https://github.com/explore'), null);
  assert.equal(parseGitHubUrl('https://portfolio.baalebo.xyz'), null);
});

test('extractReadableHtmlText strips scripts and preserves title, meta description, and text', () => {
  const html = `<!DOCTYPE html><html><head>
    <title>Oluwadare Tobi | Cloud &amp; MLOps</title>
    <meta name="description" content="AWS Certified Cloud Engineer">
    <style>body { color: red; }</style>
  </head><body>
    <script>window.__INIT__ = { secret: 1 };</script>
    <h1>Projects</h1><p>Built TownScribe &amp; Debugmate.</p>
  </body></html>`;
  const text = extractReadableHtmlText(html);
  assert.match(text, /Oluwadare Tobi \| Cloud & MLOps/);
  assert.match(text, /AWS Certified Cloud Engineer/);
  assert.match(text, /Built TownScribe & Debugmate\./);
  assert.doesNotMatch(text, /__INIT__/);
  assert.doesNotMatch(text, /color: red/);
});

test('mergeProfileWithImportedLinks preserves existing resume text and replaces imported block idempotently', () => {
  const existing: ResumeProfile = {
    id: 'resume-1',
    fullName: 'Oluwadare Tobi',
    targetRole: 'Cloud Engineer',
    yearsExperience: '4 years',
    rawText: 'Uploaded Resume Text\n- Designed serverless AWS pipelines.',
    summary: 'AWS & MLOps Engineer.',
    coreSkills: ['AWS', 'Terraform'],
    projects: [{ name: 'Serverless ETL', impact: 'Cut batch cost by 35%', techStack: ['AWS'] }],
    updatedAt: 1000,
  };

  const mergedOnce = mergeProfileWithImportedLinks(
    existing,
    {
      fullName: 'Oluwadare Tobi Jayeola',
      targetRole: 'Cloud, DevOps & MLOps Engineer',
      summary: 'Imported summary',
      coreSkills: ['aws', 'Docker', 'Python'],
      projects: [
        { name: 'Serverless ETL', impact: 'Different copy', techStack: ['Python'] },
        { name: 'Debugmate', impact: 'AI debugging CLI tool', techStack: ['TypeScript', 'LLM'] },
      ],
      highlightsText: 'GitHub repos: townscribe, liveness-auth, Ekiti30Digital',
    },
    {
      githubUrl: 'https://github.com/baalebos-cloud',
      portfolioUrl: 'https://portfolio.baalebo.xyz',
      sourceLinks: ['https://github.com/baalebos-cloud', 'https://portfolio.baalebo.xyz'],
    }
  );

  assert.equal(mergedOnce.fullName, 'Oluwadare Tobi');
  assert.equal(mergedOnce.summary, 'AWS & MLOps Engineer.');
  assert.deepEqual(mergedOnce.coreSkills, ['AWS', 'Terraform', 'Docker', 'Python']);
  assert.equal(mergedOnce.projects.length, 2);
  assert.deepEqual(mergedOnce.projects[0].techStack, ['AWS', 'Python']);
  assert.equal(mergedOnce.githubUrl, 'https://github.com/baalebos-cloud');
  assert.match(mergedOnce.rawText, /Uploaded Resume Text/);
  assert.match(mergedOnce.rawText, /GitHub repos: townscribe/);

  // Re-importing should replace the imported context block instead of duplicating it
  const mergedTwice = mergeProfileWithImportedLinks(
    mergedOnce,
    {
      coreSkills: ['Kubernetes'],
      projects: [],
      highlightsText: 'Updated GitHub context v2',
    },
    {
      githubUrl: 'https://github.com/baalebos-cloud',
      portfolioUrl: 'https://portfolio.baalebo.xyz',
    }
  );

  const startCount = mergedTwice.rawText.split('--- GitHub & Portfolio Context ---').length - 1;
  assert.equal(startCount, 1);
  assert.match(mergedTwice.rawText, /Updated GitHub context v2/);
  assert.doesNotMatch(mergedTwice.rawText, /GitHub repos: townscribe/);
  assert.match(mergedTwice.rawText, /Uploaded Resume Text/);
});

test('mergeProfileWithImportedLinks retains more than 12 imported repositories up to 36', () => {
  const manyProjects = Array.from({ length: 20 }, (_, i) => ({
    name: `repo-${i + 1}`,
    impact: `Public project ${i + 1}`,
    techStack: ['TypeScript'],
  }));
  const merged = mergeProfileWithImportedLinks(
    null,
    {
      fullName: 'Builder',
      projects: manyProjects,
      coreSkills: ['TypeScript'],
      highlightsText: '20 repos',
    },
    { githubUrl: 'https://github.com/builder' }
  );
  assert.equal(merged.projects.length, 20);
});
