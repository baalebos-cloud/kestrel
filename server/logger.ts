import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import pino from "pino";

/**
 * Structured JSON logging for Cloud Logging.
 *
 * - `severity` and `message` are the keys Cloud Logging indexes.
 * - Every line written while handling a request carries its `requestId` (and
 *   the Cloud Trace id when present) via AsyncLocalStorage, so deep helpers
 *   such as the error mapper need no request plumbing.
 * - Users are identified by a salted hash, never by uid or email.
 */

interface RequestContext {
  requestId: string;
  trace?: string;
  /** Hashed principal, set once the request is authenticated. */
  user?: string;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

const SEVERITY: Record<string, string> = {
  trace: "DEBUG",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
  fatal: "CRITICAL",
};

export const logger = pino({
  level:
    process.env.LOG_LEVEL?.trim() ||
    (process.env.NODE_ENV === "test" ? "silent" : "info"),
  messageKey: "message",
  base: { service: "kestrel" },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ severity: SEVERITY[label] ?? "DEFAULT" }),
  },
  mixin() {
    const ctx = requestContext.getStore();
    if (!ctx) return {};
    return {
      requestId: ctx.requestId,
      ...(ctx.user ? { user: ctx.user } : {}),
      ...(ctx.trace ? { "logging.googleapis.com/trace": ctx.trace } : {}),
    };
  },
  redact: {
    paths: [
      "req.headers.authorization",
      "headers.authorization",
      "*.token",
      "*.apiKey",
    ],
    censor: "[redacted]",
  },
});

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const HASH_SALT = process.env.LOG_HASH_SALT?.trim() || "kestrel";

/** Stable pseudonymous id for a principal key (uid:/ip:) - safe to log and to aggregate on. */
export function hashPrincipal(principal: string): string {
  return createHash("sha256")
    .update(`${HASH_SALT}:${principal}`)
    .digest("hex")
    .slice(0, 16);
}

function traceFromHeader(header: string | undefined): string | undefined {
  const project = process.env.GOOGLE_CLOUD_PROJECT?.trim();
  if (!header || !project) return undefined;
  const traceId = header.split("/")[0];
  return /^[0-9a-f]{32}$/i.test(traceId)
    ? `projects/${project}/traces/${traceId}`
    : undefined;
}

/** Assign or propagate a request id, expose it as X-Request-Id, and scope logs to it. */
export const requestContextMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-request-id");
  const requestId =
    incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", requestId);
  const ctx: RequestContext = {
    requestId,
    trace: traceFromHeader(req.get("x-cloud-trace-context")),
  };
  res.locals.requestContext = ctx;
  requestContext.run(ctx, next);
};

/**
 * Re-enter the request's log context. Body parsers resume the chain from socket
 * stream events, which do not carry AsyncLocalStorage context, so this runs
 * after them.
 */
export const restoreRequestContext: RequestHandler = (_req, res, next) => {
  const ctx = res.locals.requestContext as RequestContext | undefined;
  if (ctx) requestContext.run(ctx, next);
  else next();
};

/** Attach the (hashed) authenticated principal to every later log line of this request. */
export function setRequestUser(principal: string): void {
  const ctx = requestContext.getStore();
  if (ctx) ctx.user = hashPrincipal(principal);
}

/** One structured line per API request: route template, status, latency. */
/** Probe endpoints hit every few seconds by the platform; not worth a log line each. */
const UNLOGGED_PATHS = new Set(["/api/health", "/api/ready"]);

export const accessLogMiddleware: RequestHandler = (req, res, next) => {
  if (!req.path.startsWith("/api/") || UNLOGGED_PATHS.has(req.path)) {
    next();
    return;
  }
  const started = performance.now();
  res.on("finish", () => {
    const ctx = res.locals.requestContext as RequestContext | undefined;
    if (ctx) requestContext.run(ctx, () => writeAccessLog(req, res, started));
    else writeAccessLog(req, res, started);
  });
  next();
};

function writeAccessLog(req: Request, res: Response, started: number): void {
  const status = res.statusCode;
  const entry = {
    event: "http_request",
    httpRequest: {
      requestMethod: req.method,
      requestUrl: req.path,
      status,
      latency: `${((performance.now() - started) / 1000).toFixed(3)}s`,
      userAgent: req.get("user-agent")?.slice(0, 200),
    },
    route: typeof req.route?.path === "string" ? req.route.path : "unmatched",
  };
  if (status >= 500) logger.error(entry, "request failed");
  else if (status >= 400) logger.warn(entry, "request rejected");
  else logger.info(entry, "request completed");
}

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}
