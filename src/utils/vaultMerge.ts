/**
 * Local <-> cloud vault reconciliation.
 *
 * Replaces "cloud wins whenever it is non-empty", which silently discarded
 * anything created or edited while offline. Rules:
 *
 *  - Records present on both sides: last write wins by version timestamp
 *    (ties go to the cloud). A newer local copy is queued for upload.
 *  - Cloud-only records: taken.
 *  - Local-only records: kept and uploaded if they changed after the last
 *    successful sync on this device (created/edited offline). Otherwise they
 *    were in the cloud at the last sync and have since been deleted on another
 *    device, so they are dropped. With no recorded sync, nothing is dropped.
 *  - If the cloud query hit its result limit, absence from the cloud proves
 *    nothing, so local-only records are kept (but not uploaded, to avoid
 *    overwriting a newer copy beyond the limit).
 *
 * Pure and dependency-free so it can be unit tested.
 */

/**
 * Result caps of the cloud list queries. Kept here (not in firestoreVault) so the
 * merge can detect truncation without pulling Firestore into the main bundle.
 */
export const CLOUD_QUERY_LIMITS = Object.freeze({
  datasetEntries: 250,
  sessions: 60,
  chatMessages: 80,
});

/** Same normalisation Firestore document ids get, so both sides key identically. */
export function cloudDocKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '');
}

export interface CollectionMergeOptions<T> {
  getId: (item: T) => string;
  /** Last-modified time in ms. */
  getVersion: (item: T) => number;
  /** Client time the previous successful sync started, or null if never synced on this device. */
  lastSyncedAt: number | null;
  /** True when the cloud query returned as many rows as its limit allows. */
  cloudTruncated: boolean;
}

export interface CollectionMergeResult<T> {
  merged: T[];
  /** Local records the cloud is missing or holds an older copy of. */
  toUpload: T[];
  /** Local-only records treated as deleted elsewhere. */
  dropped: T[];
}

export function mergeCollections<T>(
  local: readonly T[],
  cloud: readonly T[],
  opts: CollectionMergeOptions<T>
): CollectionMergeResult<T> {
  const cloudByKey = new Map<string, T>();
  for (const item of cloud) cloudByKey.set(cloudDocKey(opts.getId(item)), item);

  const merged = new Map<string, T>(cloudByKey);
  const toUpload: T[] = [];
  const dropped: T[] = [];
  const seenLocal = new Set<string>();

  for (const item of local) {
    const key = cloudDocKey(opts.getId(item));
    if (!key || seenLocal.has(key)) continue;
    seenLocal.add(key);

    const remote = cloudByKey.get(key);
    if (remote !== undefined) {
      if (opts.getVersion(item) > opts.getVersion(remote)) {
        merged.set(key, item);
        toUpload.push(item);
      }
      continue;
    }

    if (opts.cloudTruncated) {
      merged.set(key, item);
      continue;
    }
    if (opts.lastSyncedAt === null || opts.getVersion(item) > opts.lastSyncedAt) {
      merged.set(key, item);
      toUpload.push(item);
      continue;
    }
    dropped.push(item);
  }

  return { merged: Array.from(merged.values()), toUpload, dropped };
}

export interface SingletonMergeResult<T> {
  value: T | null;
  /** True when the local copy is newer (or the cloud has none) and should be uploaded. */
  upload: boolean;
}

/** Single documents (resume, job description, brief): last write wins, ties to the cloud. */
export function mergeSingleton<T>(
  local: T | null,
  cloud: T | null,
  getVersion: (item: T) => number
): SingletonMergeResult<T> {
  if (!cloud) return { value: local, upload: local !== null };
  if (!local) return { value: cloud, upload: false };
  return getVersion(local) > getVersion(cloud)
    ? { value: local, upload: true }
    : { value: cloud, upload: false };
}
