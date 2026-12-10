/**
 * Stable identity for a user's personal dataset, used so live answer requests
 * can reference a server-cached copy instead of re-uploading every entry (and
 * its 256-float embedding) on every question.
 *
 * Shared by the browser and the server; must stay dependency-free.
 */

export const EMPTY_DATASET_FINGERPRINT = 'ds0-empty';

/**
 * The server retrieves from at most this many entries, so the client syncs only
 * this many: a larger vault must not turn into a rejected upload.
 */
export const MAX_SYNCED_DATASET_ENTRIES = 250;

export function boundDatasetForSync<T>(entries: readonly T[]): readonly T[] {
  return entries.length > MAX_SYNCED_DATASET_ENTRIES
    ? entries.slice(0, MAX_SYNCED_DATASET_ENTRIES)
    : entries;
}

interface FingerprintableEntry {
  id: string;
  updatedAt?: number;
  embedding?: number[];
}

/** 53-bit FNV-1a style hash (two 32-bit lanes) rendered as base36. */
function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  const hi = (h2 >>> 0) & 0x1fffff; // 21 bits
  return (hi * 0x100000000 + (h1 >>> 0)).toString(36);
}

/**
 * Changes whenever an entry is added, removed, edited (updatedAt) or
 * (re-)embedded. Order-independent.
 */
export function fingerprintDataset(entries: readonly FingerprintableEntry[]): string {
  if (!entries || entries.length === 0) return EMPTY_DATASET_FINGERPRINT;
  const parts = entries
    .map((e) => `${e.id}:${Number(e.updatedAt) || 0}:${e.embedding?.length ?? 0}`)
    .sort();
  return `ds1-${entries.length}-${hashString(parts.join('|'))}`;
}

/**
 * Rounds embedding components for transport. 5 decimals keeps cosine
 * similarity error far below retrieval noise while cutting the JSON size of
 * each 256-dim vector by roughly 60%.
 */
export function compactEmbedding(vector: readonly number[] | undefined): number[] | undefined {
  if (!vector || vector.length === 0) return undefined;
  return vector.map((v) => Math.round(v * 1e5) / 1e5);
}

/** True for strings that look like a fingerprint produced by fingerprintDataset. */
export function isDatasetFingerprint(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value === EMPTY_DATASET_FINGERPRINT || /^ds1-\d{1,5}-[0-9a-z]{1,12}$/.test(value))
  );
}
