import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameBatchedStore } from './frameBatchedStore.ts';

function manualScheduler() {
  const queue: Array<() => void> = [];
  return {
    schedule: (fn: () => void) => {
      queue.push(fn);
    },
    tick: () => {
      const batch = queue.splice(0);
      batch.forEach((fn) => fn());
    },
    get pending() {
      return queue.length;
    },
  };
}

describe('createFrameBatchedStore', () => {
  it('coalesces many writes into one notification per frame', () => {
    const sched = manualScheduler();
    const store = createFrameBatchedStore('', sched.schedule);
    let notified = 0;
    store.subscribe(() => notified++);

    for (let i = 0; i < 50; i++) store.set(`token ${i}`);
    assert.equal(sched.pending, 1);
    assert.equal(store.get(), '');
    sched.tick();
    assert.equal(notified, 1);
    assert.equal(store.get(), 'token 49');
  });

  it('setNow applies immediately and discards a pending frame write', () => {
    const sched = manualScheduler();
    const store = createFrameBatchedStore('', sched.schedule);
    let notified = 0;
    store.subscribe(() => notified++);

    store.set('stale streamed text');
    store.setNow('');
    sched.tick();
    assert.equal(store.get(), '');
    assert.equal(notified, 0, 'no change from initial, so no notification');
  });

  it('skips notifications when the value is unchanged and supports unsubscribe', () => {
    const sched = manualScheduler();
    const store = createFrameBatchedStore(0, sched.schedule);
    let notified = 0;
    const unsubscribe = store.subscribe(() => notified++);
    store.set(0);
    sched.tick();
    assert.equal(notified, 0);
    store.set(1);
    sched.tick();
    assert.equal(notified, 1);
    unsubscribe();
    store.set(2);
    sched.tick();
    assert.equal(notified, 1);
  });
});
