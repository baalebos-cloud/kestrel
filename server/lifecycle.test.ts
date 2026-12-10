import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionDrainer } from './lifecycle.ts';

describe('ConnectionDrainer', () => {
  it('closes immediate handles at once and waits for graceful ones to finish', async () => {
    const d = new ConnectionDrainer();
    const closed: string[] = [];
    d.register({ immediate: true, close: () => closed.push('ws') });
    const done = d.register({ immediate: false, close: () => closed.push('sse-forced') });
    setTimeout(done, 20); // the stream finishes on its own
    const started = Date.now();
    const { forced } = await d.drain(1000);
    assert.deepEqual(closed, ['ws']);
    assert.equal(forced, 0);
    assert.ok(Date.now() - started < 500, 'resolved as soon as the stream finished');
    assert.equal(d.draining, true);
  });

  it('force-closes stragglers after the grace period', async () => {
    const d = new ConnectionDrainer();
    const closed: string[] = [];
    d.register({ immediate: false, close: () => closed.push('slow') });
    const { forced } = await d.drain(30);
    assert.equal(forced, 1);
    assert.deepEqual(closed, ['slow']);
    assert.equal(d.active, 0);
  });

  it('resolves immediately with nothing registered', async () => {
    assert.deepEqual(await new ConnectionDrainer().drain(10_000), { forced: 0 });
  });

  it('closes immediate connections that arrive during the drain', async () => {
    const d = new ConnectionDrainer();
    d.register({ immediate: false, close: () => {} });
    const draining = d.drain(30);
    let closedLate = false;
    d.register({ immediate: true, close: () => (closedLate = true) });
    await draining;
    assert.equal(closedLate, true);
  });

  it('keeps draining when a close handler throws', async () => {
    const d = new ConnectionDrainer();
    let second = false;
    d.register({ immediate: true, close: () => { throw new Error('boom'); } });
    d.register({ immediate: true, close: () => (second = true) });
    await d.drain(10);
    assert.equal(second, true);
  });
});
