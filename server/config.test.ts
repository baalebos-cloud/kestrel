import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, DEFAULT_MODELS, loadServerConfig } from './config.ts';

describe('loadServerConfig', () => {
  it('uses defaults when nothing is set', () => {
    const cfg = loadServerConfig({});
    assert.equal(cfg.port, 3000);
    assert.equal(cfg.isProduction, false);
    assert.equal(cfg.trustProxyHops, 1);
    assert.equal(cfg.rateLimitScale, 1);
    assert.equal(cfg.datasetCacheMaxBytes, 256 * 1024 * 1024);
    assert.equal(cfg.readerProxyEnabled, true);
    assert.deepEqual(cfg.models, DEFAULT_MODELS);
    assert.ok(!cfg.userAgent.includes('aistudio'));
  });

  it('applies valid overrides', () => {
    const cfg = loadServerConfig({
      NODE_ENV: 'production',
      PORT: '8080',
      TRUST_PROXY_HOPS: '0',
      RATE_LIMIT_SCALE: '2.5',
      DATASET_CACHE_MAX_MB: '64',
      READER_PROXY_ENABLED: 'false',
      GEMINI_MODEL_FAST: 'gemini-next-flash',
    });
    assert.equal(cfg.isProduction, true);
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.trustProxyHops, 0);
    assert.equal(cfg.rateLimitScale, 2.5);
    assert.equal(cfg.datasetCacheMaxBytes, 64 * 1024 * 1024);
    assert.equal(cfg.readerProxyEnabled, false);
    assert.equal(cfg.models.fast, 'gemini-next-flash');
    assert.equal(cfg.models.reasoning, DEFAULT_MODELS.reasoning);
  });

  it('reports every invalid value at once instead of silently falling back', () => {
    assert.throws(
      () =>
        loadServerConfig({
          PORT: 'eighty',
          TRUST_PROXY_HOPS: '1.5',
          RATE_LIMIT_SCALE: '0',
          READER_PROXY_ENABLED: 'maybe',
          GEMINI_MODEL_LIVE: 'bad model id; rm -rf',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.problems.length, 5);
        assert.match(err.message, /PORT/);
        assert.match(err.message, /GEMINI_MODEL_LIVE/);
        return true;
      }
    );
  });

  it('returns a frozen object', () => {
    const cfg = loadServerConfig({});
    assert.ok(Object.isFrozen(cfg));
  });

  it('accepts redis:// and rediss:// URLs and rejects others without echoing them', () => {
    assert.equal(loadServerConfig({}).redisUrl, undefined);
    assert.equal(loadServerConfig({ REDIS_URL: 'redis://10.0.0.3:6379' }).redisUrl, 'redis://10.0.0.3:6379');
    assert.equal(loadServerConfig({ REDIS_URL: 'rediss://:pw@host:6378/0' }).redisUrl, 'rediss://:pw@host:6378/0');
    assert.equal(loadServerConfig({}).timeouts.redisCommandMs, 250);
    assert.throws(
      () => loadServerConfig({ REDIS_URL: 'http://user:secret@host' }),
      (err: Error) => err.message.includes('REDIS_URL') && !err.message.includes('secret')
    );
  });
});
