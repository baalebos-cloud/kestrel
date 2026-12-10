import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConcurrentSessionRegistry,
  isAllowedOrigin,
  loadWsLimits,
  MessageRateGuard,
  parseAllowedOrigins,
  parseAuthFrame,
} from './wsGuard.ts';

describe('wsGuard', () => {
  it('parses auth frames and rejects anything else', () => {
    assert.equal(parseAuthFrame('{"type":"auth","token":"abc"}'), 'abc');
    assert.equal(parseAuthFrame(Buffer.from('{"type":"auth","token":"abc"}')), 'abc');
    assert.equal(parseAuthFrame('{"type":"auth"}'), '');
    assert.equal(parseAuthFrame('{"audio":"AAAA"}'), null);
    assert.equal(parseAuthFrame('not json'), null);
    assert.equal(parseAuthFrame(`{"type":"auth","token":"${'x'.repeat(20_000)}"}`), null);
  });

  it('caps concurrent sessions per principal and releases slots', () => {
    const reg = new ConcurrentSessionRegistry();
    assert.equal(reg.tryAcquire('u', 2), true);
    assert.equal(reg.tryAcquire('u', 2), true);
    assert.equal(reg.tryAcquire('u', 2), false);
    reg.release('u');
    assert.equal(reg.tryAcquire('u', 2), true);
    reg.release('u');
    reg.release('u');
    assert.equal(reg.count('u'), 0);
  });

  it('limits messages per one-second window', () => {
    const guard = new MessageRateGuard(3);
    assert.equal(guard.allow(1000), true);
    assert.equal(guard.allow(1100), true);
    assert.equal(guard.allow(1200), true);
    assert.equal(guard.allow(1300), false);
    assert.equal(guard.allow(2100), true);
  });

  it('accepts same-host and allow-listed origins only', () => {
    assert.equal(isAllowedOrigin('https://app.example.com', 'app.example.com'), true);
    assert.equal(isAllowedOrigin('https://evil.example.net', 'app.example.com'), false);
    assert.equal(
      isAllowedOrigin('https://staging.example.com', 'app.example.com', ['https://staging.example.com']),
      true
    );
    assert.equal(isAllowedOrigin(undefined, 'app.example.com'), true);
    assert.equal(isAllowedOrigin('null', 'app.example.com'), false);
    assert.deepEqual(parseAllowedOrigins(' https://a.com/ , https://b.com,'), ['https://a.com', 'https://b.com']);
  });

  it('loads limits from env with safe defaults', () => {
    const limits = loadWsLimits({ WS_IDLE_TIMEOUT_MS: '1000', WS_MAX_SESSION_MS: 'garbage' });
    assert.equal(limits.idleTimeoutMs, 1000);
    assert.equal(limits.maxSessionMs, 90 * 60_000);
    assert.equal(limits.maxPayloadBytes, 256 * 1024);
  });
});
