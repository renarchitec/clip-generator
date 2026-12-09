# syntax=docker/dockerfile:1
# Build context: repository root. docker build -f apps/landing/Dockerfile -t clipper-landing .
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS pruner
COPY . .
RUN pnpm dlx turbo@2.11.11 prune @clipper/landing --docker

FROM base AS deps
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --frozen-lockfile

FROM deps AS builder
ARG VITE_UMAMI_WEBSITE_ID=""
ARG VITE_UMAMI_SCRIPT_URL=""
ARG VITE_ENABLE_APP_DOWNLOADS=""
ARG VITE_ENABLE_SELF_HOSTED=""
ARG VITE_CMS_URL=""
ENV VITE_UMAMI_WEBSITE_ID=$VITE_UMAMI_WEBSITE_ID
ENV VITE_UMAMI_SCRIPT_URL=$VITE_UMAMI_SCRIPT_URL
ENV VITE_ENABLE_APP_DOWNLOADS=$VITE_ENABLE_APP_DOWNLOADS
ENV VITE_ENABLE_SELF_HOSTED=$VITE_ENABLE_SELF_HOSTED
ENV VITE_CMS_URL=$VITE_CMS_URL
COPY --from=pruner /app/out/full/ .
COPY --from=pruner /app/CHANGELOG.md ./CHANGELOG.md
RUN pnpm --filter @clipper/landing build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=80 \
    HOSTNAME=0.0.0.0
RUN apk add --no-cache libcap \
    && setcap 'cap_net_bind_service=+ep' /usr/local/bin/node
COPY --from=builder --chown=node:node /app/apps/landing/dist ./dist
COPY --chown=node:node apps/landing/server.mjs ./server.mjs
COPY --chown=node:node apps/landing/seo-data.json ./seo-data.json
USER node
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 80) + "/robots.txt").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
CMD ["node", "server.mjs"]
