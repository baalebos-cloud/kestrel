# Kestrel Interview Copilot

Real-time AI interview companion: live transcription, streamed teleprompter
answers grounded in your resume and personal Q&A/STAR dataset, and an offline
vault. React 19 + Vite PWA client, Express + WebSocket server, Firebase Auth and
Firestore, Gemini with Groq/OpenAI/OpenRouter fallbacks.

## Quick start

Requires Node.js >= 22.19 and Bun (see `packageManager` in `package.json`).

```bash
bun install
cp .env.example .env   # add GEMINI_API_KEY (and optional fallback keys)
bun run dev            # http://localhost:3000
```

| Script | Purpose |
|---|---|
| `bun run dev` | Express + Vite dev server |
| `bun run lint` | TypeScript type check |
| `bun run test` | Unit tests (`node --test`, client + server) |
| `bun run build` | Production client build to `dist/` |
| `bun run ci` | lint + test + build (what CI runs) |
| `NODE_ENV=production node server.ts` | Serve the production build |

## Security model

- **Authentication fails closed.** Every `/api/*` AI route and both live
  WebSockets require a verified Firebase ID token. In production, if Firebase
  Admin cannot be configured the server returns `503` rather than serving
  unauthenticated traffic. `AUTH_DISABLED=true` works only outside production.
- **WebSocket auth uses a first-frame handshake** (`{"type":"auth","token":…}`)
  so ID tokens never appear in URLs or access logs. Sockets are limited by
  origin, frame size, message rate, idle timeout, max duration and per-user
  concurrency.
- **Per-user rate limits** (token bucket) on every paid AI route, plus an
  hourly ceiling. The store is in-memory: with more than one instance, each
  instance enforces its own budget. Move to Redis/Memorystore before scaling out.
- **SSRF protection** for user-supplied URLs (`server/safeFetch.ts`): every
  resolved IP is checked at connect time (defeats DNS rebinding), every
  redirect hop is re-validated, and response bodies are size-capped.
- Firestore rules (`firestore.rules`) enforce per-user isolation; see
  `security_spec.md`.

All tunables are documented in `.env.example`.

## Mobile notes

The app renders edge-to-edge on iOS (`viewport-fit=cover`), so anything pinned
to a screen edge must use the safe-area utilities in `src/index.css`
(`pt-safe`, `pb-safe`, `px-safe`, `h-mobile-nav`, `pb-mobile-nav`). Call/tab
audio capture needs `getDisplayMedia`, which only desktop Chrome/Edge provide;
on phones, use the microphone.
