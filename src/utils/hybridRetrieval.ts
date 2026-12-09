import type {
  DatasetCitation,
  PersonalDatasetEntry,
  QuestionCategory,
} from '../types.ts';
import { buildEntrySearchableText, tokenizeLexical } from './personalDataset.ts';

export interface RetrievedDatasetMatch {
  entry: PersonalDatasetEntry;
  score: number;
  semanticScore: number;
  lexicalScore: number;
  citation: DatasetCitation;
}

export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  if (sumSq <= 1e-12) return vec.map(() => 0);
  const norm = Math.sqrt(sumSq);
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA <= 1e-12 || magB <= 1e-12) return 0;
  const raw = dot / (Math.sqrt(magA) * Math.sqrt(magB));
  // Clamp cosine into [0, 1] for fusion stability
  return Math.max(0, Math.min(1, raw));
}

export function computeBm25Scores(
  queryTokens: string[],
  docs: Array<{ id: string; tokens: string[] }>
): Map<string, { score: number; matchedTerms: string[] }> {
  const result = new Map<string, { score: number; matchedTerms: string[] }>();
  if (queryTokens.length === 0 || docs.length === 0) {
    return result;
  }

  const N = docs.length;
  const k1 = 1.5;
  const b = 0.75;

  let totalLen = 0;
  const termCountsPerDoc = docs.map((d) => {
    totalLen += d.tokens.length;
    const freq = new Map<string, number>();
    for (const t of d.tokens) {
      freq.set(t, (freq.get(t) || 0) + 1);
    }
    return { id: d.id, len: d.tokens.length, freq };
  });

  const avgdl = Math.max(1, totalLen / N);
  const docFreq = new Map<string, number>();
  for (const qt of queryTokens) {
    let df = 0;
    for (const doc of termCountsPerDoc) {
      if (doc.freq.has(qt)) df++;
    }
    docFreq.set(qt, df);
  }

  let maxRawScore = 0;
  const rawEntries: Array<{ id: string; raw: number; matchedTerms: string[] }> = [];

  for (const doc of termCountsPerDoc) {
    let raw = 0;
    const matchedTerms: string[] = [];
    for (const qt of queryTokens) {
      const tf = doc.freq.get(qt) || 0;
      if (tf === 0) continue;
      matchedTerms.push(qt);
      const df = docFreq.get(qt) || 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const denom = tf + k1 * (1 - b + b * (doc.len / avgdl));
      raw += idf * ((tf * (k1 + 1)) / denom);
    }
    if (raw > maxRawScore) maxRawScore = raw;
    rawEntries.push({ id: doc.id, raw, matchedTerms });
  }

  for (const item of rawEntries) {
    const normalized = maxRawScore > 0 ? item.raw / maxRawScore : 0;
    result.set(item.id, { score: normalized, matchedTerms: item.matchedTerms });
  }
  return result;
}

export function retrieveTopDatasetEntries(opts: {
  query: string;
  queryEmbedding?: number[] | null;
  categoryHint?: QuestionCategory;
  entries: PersonalDatasetEntry[];
  topK?: number;
  minScore?: number;
}): RetrievedDatasetMatch[] {
  const {
    query,
    queryEmbedding,
    categoryHint,
    entries,
    topK = 4,
    minScore = 0.08,
  } = opts;

  if (!entries || entries.length === 0 || !query.trim()) {
    return [];
  }

  const queryTokens = tokenizeLexical(query, 32);
  const qLower = query.toLowerCase();

  const docs = entries.map((e) => ({
    id: e.id,
    tokens:
      e.lexicalTokens && e.lexicalTokens.length > 0
        ? e.lexicalTokens
        : tokenizeLexical(buildEntrySearchableText(e), 48),
  }));

  const bm25Map = computeBm25Scores(queryTokens, docs);
  const hasQueryVector = Boolean(queryEmbedding && queryEmbedding.length > 0);
  const anyEntryHasVector =
    hasQueryVector && entries.some((e) => e.embedding && e.embedding.length > 0);

  const scored: RetrievedDatasetMatch[] = [];

  for (const entry of entries) {
    const bm25 = bm25Map.get(entry.id) || { score: 0, matchedTerms: [] };
    const hasEntryVector = Boolean(
      anyEntryHasVector && entry.embedding && entry.embedding.length > 0
    );
    const semanticScore =
      hasEntryVector && queryEmbedding ? cosineSimilarity(queryEmbedding, entry.embedding!) : 0;

    // Trigger prompt / exact title phrase match boost
    const triggerMatch = [...entry.triggerPrompts, entry.question, entry.title].some((tp) => {
      const cleanTp = tp.trim().toLowerCase();
      if (!cleanTp || cleanTp.length < 8) return false;
      const tpTokens = tokenizeLexical(cleanTp, 12);
      if (tpTokens.length === 0) return false;
      const hitCount = tpTokens.filter((t) => qLower.includes(t)).length;
      return hitCount / tpTokens.length >= 0.65;
    });

    const categoryBoost = categoryHint && entry.category === categoryHint ? 1 : 0;
    const baseScore = hasEntryVector
      ? 0.6 * semanticScore + 0.3 * bm25.score + 0.1 * categoryBoost
      : 0.85 * bm25.score + 0.15 * categoryBoost;

    const triggerBoost = triggerMatch ? 0.12 : 0;
    const weight = Math.min(2.0, Math.max(0.5, entry.priorityWeight || 1.0));
    const weightMultiplier = 0.85 + 0.15 * weight;

    const totalScore = Math.min(1, Number(((baseScore + triggerBoost) * weightMultiplier).toFixed(4)));
    if (totalScore < minScore) continue;

    scored.push({
      entry,
      score: totalScore,
      semanticScore: Number(semanticScore.toFixed(4)),
      lexicalScore: Number(bm25.score.toFixed(4)),
      citation: {
        entryId: entry.id,
        title: entry.title,
        entryType: entry.entryType,
        score: totalScore,
        matchedTerms: bm25.matchedTerms.slice(0, 5),
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

export function formatGroundedDatasetPromptBlock(matches: RetrievedDatasetMatch[]): string {
  if (!matches || matches.length === 0) return '';

  const blocks = matches.map((m, idx) => {
    const e = m.entry;
    const header = `[Entry ${idx + 1} | ${e.entryType.toUpperCase()} | ${e.title}${
      e.companyOrProject ? ` (${e.companyOrProject})` : ''
    } | Relevance ${(m.score * 100).toFixed(0)}%]`;
    const facts =
      e.pinnedFacts.length > 0 ? `Pinned Facts (preserve verbatim): ${e.pinnedFacts.join('; ')}` : '';

    if (e.entryType === 'star') {
      return [
        header,
        e.question ? `Sample Question: ${e.question}` : '',
        e.situation ? `Situation: ${e.situation}` : '',
        e.task ? `Task: ${e.task}` : '',
        e.action ? `Action: ${e.action}` : '',
        e.result ? `Result: ${e.result}` : '',
        e.answer ? `Preferred Spoken Summary: ${e.answer}` : '',
        facts,
      ]
        .filter(Boolean)
        .join('\n');
    }

    return [
      header,
      e.question ? `Canonical Question: ${e.question}` : '',
      e.answer ? `Canonical Personal Answer: ${e.answer}` : '',
      facts,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return [
    'PERSONAL GROUND TRUTH DATASET (TOP RETRIEVED MATCHES FOR THIS USER):',
    ...blocks,
    'Strict Grounding Rule: Anchor your first-person answer in the matching entries and exact Pinned Facts above when relevant. Never invent different employer names, numbers, or metrics that contradict these records.',
  ].join('\n\n');
}

export interface BenchmarkCase {
  query: string;
  expectedEntryId: string;
  categoryHint?: QuestionCategory;
  queryEmbedding?: number[];
}

export interface BenchmarkReport {
  totalCases: number;
  recallAt1: number;
  recallAt3: number;
  meanReciprocalRank: number;
  misses: Array<{ query: string; expectedEntryId: string; topIds: string[] }>;
}

export function runRetrievalBenchmark(
  entries: PersonalDatasetEntry[],
  cases: BenchmarkCase[]
): BenchmarkReport {
  if (cases.length === 0) {
    return { totalCases: 0, recallAt1: 0, recallAt3: 0, meanReciprocalRank: 0, misses: [] };
  }
  let hit1 = 0;
  let hit3 = 0;
  let mrrSum = 0;
  const misses: Array<{ query: string; expectedEntryId: string; topIds: string[] }> = [];

  for (const tc of cases) {
    const matches = retrieveTopDatasetEntries({
      query: tc.query,
      queryEmbedding: tc.queryEmbedding,
      categoryHint: tc.categoryHint,
      entries,
      topK: 5,
      minScore: 0.01,
    });
    const ids = matches.map((m) => m.entry.id);
    const rankIdx = ids.indexOf(tc.expectedEntryId);
    if (rankIdx === 0) hit1++;
    if (rankIdx >= 0 && rankIdx < 3) hit3++;
    else misses.push({ query: tc.query, expectedEntryId: tc.expectedEntryId, topIds: ids.slice(0, 3) });

    if (rankIdx >= 0) {
      mrrSum += 1 / (rankIdx + 1);
    }
  }

  return {
    totalCases: cases.length,
    recallAt1: Number((hit1 / cases.length).toFixed(4)),
    recallAt3: Number((hit3 / cases.length).toFixed(4)),
    meanReciprocalRank: Number((mrrSum / cases.length).toFixed(4)),
    misses,
  };
}
