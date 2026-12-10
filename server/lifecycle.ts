/**
 * Graceful shutdown.
 *
 * Cloud Run sends SIGTERM on every deploy and scale-in and allows ~10 s before
 * SIGKILL. Long-lived connections are registered here so a drain can:
 *  - close live WebSocket sessions at once (clients reconnect to a healthy
 *    instance; holding a 90-minute session open would just hit the deadline),
 *  - let in-flight answer streams finish within the grace period, then end them
 *    with an explicit "retry" event instead of a dropped socket.
 */

export interface DrainHandle {
  /** Close now: long-lived connections that cannot finish within the grace period. */
  immediate: boolean;
  /** Ends the connection. Called once, during drain. */
  close: () => void;
}

export class ConnectionDrainer {
  private readonly handles = new Set<DrainHandle>();
  private drainingFlag = false;
  private idleWaiters: Array<() => void> = [];

  get draining(): boolean {
    return this.drainingFlag;
  }

  get active(): number {
    return this.handles.size;
  }

  /** Track a connection; call the returned function when it ends normally. */
  register(handle: DrainHandle): () => void {
    this.handles.add(handle);
    if (this.drainingFlag && handle.immediate) this.closeSafely(handle);
    return () => {
      this.handles.delete(handle);
      if (this.handles.size === 0) this.flushIdleWaiters();
    };
  }

  /**
   * Stop accepting work, close immediate handles, wait up to `graceMs` for the
   * rest, then force-close stragglers. Resolves with how many were forced.
   */
  async drain(graceMs: number): Promise<{ forced: number }> {
    this.drainingFlag = true;
    for (const handle of [...this.handles]) {
      if (handle.immediate) this.closeSafely(handle);
    }
    if (this.handles.size > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        this.idleWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const stragglers = [...this.handles];
    for (const handle of stragglers) this.closeSafely(handle);
    this.handles.clear();
    return { forced: stragglers.length };
  }

  private closeSafely(handle: DrainHandle): void {
    this.handles.delete(handle);
    try {
      handle.close();
    } catch {
      // A connection failing to close must not stop the drain.
    }
    if (this.handles.size === 0) this.flushIdleWaiters();
  }

  private flushIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    waiters.forEach((w) => w());
  }
}

/** Process-wide drainer shared by the HTTP routes and the WebSocket bridge. */
export const drainer = new ConnectionDrainer();
