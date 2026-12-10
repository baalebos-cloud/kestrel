import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAuthPolicy } from './authPolicy.ts';

describe('resolveAuthPolicy', () => {
  it('fails closed in production when Firebase Admin is missing', () => {
    assert.equal(
      resolveAuthPolicy({ nodeEnv: 'production', adminAvailable: false }).mode,
      'unavailable'
    );
  });

  it('never lets AUTH_DISABLED bypass auth in production', () => {
    assert.equal(
      resolveAuthPolicy({ nodeEnv: 'production', authDisabledFlag: 'true', adminAvailable: true }).mode,
      'enforce'
    );
    assert.equal(
      resolveAuthPolicy({ nodeEnv: 'production', authDisabledFlag: 'true', adminAvailable: false }).mode,
      'unavailable'
    );
  });

  it('enforces auth whenever Firebase Admin is available outside production', () => {
    assert.equal(resolveAuthPolicy({ nodeEnv: 'development', adminAvailable: true }).mode, 'enforce');
    assert.equal(resolveAuthPolicy({ adminAvailable: true }).mode, 'enforce');
  });

  it('allows disabling only in development', () => {
    assert.equal(
      resolveAuthPolicy({ nodeEnv: 'development', authDisabledFlag: 'TRUE', adminAvailable: true }).mode,
      'disabled'
    );
    assert.equal(resolveAuthPolicy({ nodeEnv: 'test', adminAvailable: false }).mode, 'disabled');
  });
});
