import { DatasetContextRequestSchema, DatasetEmbedRequestSchema } from '../../src/shared/apiSchemas.ts';
import { validateBody } from '../validate.ts';
import { safeTrimmedString } from '../../src/utils/profileSanitizer.ts';
import {
  buildEntrySearchableText,
  sanitizeDatasetEntry,
} from '../../src/utils/personalDataset.ts';
import { principalKey } from '../rateLimiter.ts';
import {
  EMPTY_DATASET_FINGERPRINT,
  isDatasetFingerprint,
} from '../../src/utils/datasetFingerprint.ts';
import type { Express } from 'express';
import { embedTextsWithGemini, hasGeminiKey } from '../llm/gemini.ts';
import { toClientError } from '../errors.ts';
import {
  MAX_DATASET_ENTRIES,
  sanitiseDatasetPayload,
  datasetCache,
} from '../datasetContext.ts';

export function registerDatasetRoutes(app: Express): void {
  // Personal dataset context sync: uploaded once per change, then referenced by
  // fingerprint from answer/chat requests instead of re-sent with every question.
  app.put('/api/dataset/context', validateBody(DatasetContextRequestSchema), (req, res) => {
    const { fingerprint, entries } = (req.body || {}) as {
      fingerprint?: unknown;
      entries?: unknown;
    };
    if (!isDatasetFingerprint(fingerprint) || !Array.isArray(entries)) {
      res.status(400).json({ error: 'A dataset fingerprint and entries array are required.' });
      return;
    }
    if (entries.length > MAX_DATASET_ENTRIES) {
      res.status(413).json({ error: `At most ${MAX_DATASET_ENTRIES} dataset entries can be synced.` });
      return;
    }
    const principal = principalKey(req);
    if (fingerprint === EMPTY_DATASET_FINGERPRINT || entries.length === 0) {
      datasetCache.delete(principal);
      res.json({ fingerprint: EMPTY_DATASET_FINGERPRINT, count: 0 });
      return;
    }
    const sanitised = sanitiseDatasetPayload(entries);
    datasetCache.put(principal, fingerprint, sanitised);
    res.json({ fingerprint, count: sanitised.length });
  });

  // 0. Personal Dataset Batch Vectorization via gemini-embedding-2
  app.post('/api/dataset/embed', validateBody(DatasetEmbedRequestSchema), async (req, res) => {
    try {
      const { entries } = req.body as {
        entries?: Array<{ id?: string; text?: string } | Record<string, unknown>>;
      };
      if (!Array.isArray(entries) || entries.length === 0) {
        res.status(400).json({ error: 'At least one dataset entry is required for indexing.' });
        return;
      }
      if (!hasGeminiKey()) {
        res.status(503).json({ error: 'GEMINI_API_KEY is required for Gemini Embedding-2 indexing.' });
        return;
      }

      const capped = entries.slice(0, 40);
      const ids: string[] = [];
      const texts: string[] = [];
      for (const item of capped) {
        const id = safeTrimmedString((item as { id?: unknown }).id) || `ds-${ids.length}`;
        const directText = safeTrimmedString((item as { text?: unknown }).text);
        const searchText =
          directText || buildEntrySearchableText(sanitizeDatasetEntry(item as Record<string, unknown>));
        ids.push(id);
        texts.push(searchText || id);
      }

      const { vectors, modelUsed } = await embedTextsWithGemini(texts, 8000);
      res.json({
        vectors: ids.map((id, idx) => ({
          id,
          embedding: vectors[idx] || [],
          modelUsed,
        })),
        modelUsed,
      });
    } catch (err) {
      const { status, code, message } = toClientError(err, '/api/dataset/embed');
      res.status(status).json({ error: message, code });
    }
  });
}
