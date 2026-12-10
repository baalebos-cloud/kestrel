import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import {
  MemoryTokenBucketStore,
  rateLimit,
  scaledRule,
  type RateLimitRule,
} from './server/rateLimiter.ts';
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

const PORT = Number(process.env.PORT || 3000);

async function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Cloud Run / load balancers append the client IP to X-Forwarded-For; trust
  // exactly that many hops so req.ip cannot be spoofed by the client.
  app.set('trust proxy', Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10) || 0);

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

  app.get('/api/health', (_req, res) => {
    const fallbackProviders = getConfiguredFallbackProviders();
    res.json({
      ok: true,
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

  // Protect all AI & user-data routes with verified Firebase ID tokens when configured
  app.use('/api/resume', requireFirebaseAuth);
  app.use('/api/consulting', requireFirebaseAuth);
  app.use('/api/job', requireFirebaseAuth);
  app.use('/api/dataset', requireFirebaseAuth);
  app.use('/api/interview', requireFirebaseAuth);

  // Per-user (or per-IP when auth is disabled in dev) budgets on every paid AI
  // route. RATE_LIMIT_SCALE multiplies all budgets (e.g. 2 doubles them).
  const rateLimitStore = new MemoryTokenBucketStore();
  const rateScale = Number.parseFloat(process.env.RATE_LIMIT_SCALE || '1');
  const perMinute = (max: number): RateLimitRule => scaledRule({ max, windowMs: 60_000 }, rateScale);
  const sweepTimer = setInterval(() => rateLimitStore.sweep(2 * 60 * 60_000), 5 * 60_000);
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
  server.headersTimeout = 65_000;
  server.requestTimeout = 120_000;

  attachLiveBridge(server);

  if (process.env.NODE_ENV !== 'production') {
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

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Kestrel Interview Copilot running on http://0.0.0.0:${PORT}`);
    const policy = getAuthPolicy();
    const log = policy.mode === 'enforce' ? console.log : console.error;
    log(`[auth] mode=${policy.mode}: ${policy.reason}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
