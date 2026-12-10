import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cloudDocKey, mergeCollections, mergeSingleton } from './vaultMerge.ts';

interface Rec {
  id: string;
  v: number;
  label?: string;
}
const opts = (lastSyncedAt: number | null, cloudTruncated = false) => ({
  getId: (r: Rec) => r.id,
  getVersion: (r: Rec) => r.v,
  lastSyncedAt,
  cloudTruncated,
});
const ids = (rs: Rec[]) => rs.map((r) => r.id).sort();

describe('mergeCollections', () => {
  it('keeps and uploads records created offline (previously discarded)', () => {
    const local = [{ id: 'a', v: 100 }, { id: 'offline', v: 500 }];
    const cloud = [{ id: 'a', v: 100 }];
    const r = mergeCollections(local, cloud, opts(300));
    assert.deepEqual(ids(r.merged), ['a', 'offline']);
    assert.deepEqual(ids(r.toUpload), ['offline']);
  });

  it('resolves conflicts last-write-wins, uploading newer local edits', () => {
    const local = [
      { id: 'a', v: 200, label: 'local-newer' },
      { id: 'b', v: 100, label: 'local-older' },
    ];
    const cloud = [
      { id: 'a', v: 150, label: 'cloud' },
      { id: 'b', v: 180, label: 'cloud-newer' },
    ];
    const r = mergeCollections(local, cloud, opts(50));
    const byId = Object.fromEntries(r.merged.map((x) => [x.id, x.label]));
    assert.deepEqual(byId, { a: 'local-newer', b: 'cloud-newer' });
    assert.deepEqual(ids(r.toUpload), ['a']);
  });

  it('ties go to the cloud and are not re-uploaded', () => {
    const r = mergeCollections([{ id: 'a', v: 1, label: 'l' }], [{ id: 'a', v: 1, label: 'c' }], opts(0));
    assert.equal(r.merged[0].label, 'c');
    assert.equal(r.toUpload.length, 0);
  });

  it('drops local-only records that predate the last sync (deleted on another device)', () => {
    const r = mergeCollections([{ id: 'gone', v: 100 }], [], opts(200));
    assert.equal(r.merged.length, 0);
    assert.deepEqual(ids(r.dropped), ['gone']);
  });

  it('never drops anything on the first sync of a device', () => {
    const r = mergeCollections([{ id: 'x', v: 1 }], [], opts(null));
    assert.deepEqual(ids(r.merged), ['x']);
    assert.deepEqual(ids(r.toUpload), ['x']);
  });

  it('does not infer deletions or upload when the cloud result was truncated', () => {
    const r = mergeCollections([{ id: 'beyond-limit', v: 1 }], [{ id: 'a', v: 5 }], opts(10, true));
    assert.deepEqual(ids(r.merged), ['a', 'beyond-limit']);
    assert.equal(r.toUpload.length, 0);
    assert.equal(r.dropped.length, 0);
  });

  it('matches ids the way Firestore stores them', () => {
    assert.equal(cloudDocKey('qa:entry/1'), 'qaentry1');
    const r = mergeCollections([{ id: 'qa:1', v: 1 }], [{ id: 'qa1', v: 2 }], opts(0));
    assert.equal(r.merged.length, 1);
    assert.equal(r.merged[0].v, 2);
  });
});

describe('mergeSingleton', () => {
  const v = (r: Rec) => r.v;
  it('prefers the newer copy and flags local wins for upload', () => {
    assert.deepEqual(mergeSingleton({ id: 'r', v: 2 }, { id: 'r', v: 1 }, v), { value: { id: 'r', v: 2 }, upload: true });
    assert.deepEqual(mergeSingleton({ id: 'r', v: 1 }, { id: 'r', v: 2 }, v), { value: { id: 'r', v: 2 }, upload: false });
  });
  it('handles missing sides', () => {
    assert.deepEqual(mergeSingleton(null, null, v), { value: null, upload: false });
    assert.deepEqual(mergeSingleton({ id: 'r', v: 1 }, null, v), { value: { id: 'r', v: 1 }, upload: true });
    assert.deepEqual(mergeSingleton(null, { id: 'r', v: 1 }, v), { value: { id: 'r', v: 1 }, upload: false });
  });
});
