/**
 * Guard rails for the Gemini Live WebSocket bridges (/ws/live, /ws/transcribe).
 *
 * Each WebSocket holds an upstream Gemini Live session, which is billed while
 * open, so connections are bounded by: per-user concurrency, inbound message
 * rate, idle timeout, absolute session lifetime and maximum frame size.
 */

export interface WsLimits {
  /** Max bytes per inbound frame (ws maxPayload). */
  maxPayloadBytes: number;
  /** Time allowed for the client to send its auth frame after connecting. */
  authTimeoutMs: number;
  /** Close if no inbound frame arrives for this long. */
  idleTimeoutMs: number;
  /** Absolute cap on a single session's lifetime. */
  maxSessionMs: number;
  /** Max concurrent sockets per principal. */
  maxConcurrentPerUser: number;
  /** Max inbound frames per second per socket. */
  maxMessagesPerSecond: number;
  /** Server→client ping interval for dead-peer detection. */
  heartbeatMs: number;
}

function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const parsed = Number.parseInt(env[key] || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadWsLimits(env: Record<string, string | undefined> = process.env): WsLimits {
  return {
    maxPayloadBytes: envInt(env, 'WS_MAX_PAYLOAD_BYTES', 256 * 1024),
    authTimeoutMs: envInt(env, 'WS_AUTH_TIMEOUT_MS', 5_000),
    idleTimeoutMs: envInt(env, 'WS_IDLE_TIMEOUT_MS', 60_000),
    maxSessionMs: envInt(env, 'WS_MAX_SESSION_MS', 90 * 60_000),
    maxConcurrentPerUser: envInt(env, 'WS_MAX_CONCURRENT_PER_USER', 2),
    maxMessagesPerSecond: envInt(env, 'WS_MAX_MESSAGES_PER_SECOND', 50),
    heartbeatMs: envInt(env, 'WS_HEARTBEAT_MS', 25_000),
  };
}

export class ConcurrentSessionRegistry {
  private readonly counts = new Map<string, number>();

  tryAcquire(key: string, max: number): boolean {
    const current = this.counts.get(key) ?? 0;
    if (current >= max) return false;
    this.counts.set(key, current + 1);
    return true;
  }

  release(key: string): void {
    const current = this.counts.get(key) ?? 0;
    if (current <= 1) this.counts.delete(key);
    else this.counts.set(key, current - 1);
  }

  count(key: string): number {
    return this.counts.get(key) ?? 0;
  }
}

/** Fixed one-second window counter; cheap enough to run on every frame. */
export class MessageRateGuard {
  private windowStart = 0;
  private count = 0;
  private readonly maxPerSecond: number;

  constructor(maxPerSecond: number) {
    this.maxPerSecond = maxPerSecond;
  }

  allow(now = Date.now()): boolean {
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= this.maxPerSecond;
  }
}

/**
 * The first frame on every socket must be `{"type":"auth","token":"..."}`.
 * Keeping the ID token out of the URL keeps it out of proxy/access logs.
 * Returns the token ('' when none was sent), or null if the frame is not an auth frame.
 */
export function parseAuthFrame(raw: unknown): string | null {
  try {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (text.length > 16_384) return null;
    const msg = JSON.parse(text) as { type?: unknown; token?: unknown };
    if (msg?.type !== 'auth') return null;
    return typeof msg.token === 'string' ? msg.token : '';
  } catch {
    return null;
  }
}

/**
 * Browsers always send Origin on WebSocket upgrades. Accept same-host origins
 * plus any explicitly allow-listed origins (comma-separated ALLOWED_ORIGINS).
 * Requests without an Origin (non-browser clients) are allowed; they still
 * have to authenticate.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  allowList: string[] = []
): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (host && parsed.host.toLowerCase() === host.toLowerCase()) return true;
    return allowList.some((allowed) => allowed.toLowerCase() === parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

export function parseAllowedOrigins(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}
