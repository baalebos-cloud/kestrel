/**
 * Lazy facade over firestoreVault.
 *
 * `firebase/firestore` is the single largest dependency in the client bundle
 * (~1.3 MB of source) but is only needed once a user is signed in. Importing it
 * through this facade moves it into a separate chunk that is fetched on the
 * first cloud-vault call instead of blocking first paint.
 */
type VaultModule = typeof import('./firestoreVault');

let vaultPromise: Promise<VaultModule> | null = null;

export function loadVault(): Promise<VaultModule> {
  if (!vaultPromise) {
    vaultPromise = import('./firestoreVault').catch((error: unknown) => {
      // Allow a later retry (e.g. after a transient network failure).
      vaultPromise = null;
      throw error;
    });
  }
  return vaultPromise;
}

type AsyncFn = (...args: never[]) => Promise<unknown>;
type VaultFnName = {
  [K in keyof VaultModule]: VaultModule[K] extends AsyncFn ? K : never;
}[keyof VaultModule];

function lazy<K extends VaultFnName>(name: K): VaultModule[K] {
  const wrapped = async (...args: Parameters<VaultModule[K]>) => {
    const vault = await loadVault();
    const fn = vault[name] as unknown as (...a: Parameters<VaultModule[K]>) => ReturnType<VaultModule[K]>;
    return fn(...args);
  };
  return wrapped as unknown as VaultModule[K];
}

export const ensureUserAccountDoc = lazy('ensureUserAccountDoc');
export const markUserLocalVaultMigrated = lazy('markUserLocalVaultMigrated');
export const loadCloudContextDocs = lazy('loadCloudContextDocs');
export const saveCloudContextDoc = lazy('saveCloudContextDoc');
export const loadCloudDatasetEntries = lazy('loadCloudDatasetEntries');
export const saveCloudDatasetEntry = lazy('saveCloudDatasetEntry');
export const saveCloudDatasetBatch = lazy('saveCloudDatasetBatch');
export const deleteCloudDatasetEntry = lazy('deleteCloudDatasetEntry');
export const loadCloudSessions = lazy('loadCloudSessions');
export const saveCloudSession = lazy('saveCloudSession');
export const deleteCloudSession = lazy('deleteCloudSession');
export const loadCloudChatMessages = lazy('loadCloudChatMessages');
export const saveCloudChatMessage = lazy('saveCloudChatMessage');
export const clearCloudChatMessages = lazy('clearCloudChatMessages');

export type { ContextDocKind } from './firestoreVault';
