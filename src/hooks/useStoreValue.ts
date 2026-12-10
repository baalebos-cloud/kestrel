import { useSyncExternalStore } from 'react';
import type { ValueStore } from '../utils/frameBatchedStore';

/** Subscribes a component (and only that component) to a ValueStore. */
export function useStoreValue<T>(store: ValueStore<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
