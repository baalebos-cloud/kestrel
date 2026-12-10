/**
 * Keeps the server's per-user dataset cache in step with the client, so AI
 * requests send a fingerprint (~30 bytes) instead of every entry plus its
 * embedding. Pure and dependency-injected so it can be unit-tested.
 */
import type { PersonalDatasetEntry } from '../types.ts';
import {
  boundDatasetForSync,
  compactEmbedding,
  EMPTY_DATASET_FINGERPRINT,
  fingerprintDataset,
} from './datasetFingerprint.ts';

export const DATASET_RESYNC_CODE = 'DATASET_RESYNC_REQUIRED';

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface DatasetSyncDeps {
  fetchFn?: FetchFn;
  getHeaders: (extra?: Record<string, string>) => Promise<Record<string, string>>;
}

export interface DatasetSyncClient {
  /** Uploads the dataset unless this exact version was already synced. Returns its fingerprint. */
  ensureSynced(entries: readonly PersonalDatasetEntry[], opts?: { force?: boolean; signal?: AbortSignal }): Promise<string>;
  /**
   * POSTs JSON with `datasetFingerprint` merged into the body. If the server
   * reports a cache miss (409 DATASET_RESYNC_REQUIRED) it re-uploads once and
   * retries. The returned Response is never a consumed resync 409.
   */
  postWithDataset(
    url: string,
    body: Record<string, unknown>,
    entries: readonly PersonalDatasetEntry[],
    init?: { signal?: AbortSignal }
  ): Promise<Response>;
  /** Forget what was synced (call on sign-out / user switch). */
  reset(): void;
}

function toWireEntry(entry: PersonalDatasetEntry): PersonalDatasetEntry {
  const embedding = compactEmbedding(entry.embedding);
  const wire: PersonalDatasetEntry = { ...entry };
  if (embedding) wire.embedding = embedding;
  else delete wire.embedding;
  return wire;
}

async function isResyncResponse(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  try {
    const data = (await res.clone().json()) as { code?: string };
    return data?.code === DATASET_RESYNC_CODE;
  } catch {
    return false;
  }
}

export function createDatasetSyncClient(deps: DatasetSyncDeps): DatasetSyncClient {
  const fetchFn: FetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  let syncedFingerprint: string | null = null;
  let inflight: { fingerprint: string; promise: Promise<string> } | null = null;

  async function upload(entries: readonly PersonalDatasetEntry[], fingerprint: string, signal?: AbortSignal) {
    const headers = await deps.getHeaders({ 'Content-Type': 'application/json' });
    const res = await fetchFn('/api/dataset/context', {
      method: 'PUT',
      headers,
      signal,
      body: JSON.stringify({ fingerprint, entries: entries.map(toWireEntry) }),
    });
    if (!res.ok) {
      let message = `Dataset sync failed (HTTP ${res.status}).`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data?.error) message = data.error;
      } catch {
        // keep default
      }
      throw new Error(message);
    }
    syncedFingerprint = fingerprint;
    return fingerprint;
  }

  const client: DatasetSyncClient = {
    async ensureSynced(entries, opts = {}) {
      entries = boundDatasetForSync(entries);
      const fingerprint = fingerprintDataset(entries);
      if (fingerprint === EMPTY_DATASET_FINGERPRINT && !opts.force) return fingerprint;
      if (!opts.force && syncedFingerprint === fingerprint) return fingerprint;
      if (!opts.force && inflight?.fingerprint === fingerprint) return inflight.promise;
      const promise = upload(entries, fingerprint, opts.signal).finally(() => {
        if (inflight?.promise === promise) inflight = null;
      });
      inflight = { fingerprint, promise };
      return promise;
    },

    async postWithDataset(url, body, entries, init = {}) {
      entries = boundDatasetForSync(entries);
      const send = async (fingerprint: string) => {
        const headers = await deps.getHeaders({ 'Content-Type': 'application/json' });
        return fetchFn(url, {
          method: 'POST',
          headers,
          signal: init.signal,
          body: JSON.stringify({ ...body, datasetFingerprint: fingerprint }),
        });
      };

      let fingerprint = fingerprintDataset(entries);
      try {
        fingerprint = await client.ensureSynced(entries, { signal: init.signal });
      } catch (err) {
        if (init.signal?.aborted) throw err;
        // Proactive sync failed (e.g. transient network); the request below
        // will 409 and trigger one forced resync.
      }

      const first = await send(fingerprint);
      if (!(await isResyncResponse(first))) return first;

      syncedFingerprint = null;
      fingerprint = await client.ensureSynced(entries, { force: true, signal: init.signal });
      return send(fingerprint);
    },

    reset() {
      syncedFingerprint = null;
      inflight = null;
    },
  };
  return client;
}
