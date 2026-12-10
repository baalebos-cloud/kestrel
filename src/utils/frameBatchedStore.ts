/**
 * A tiny external store for high-frequency UI values (streamed answer text,
 * interim transcript, mic level). Writes are coalesced to at most one
 * notification per frame, and only components that subscribe re-render, so
 * a token stream no longer re-renders the whole App tree on every chunk.
 */

export type Scheduler = (flush: () => void) => void;

export interface ValueStore<T> {
  get(): T;
  /** Coalesced write: subscribers are notified once on the next frame. */
  set(next: T): void;
  /** Immediate write (use for resets so stale frames can't resurrect old text). */
  setNow(next: T): void;
  subscribe(listener: () => void): () => void;
}

/**
 * requestAnimationFrame while the tab is visible; a short timer otherwise.
 * rAF is paused in hidden tabs, but the teleprompter may be shown in a
 * Document Picture-in-Picture window while the main tab is hidden.
 */
export const defaultFrameScheduler: Scheduler = (flush) => {
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  if (visible && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => flush());
  } else {
    setTimeout(flush, 50);
  }
};

export function createFrameBatchedStore<T>(
  initial: T,
  schedule: Scheduler = defaultFrameScheduler
): ValueStore<T> {
  let current = initial;
  let pending: { value: T } | null = null;
  let scheduled = false;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of Array.from(listeners)) listener();
  };

  const flush = () => {
    scheduled = false;
    if (!pending) return;
    const next = pending.value;
    pending = null;
    if (Object.is(next, current)) return;
    current = next;
    notify();
  };

  return {
    get: () => current,
    set(next) {
      pending = { value: next };
      if (!scheduled) {
        scheduled = true;
        schedule(flush);
      }
    },
    setNow(next) {
      pending = null;
      if (Object.is(next, current)) return;
      current = next;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
