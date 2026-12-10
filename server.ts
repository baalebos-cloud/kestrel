import 'dotenv/config';
import { config } from './server/config.ts';
import express from 'express';
import http from 'http';
import { timingSafeEqual } from 'node:crypto';
import path from 'path';
import {
  MemoryTokenBucketStore,
  principalKey,
  rateLimit,
  scaledRule,
  type RateLimitRule,
  type RateLimitStore,
} from './server/rateLimiter.ts';
import { createRedisRateLimitStore } from './server/redisRateLimiter.ts';

/** Run after connections drain on SIGTERM (e.g. closing the Redis client). */
const shutdownTasks: Array<() => Promise<void>> = [];
import { getConfiguredFallbackProviders } from './src/utils/llmFallback.ts';
import { PROJECT_ROOT } from './server/runtime.ts';
import { getAuthPolicy, requireFirebaseAuth } from './server/auth.ts';
import { geminiCooldown, hasGeminiKey } from './server/llm/gemini.ts';
import { registerDatasetRoutes } from './server/routes/dataset.ts';
import { registerResumeRoutes } from './server/routes/resume.ts';
import { registerBriefRoutes } from './server/routes/briefs.ts';
import { registerAnswerRoutes } from './server/routes/answer.ts';
import { registerInterviewRoutes } from './server/routes/interview.ts';
import { attachLiveBridge } from './server/ws/liveBridge.ts';
import { drainer } from './server/lifecycle.ts';
import {
  accessLogMiddleware,
  logger,
  requestContextMiddleware,
  restoreRequestContext,
  setRequestUser,
} from './server/logger.ts';
import { geminiCooldownActive, httpMetricsMiddleware, registry } from './server/metrics.ts';

async function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Cloud Run / load balancers append the client IP to X-Forwarded-For; trust
  // exactly that many hops so req.ip cannot be spoofed by the client.
  app.set('trust proxy', config.trustProxyHops);

  app.use(requestContextMiddleware);
  app.use(accessLogMiddleware);
  app.use(httpMetricsMiddleware);
  // While draining, tell keep-alive clients to reconnect elsewhere.
  app.use((_req, res, next) => {
    if (drainer.draining) res.setHeader('Connection', 'close');
    next();
  });

  // Body limits sized per route instead of one global 15 MB allowance.
  const largeUploadJson = express.json({ limit: '15mb' }); // base64 PDFs / audio
  const contextJson = express.json({ limit: '4mb' }); // resume + request context
  // 250 entries at the sanitiser's per-field maximums plus compacted embeddings
  // is ~6.5 MB, so the one-off dataset sync gets headroom above that.
  const datasetSyncJson = express.json({ limit: '8mb' });
  app.use('/api/dataset/context', datasetSyncJson);
  app.use(['/api/resume/parse', '/api/job/parse', '/api/interview/transcribe'], largeUploadJson);
  app.use(
    [
      '/api/interview/answer-stream',
      '/api/interview/answer',
      '/api/interview/chat',
      '/api/interview/audit',
      '/api/dataset/embed',
      '/api/resume/import-links',
      '/api/consulting/prep',
    ],
    contextJson
  );
  app.use(express.json({ limit: '512kb' }));
  app.use(restoreRequestContext);

  // Liveness: process is up. Deliberately reveals nothing about configuration.
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Readiness: fails while draining so load balancers stop routing here.
  app.get('/api/ready', (_req, res) => {
    if (drainer.draining) {
      res.status(503).json({ ok: false, draining: true });
      return;
    }
    res.json({ ok: true });
  });

  // Provider availability for the signed-in UI (was public on /api/health).
  app.get('/api/capabilities', requireFirebaseAuth, (_req, res) => {
    const fallbackProviders = getConfiguredFallbackProviders();
    res.json({
      hasKey: hasGeminiKey(),
      hasGroqKey: Boolean(process.env.GROQ_API_KEY?.trim()),
      hasOpenAiKey: Boolean(
        process.env.OPENAI_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim()
      ),
      fallbackProviders: fallbackProviders.map((p) => p.label),
      geminiCoolingDown: geminiCooldown.isCoolingDown(),
      authEnabled: getAuthPolicy().mode === 'enforce',
    });
  });

  // Prometheus scrape endpoint, only when METRICS_TOKEN is configured.
  const metricsToken = process.env.METRICS_TOKEN?.trim();
  app.get('/metrics', async (req, res) => {
    if (!metricsToken) {
      res.status(404).end();
      return;
    }
    const presented = Buffer.from(req.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${metricsToken}`);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      res.status(401).end();
      return;
    }
    geminiCooldownActive.set(geminiCooldown.isCoolingDown() ? 1 : 0);
    res.setHeader('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });

  // Protect all AI & user-data routes with verified Firebase ID tokens when configured
  app.use('/api/resume', requireFirebaseAuth);
  app.use('/api/consulting', requireFirebaseAuth);
  app.use('/api/job', requireFirebaseAuth);
  app.use('/api/dataset', requireFirebaseAuth);
  app.use('/api/interview', requireFirebaseAuth);

  // From here on, log lines carry a hashed principal for per-user analysis.
  app.use(['/api/interview', '/api/dataset', '/api/resume', '/api/job', '/api/consulting'], (req, _res, next) => {
    setRequestUser(principalKey(req));
    next();
  });

  // Per-user (or per-IP when auth is disabled in dev) budgets on every paid AI
  // route. RATE_LIMIT_SCALE multiplies all budgets (e.g. 2 doubles them).
  // REDIS_URL set: one shared budget across all instances (falls back to the
  // local bucket while Redis is unreachable). Unset: per-instance budgets.
  const redisStore = config.redisUrl
    ? createRedisRateLimitStore(config.redisUrl, config.timeouts.redisCommandMs)
    : undefined;
  const localStore = redisStore?.fallback ?? new MemoryTokenBucketStore();
  const rateLimitStore: RateLimitStore = redisStore ?? localStore;
  logger.info({ event: 'rate_limit_backend', backend: redisStore ? 'redis' : 'memory' }, 'rate limiter configured');
  if (redisStore) shutdownTasks.push(() => redisStore.close());
  const rateScale = config.rateLimitScale;
  const perMinute = (max: number): RateLimitRule => scaledRule({ max, windowMs: 60_000 }, rateScale);
  const sweepTimer = setInterval(() => localStore.sweep(2 * 60 * 60_000), 5 * 60_000);
  sweepTimer.unref();

  const routeBudgets: Array<[string[], string, RateLimitRule]> = [
    [['/api/interview/detect-question'], 'detect', perMinute(90)],
    [['/api/interview/answer-stream', '/api/interview/answer'], 'answer', perMinute(30)],
    [['/api/interview/transcribe'], 'transcribe', perMinute(30)],
    [['/api/interview/audit'], 'audit', perMinute(30)],
    [['/api/interview/chat'], 'chat', perMinute(20)],
    [['/api/dataset/embed'], 'embed', perMinute(20)],
    [['/api/dataset/context'], 'dataset-sync', perMinute(30)],
    [['/api/resume'], 'resume', perMinute(10)],
    [['/api/job'], 'job', perMinute(10)],
    [['/api/consulting'], 'consulting', perMinute(10)],
  ];
  // Hourly ceiling across all AI routes caps total spend per user.
  app.use(
    ['/api/interview', '/api/dataset', '/api/resume', '/api/job', '/api/consulting'],
    rateLimit(rateLimitStore, 'ai-hourly', scaledRule({ max: 600, windowMs: 60 * 60_000 }, rateScale))
  );
  for (const [paths, name, rule] of routeBudgets) {
    app.use(paths, rateLimit(rateLimitStore, name, rule));
  }

  registerDatasetRoutes(app);
  registerResumeRoutes(app);
  registerBriefRoutes(app);
  registerInterviewRoutes(app);
  registerAnswerRoutes(app);

  const server = http.createServer(app);
  server.headersTimeout = config.timeouts.serverHeadersMs;
  server.requestTimeout = config.timeouts.serverRequestMs;

  attachLiveBridge(server);

  if (!config.isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !hmrDisabled,
        ws: { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(PROJECT_ROOT, 'dist');
    app.use(express.static(distDir));
    app.get('/{*path}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(config.port, '0.0.0.0', () => {
    const policy = getAuthPolicy();
    logger.info({ event: 'startup', port: config.port, nodeEnv: config.nodeEnv }, 'Kestrel Interview Copilot listening');
    const level = policy.mode === 'enforce' ? 'info' : 'error';
    logger[level]({ event: 'auth_policy', mode: policy.mode }, `auth mode=${policy.mode}: ${policy.reason}`);
  });

  installShutdownHandlers(server);
}

/**
 * SIGTERM/SIGINT: fail readiness, stop accepting connections, close live
 * sessions, let in-flight answers finish within SHUTDOWN_GRACE_MS, then exit.
 */
function installShutdownHandlers(server: http.Server): void {
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const started = Date.now();
    logger.info({ event: 'shutdown_start', signal, activeConnections: drainer.active }, 'draining');
    server.close();
    server.closeIdleConnections();
    const { forced } = await drainer.drain(config.timeouts.shutdownGraceMs);
    server.closeAllConnections();
    await Promise.allSettled(shutdownTasks.map((task) => task()));
    logger.info(
      { event: 'shutdown_complete', signal, forced, durationMs: Date.now() - started },
      'shutdown complete'
    );
    logger.flush();
    process.exit(0);
  };
  process.once('SIGTERM', (sig) => void shutdown(sig));
  process.once('SIGINT', (sig) => void shutdown(sig));
}

createApp().catch((err) => {
  logger.fatal({ event: 'startup_failed', err: err instanceof Error ? err.message : String(err) }, 'Failed to start server');
  logger.flush();
  process.exit(1);
});
