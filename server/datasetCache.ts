/**
 * Per-user cache of the sanitised personal dataset, so live answer and chat
 * requests carry only a fingerprint instead of the full dataset with
 * embeddings (up to ~1.9 MB per question before this cache existed).
 *
 * Bounded by total approximate bytes (LRU eviction) and idle TTL. When the
 * service runs multiple instances, a request that lands on an instance without
 * the entry gets a 409 and the client re-uploads once; enable session affinity
 * on Cloud Run to keep misses rare.
 */
import type { PersonalDatasetEntry } from '../src/types.ts';

interface CachedDataset {
  fingerprint: string;
  entries: PersonalDatasetEntry[];
  bytes: number;
  lastAccess: number;
}

export interface DatasetCacheOptions {
  maxBytes?: number;
  idleTtlMs?: number;
}

/** Rough in-memory size: strings at 2 bytes/char, numbers at 8 bytes. */
export function estimateEntriesBytes(entries: readonly PersonalDatasetEntry[]): number {
  let total = 0;
  for (const e of entries) {
    total += 256; // object + fixed fields overhead
    for (const value of Object.values(e)) {
      if (typeof value === 'string') total += value.length * 2;
      else if (Array.isArray(value)) {
        for (const item of value) total += typeof item === 'string' ? item.length * 2 + 16 : 8;
      }
    }
  }
  return total;
}

export class DatasetContextCache {
  private readonly items = new Map<string, CachedDataset>();
  private totalBytes = 0;
  private readonly maxBytes: number;
  private readonly idleTtlMs: number;

  constructor(options: DatasetCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
    this.idleTtlMs = options.idleTtlMs ?? 6 * 60 * 60_000;
  }

  put(principal: string, fingerprint: string, entries: PersonalDatasetEntry[], now = Date.now()): void {
    this.delete(principal);
    const bytes = estimateEntriesBytes(entries);
    if (bytes > this.maxBytes) return;
    this.items.set(principal, { fingerprint, entries, bytes, lastAccess: now });
    this.totalBytes += bytes;
    this.evict();
  }

  /** Returns the entries only when the cached fingerprint matches. */
  get(principal: string, fingerprint: string, now = Date.now()): PersonalDatasetEntry[] | undefined {
    const item = this.items.get(principal);
    if (!item) return undefined;
    if (now - item.lastAccess > this.idleTtlMs) {
      this.delete(principal);
      return undefined;
    }
    if (item.fingerprint !== fingerprint) return undefined;
    item.lastAccess = now;
    // Refresh LRU position.
    this.items.delete(principal);
    this.items.set(principal, item);
    return item.entries;
  }

  delete(principal: string): void {
    const item = this.items.get(principal);
    if (!item) return;
    this.totalBytes -= item.bytes;
    this.items.delete(principal);
  }

  sweep(now = Date.now()): void {
    for (const [key, item] of this.items) {
      if (now - item.lastAccess > this.idleTtlMs) this.delete(key);
    }
  }

  get size(): number {
    return this.items.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private evict(): void {
    while (this.totalBytes > this.maxBytes && this.items.size > 0) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }
}
