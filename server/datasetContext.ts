import express from 'express';
import { isSampleDatasetEntry, sanitizeDatasetEntry } from '../src/utils/personalDataset.ts';
import {
  formatGroundedDatasetPromptBlock,
  retrieveTopDatasetEntries,
  type RetrievedDatasetMatch,
} from '../src/utils/hybridRetrieval.ts';
import { principalKey } from './rateLimiter.ts';
import { DatasetContextCache } from './datasetCache.ts';
import {
  EMPTY_DATASET_FINGERPRINT,
  isDatasetFingerprint,
  MAX_SYNCED_DATASET_ENTRIES,
} from '../src/utils/datasetFingerprint.ts';
import type { DatasetCitation, PersonalDatasetEntry, QuestionCategory } from '../src/types.ts';
import { embedQueryFastForRetrieval } from './llm/gemini.ts';

export async function retrieveDatasetContextForPrompt(opts: {
  question: string;
  categoryHint?: QuestionCategory;
  /** Already-sanitised entries (from the dataset cache or sanitiseDatasetPayload). */
  entries: PersonalDatasetEntry[];
  hasCandidateResume?: boolean;
  topK?: number;
}): Promise<{
  matches: RetrievedDatasetMatch[];
  citations: DatasetCitation[];
  promptBlock: string;
}> {
  const allEntries = opts.entries;
  if (allEntries.length === 0) {
    return { matches: [], citations: [], promptBlock: '' };
  }

  const nonSampleEntries = allEntries.filter((e) => !isSampleDatasetEntry(e));
  const safeEntries =
    opts.hasCandidateResume || nonSampleEntries.length > 0 ? nonSampleEntries : allEntries;

  if (safeEntries.length === 0) {
    return { matches: [], citations: [], promptBlock: '' };
  }

  const isIntroPrompt =
    /\b(tell me (?:more )?about yourself|introduce yourself|walk me through your (?:background|resume|experience)|your background)\b/i.test(
      opts.question
    );

  const queryEmbedding = await embedQueryFastForRetrieval(opts.question, safeEntries);
  const matches = retrieveTopDatasetEntries({
    query: opts.question,
    queryEmbedding,
    categoryHint: opts.categoryHint,
    entries: safeEntries,
    topK: opts.topK ?? 4,
    minScore: isIntroPrompt ? 0.28 : 0.22,
  });

  return {
    matches,
    citations: matches.map((m) => m.citation),
    promptBlock: formatGroundedDatasetPromptBlock(matches),
  };
}

export const MAX_DATASET_ENTRIES = MAX_SYNCED_DATASET_ENTRIES;

export function sanitiseDatasetPayload(raw: unknown): PersonalDatasetEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_DATASET_ENTRIES)
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => sanitizeDatasetEntry(item));
}

export const datasetCache = new DatasetContextCache({
  maxBytes: (Number.parseInt(process.env.DATASET_CACHE_MAX_MB || '', 10) || 256) * 1024 * 1024,
});
setInterval(() => datasetCache.sweep(), 10 * 60_000).unref();

export const DATASET_RESYNC_RESPONSE = {
  error: 'Personal dataset context needs to be re-synced.',
  code: 'DATASET_RESYNC_REQUIRED',
} as const;

/**
 * Resolves the dataset for an AI request. Clients send `datasetFingerprint`
 * (cached copy) or, for backward compatibility, the full `datasetEntries`.
 * Returns null when the fingerprint is not cached here: respond 409 so the
 * client re-uploads once and retries.
 */
export function resolveRequestDataset(
  req: express.Request,
  body: { datasetEntries?: unknown; datasetFingerprint?: unknown }
): PersonalDatasetEntry[] | null {
  if (Array.isArray(body.datasetEntries)) {
    return sanitiseDatasetPayload(body.datasetEntries);
  }
  const fingerprint = body.datasetFingerprint;
  if (!isDatasetFingerprint(fingerprint) || fingerprint === EMPTY_DATASET_FINGERPRINT) {
    return [];
  }
  return datasetCache.get(principalKey(req), fingerprint) ?? null;
}
