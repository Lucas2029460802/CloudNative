# syntax=docker/dockerfile:1
# Backend API image. Build context: repository root (see compose.yaml).

# ---- Build stage: install workspace dependencies and bundle the API ----
FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app

# Copy manifests first so the dependency layer stays cached until they change.
# All workspace manifests are needed for the lockfile to match (--frozen-lockfile).
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN bun install --frozen-lockfile --production --filter @venue/api

COPY packages/contracts/ packages/contracts/
COPY apps/api/ apps/api/
# Bun bundles the API and report worker with their dependencies into dist/server.js and dist/report.js.
RUN bun run --cwd apps/api build

# ---- Runtime stage: Node.js with only the bundle and the SQL migrations ----
FROM node:26.15.0-alpine3.24 AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

COPY --from=build /app/apps/api/dist ./dist
COPY --from=build /app/apps/api/drizzle ./drizzle

# Database settings (DATABASE_URL etc.) come from the environment at run time.
# The official Node.js image provides the unprivileged "node" user.
# The Kubernetes pods set runAsUser: 1000, so the kubelet never has to resolve the name.
# hadolint ignore=DL3066
USER node
# 3000: HTTP API; 9464: Prometheus metrics (/metrics).
EXPOSE 3000 9464
CMD ["node", "dist/server.js"]
