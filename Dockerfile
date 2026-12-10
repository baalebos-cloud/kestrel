# syntax=docker/dockerfile:1.7

# ---- Build: install everything, typecheck-free Vite production build ----
FROM oven/bun:1.4.4 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

# ---- Runtime dependencies only ----
FROM oven/bun:1.4.4 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- Runtime: Node (native TS type stripping), non-root ----
FROM node:22-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app

COPY --from=deps  --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json server.ts firebase-applet-config.json ./
COPY --chown=node:node server ./server
# The server imports shared types, schemas and utilities from src/.
COPY --chown=node:node src/types.ts ./src/types.ts
COPY --chown=node:node src/shared ./src/shared
COPY --chown=node:node src/utils ./src/utils

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# exec form: node is PID 1 and receives SIGTERM directly for graceful drain.
CMD ["node", "server.ts"]
