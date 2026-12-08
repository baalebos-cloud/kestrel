import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cosineSimilarity,
  formatGroundedDatasetPromptBlock,
  l2Normalize,
  retrieveTopDatasetEntries,
  runRetrievalBenchmark,
  type BenchmarkCase,
} from './hybridRetrieval.ts';
import { sanitizeDatasetEntry } from './personalDataset.ts';

function buildBenchmarkVault() {
  return [
    sanitizeDatasetEntry({
      id: 'star-latency',
      entryType: 'star',
      category: 'behavioral',
      title: 'Telemetry Pipeline Latency Reduction',
      companyOrProject: 'Horizon Cloud',
      question: 'Tell me about a time you solved a difficult performance bottleneck.',
      situation: 'Telemetry pipeline processed 45k events/sec with 420ms p99 latency.',
      task: 'Bring p99 below 120ms without event loss.',
      action: 'Profiled Postgres lock contention and added Redis write-through + Kafka backpressure.',
      result: 'Cut p99 from 420ms to 95ms and reduced DB CPU 38%.',
      pinnedFacts: ['45k events/sec', 'p99 420ms -> 95ms', '38% DB CPU drop'],
      tags: ['Kafka', 'Redis', 'Postgres', 'Latency'],
      triggerPrompts: ['Tell me about a hard production bottleneck', 'How did you cut p99 latency?'],
      embedding: l2Normalize([0.92, 0.15, 0.05, 0.08]),
    }),
    sanitizeDatasetEntry({
      id: 'qa-idempotency',
      entryType: 'qa',
      category: 'system_design',
      title: 'Idempotent Payment Orchestration',
      companyOrProject: 'Meridian Pay',
      question: 'How do you design idempotent payment APIs against retries?',
      answer:
        'Used UUID idempotency keys in PostgreSQL with unique constraints and row locks across 4 payment processors.',
      pinnedFacts: ['4 payment processors', '0 duplicate charges', '+3.4% conversion'],
      tags: ['Payments', 'Idempotency', 'PostgreSQL', 'Retries'],
      triggerPrompts: ['How do you prevent double charges during retries?'],
      embedding: l2Normalize([0.1, 0.95, 0.08, 0.04]),
    }),
    sanitizeDatasetEntry({
      id: 'star-conflict',
      entryType: 'star',
      category: 'behavioral',
      title: 'Resolving Architecture Disagreement with Product Lead',
      companyOrProject: 'Meridian Pay',
      question: 'Tell me about a time you disagreed with a teammate or stakeholder.',
      situation: 'Product wanted synchronous fraud checks inside checkout that risked 600ms lag.',
      task: 'Keep checkout fast while meeting compliance fraud gates.',
      action: 'Built a 2-hour shadow benchmark showing async risk scoring for low-risk tiers.',
      result: 'Preserved sub-150ms checkout and caught 99.4% fraud alerts.',
      pinnedFacts: ['Sub-150ms checkout', '99.4% fraud detection'],
      tags: ['Conflict', 'Stakeholder Alignment', 'Leadership'],
      triggerPrompts: ['Tell me about a disagreement with product or leadership'],
      embedding: l2Normalize([0.05, 0.1, 0.94, 0.12]),
    }),
    sanitizeDatasetEntry({
      id: 'qa-rag-evals',
      entryType: 'qa',
      category: 'technical',
      title: 'Evaluating Hybrid RAG Retrieval Quality',
      companyOrProject: 'Kestrel R&D',
      question: 'How do you evaluate and prevent hallucinations in RAG pipelines?',
      answer:
        'Combine hybrid dense embeddings + BM25 lexical matching and audit grounding with Recall@3 and rubric judges.',
      pinnedFacts: ['Hybrid embeddings + BM25', 'Recall@3 benchmark'],
      tags: ['RAG', 'Embeddings', 'BM25', 'Evaluation'],
      triggerPrompts: ['How do you measure RAG accuracy?'],
      embedding: l2Normalize([0.04, 0.08, 0.1, 0.96]),
    }),
  ];
}

test('cosineSimilarity handles normalized vectors cleanly', () => {
  const a = l2Normalize([1, 2, 3]);
  const b = l2Normalize([1, 2, 3]);
  const c = l2Normalize([-1, -2, -3]);
  assert.ok(cosineSimilarity(a, b) > 0.999);
  assert.equal(cosineSimilarity(a, c), 0);
});

test('retrieveTopDatasetEntries fuses semantic embeddings with BM25 lexical precision', () => {
  const entries = buildBenchmarkVault();
  const matches = retrieveTopDatasetEntries({
    query: 'How did you handle retries and idempotency across payment processors?',
    queryEmbedding: l2Normalize([0.12, 0.91, 0.08, 0.05]),
    categoryHint: 'system_design',
    entries,
    topK: 2,
  });

  assert.equal(matches.length, 2);
  assert.equal(matches[0].entry.id, 'qa-idempotency');
  assert.ok(matches[0].citation.matchedTerms.includes('retries') || matches[0].citation.matchedTerms.includes('payment'));

  const promptBlock = formatGroundedDatasetPromptBlock(matches);
  assert.ok(promptBlock.includes('Meridian Pay'));
  assert.ok(promptBlock.includes('0 duplicate charges'));
});

test('runRetrievalBenchmark meets >= 90% Recall@3 target on curated personal prompts', () => {
  const entries = buildBenchmarkVault();
  const cases: BenchmarkCase[] = [
    {
      query: 'Tell me about a challenging performance optimization you owned',
      expectedEntryId: 'star-latency',
      categoryHint: 'behavioral',
      queryEmbedding: l2Normalize([0.89, 0.12, 0.1, 0.05]),
    },
    {
      query: 'How do you prevent double billing on flaky webhooks?',
      expectedEntryId: 'qa-idempotency',
      categoryHint: 'system_design',
      queryEmbedding: l2Normalize([0.08, 0.9, 0.08, 0.05]),
    },
    {
      query: 'Describe a time you pushed back on a stakeholder timeline or scope',
      expectedEntryId: 'star-conflict',
      categoryHint: 'behavioral',
      queryEmbedding: l2Normalize([0.06, 0.1, 0.91, 0.1]),
    },
    {
      query: 'How do you stop LLM hallucinations and score retrieval accuracy?',
      expectedEntryId: 'qa-rag-evals',
      categoryHint: 'technical',
      queryEmbedding: l2Normalize([0.05, 0.08, 0.1, 0.92]),
    },
  ];

  const report = runRetrievalBenchmark(entries, cases);
  assert.equal(report.totalCases, 4);
  assert.ok(report.recallAt3 >= 0.9, `Expected Recall@3 >= 0.90, got ${report.recallAt3}`);
  assert.ok(report.recallAt1 >= 0.9, `Expected Recall@1 >= 0.90, got ${report.recallAt1}`);
});
