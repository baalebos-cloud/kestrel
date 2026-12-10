import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { validateBody } from './validate.ts';

function run(body: unknown) {
  const schema = z.looseObject({ name: z.string().max(5) });
  const req = { body } as { body: unknown };
  let statusCode = 0;
  let payload: unknown;
  let nextCalled = false;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(p: unknown) {
      payload = p;
      return this;
    },
  };
  validateBody(schema)(req as never, res as never, () => {
    nextCalled = true;
  });
  return { req, statusCode, payload: payload as Record<string, unknown>, nextCalled };
}

describe('validateBody', () => {
  it('passes valid bodies through to the handler', () => {
    const r = run({ name: 'ok', extra: true });
    assert.equal(r.nextCalled, true);
    assert.deepEqual(r.req.body, { name: 'ok', extra: true });
  });

  it('rejects invalid bodies with 400 and field paths, without echoing values', () => {
    const r = run({ name: 'far-too-long-secret' });
    assert.equal(r.nextCalled, false);
    assert.equal(r.statusCode, 400);
    assert.equal(r.payload.code, 'INVALID_REQUEST');
    assert.deepEqual((r.payload.issues as Array<{ path: string }>).map((i) => i.path), ['name']);
    assert.ok(!JSON.stringify(r.payload).includes('far-too-long-secret'));
  });

  it('treats a missing body as an empty object', () => {
    assert.equal(run(undefined).statusCode, 400); // name is required by this schema
  });
});
