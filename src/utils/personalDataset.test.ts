import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEntryReadiness,
  exportDatasetToCsv,
  exportDatasetToJson,
  parseDatasetCsv,
  parseDatasetImport,
  parseDatasetJson,
  parseDatasetMarkdown,
  sanitizeDatasetEntry,
} from './personalDataset.ts';

test('sanitizeDatasetEntry handles malformed non-string types safely without throwing', () => {
  const entry = sanitizeDatasetEntry({
    id: 'bad id with spaces!!',
    type: 'star',
    title: 12345 as unknown as string,
    situation: ['Array situation'] as unknown as string,
    action: { detail: 'Object action' } as unknown as string,
    result: 'Cut latency by 45%',
    pinnedFacts: ['p99 42ms', 99 as unknown as string],
    tags: 'Kafka',
    priorityWeight: 99,
  });

  assert.equal(entry.entryType, 'star');
  assert.equal(entry.id, 'badidwithspaces');
  assert.equal(entry.priorityWeight, 2.0);
  assert.ok(entry.lexicalTokens && entry.lexicalTokens.length > 0);
});

test('parseDatasetCsv parses quoted multiline Q&A and STAR rows', () => {
  const csv = [
    'entry_type,category,title,question,answer,situation,task,action,result,company_or_project,pinned_facts,tags,priority_weight',
    'qa,technical,"Tuple vs List","What is the difference between a tuple and a list?","Lists are mutable; tuples are immutable and hashable.",,,,,"Python Core","O(1) append; Hashable keys","Python; Data Structures",1.2',
    'star,behavioral,"Cache Stampede Fix","Tell me about a production incident you resolved.",,"Traffic spiked 8x during launch","Prevent DB collapse","Added singleflight deduplication and jittered TTL","Cut DB load 72% in 15 mins","Edge API","8x spike; 72% DB drop","Redis; Go",1.5',
  ].join('\n');

  const parsed = parseDatasetCsv(csv);
  assert.equal(parsed.warnings.length, 0);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].entryType, 'qa');
  assert.deepEqual(parsed.entries[0].tags, ['Python', 'Data Structures']);
  assert.equal(parsed.entries[1].entryType, 'star');
  assert.equal(parsed.entries[1].companyOrProject, 'Edge API');
  assert.equal(parsed.entries[1].priorityWeight, 1.5);
});

test('parseDatasetMarkdown parses Q&A and STAR sections cleanly', () => {
  const md = `## Idempotent Payments Architecture
Category: system_design
Company: Meridian Pay
Question: How do you guarantee idempotent payment writes?
Answer: We used Postgres unique constraints keyed by client UUID plus an atomic state machine across 4 processors, eliminating duplicate charges.
Metrics: 4 processors; 0 duplicate charges
Tags: Postgres, Payments

## Mentoring a Struggling Teammate
Category: behavioral
Situation: A junior engineer missed two sprint deliverables on our billing pipeline.
Task: Get the release back on track without burnout.
Action: Paired daily for 30 minutes and split tickets into smaller vertical slices.
Result: Shipped 2 days ahead of schedule with zero production bugs.
`;

  const res = parseDatasetMarkdown(md);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].entryType, 'qa');
  assert.equal(res.entries[1].entryType, 'star');
  assert.equal(res.entries[1].category, 'behavioral');
});

test('JSON and CSV round-trip exports preserve structured fields', () => {
  const sample = sanitizeDatasetEntry({
    entryType: 'qa',
    category: 'technical',
    title: 'RAG vs Fine-Tuning',
    question: 'When should you pick RAG over fine-tuning?',
    answer: 'Use RAG for fresh citations and tenant isolation; fine-tune for format or tone.',
    pinnedFacts: ['Fresh citations', 'Tenant isolation'],
    tags: ['RAG', 'LLM'],
  });

  const jsonRoundTrip = parseDatasetJson(exportDatasetToJson([sample]));
  assert.equal(jsonRoundTrip.entries.length, 1);
  assert.equal(jsonRoundTrip.entries[0].title, 'RAG vs Fine-Tuning');

  const csvRoundTrip = parseDatasetImport(exportDatasetToCsv([sample]), 'csv');
  assert.equal(csvRoundTrip.entries.length, 1);
  assert.deepEqual(csvRoundTrip.entries[0].pinnedFacts, ['Fresh citations', 'Tenant isolation']);
});

test('computeEntryReadiness flags missing metrics cleanly', () => {
  const weakStar = sanitizeDatasetEntry({
    entryType: 'star',
    title: 'Migration Story',
    situation: 'Legacy service was slow',
    task: 'Improve it',
    action: 'Refactored code',
    result: 'It got faster',
  });
  const report = computeEntryReadiness(weakStar);
  assert.equal(report.ready, false);
  assert.ok(report.warnings.length >= 1);
});
