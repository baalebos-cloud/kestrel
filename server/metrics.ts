import type { RequestHandler } from 'express';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Prometheus metrics, served at GET /metrics when METRICS_TOKEN is set.
 *
 * Labels are kept low-cardinality (route templates, provider ids, model ids).
 * Per-user usage is not a label: it is logged as `llm_usage` events with a
 * hashed principal, which a log-based metric or BigQuery sink can aggregate.
 */
export const registry = new Registry();
registry.setDefaultLabels({ service: 'kestrel' });
collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'API request latency by route template and status.',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
  registers: [registry],
});

export const timeToFirstToken = new Histogram({
  name: 'llm_time_to_first_token_seconds',
  help: 'Time from request start to the first streamed answer token.',
  labelNames: ['provider'] as const,
  buckets: [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 8, 13],
  registers: [registry],
});

export const providerFailovers = new Counter({
  name: 'llm_provider_failover_total',
  help: 'Requests served by a fallback provider after the primary failed or was cooling down.',
  labelNames: ['route', 'reason'] as const,
  registers: [registry],
});

export const llmTokens = new Counter({
  name: 'llm_tokens_total',
  help: 'Tokens reported by the provider, by model and direction.',
  labelNames: ['model', 'direction'] as const,
  registers: [registry],
});

export const geminiCooldownActive = new Gauge({
  name: 'gemini_cooldown_active',
  help: '1 while the Gemini primary is in failure cooldown.',
  registers: [registry],
});

export const liveSessionsActive = new Gauge({
  name: 'live_ws_sessions_active',
  help: 'Open Live API WebSocket sessions.',
  labelNames: ['kind'] as const,
  registers: [registry],
});

/** Record API latency keyed by the matched route template (never the raw URL). */
export const rateLimitRejections = new Counter({
  name: 'rate_limit_rejections_total',
  help: 'Requests rejected with 429, by budget name.',
  labelNames: ['budget'] as const,
  registers: [registry],
});

export const rateLimitBackendErrors = new Counter({
  name: 'rate_limit_backend_errors_total',
  help: 'Redis rate-limit calls that failed or timed out and were decided by the local fallback.',
  registers: [registry],
});

export const httpMetricsMiddleware: RequestHandler = (req, res, next) => {
  if (!req.path.startsWith('/api/')) {
    next();
    return;
  }
  const end = httpRequestDuration.startTimer({ method: req.method });
  res.on('finish', () => {
    const template = req.route?.path;
    end({ route: typeof template === 'string' ? template : 'unmatched', status: String(res.statusCode) });
  });
  next();
};
