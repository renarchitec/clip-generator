# syntax=docker/dockerfile:1

# Build context harus root repo: turbo prune butuh seluruh workspace.
# Jalankan: docker build -f apps/telegram-bot/Dockerfile -t clipper-telegram-bot .
# Bot memakai long polling, jadi tidak ada port yang dibuka.

FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS pruner
COPY . .
RUN pnpm dlx turbo@2.11.11 prune telegram-bot --docker

FROM base AS deps
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY --from=pruner /app/out/full/ .
RUN pnpm --filter telegram-bot build

FROM node:22-slim AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /app/ .
USER node
CMD ["node", "apps/telegram-bot/dist/index.js"]
