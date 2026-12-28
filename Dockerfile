# syntax=docker/dockerfile:1

FROM node:26.12.0-alpine AS builder
WORKDIR /app

# Install pnpm directly via npm (never corepack, per repository invariants).
RUN npm install -g pnpm@10.33.2

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/client-core/package.json ./packages/client-core/
COPY packages/ui/package.json ./packages/ui/
COPY packages/edu-modules/package.json ./packages/edu-modules/
COPY packages/java-engine/package.json ./packages/java-engine/
COPY packages/sql-engine/package.json ./packages/sql-engine/
COPY packages/stage/package.json ./packages/stage/
COPY packages/cli/package.json ./packages/cli/
COPY apps/backend/package.json ./apps/backend/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps ./apps
COPY scripts ./scripts

# Commit of this build; bug reports name it as the affected version.
ARG OIDE_APP_BUILD_SHA=

# `pnpm prune --prod` would empty the node_modules of the workspace packages, so reinstall instead.
# Without the rm, pnpm would keep the development tools in node_modules/.pnpm.
RUN VITE_APP_BUILD_SHA="$OIDE_APP_BUILD_SHA" pnpm build \
  && find apps/web/dist -type f -name '*.map' -delete \
  && rm -rf node_modules packages/*/node_modules apps/*/node_modules \
  && CI=true pnpm install --prod --frozen-lockfile --offline

FROM node:26.12.0-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    OIDE_HOST=0.0.0.0 \
    OIDE_PORT=5500 \
    OIDE_DATA_DIR=/data \
    OIDE_STATIC_WEB_DIR=/app/apps/web/dist

RUN mkdir -p /data && chown -R node:node /data /app

COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/contracts/package.json ./packages/contracts/
COPY --from=builder --chown=node:node /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder --chown=node:node /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=builder --chown=node:node /app/packages/client-core/package.json ./packages/client-core/
COPY --from=builder --chown=node:node /app/packages/client-core/dist ./packages/client-core/dist
COPY --from=builder --chown=node:node /app/packages/client-core/node_modules ./packages/client-core/node_modules
COPY --from=builder --chown=node:node /app/packages/edu-modules/package.json ./packages/edu-modules/
COPY --from=builder --chown=node:node /app/packages/edu-modules/dist ./packages/edu-modules/dist
COPY --from=builder --chown=node:node /app/packages/edu-modules/node_modules ./packages/edu-modules/node_modules
# java-engine has no runtime dependencies and therefore no node_modules.
COPY --from=builder --chown=node:node /app/packages/java-engine/package.json ./packages/java-engine/
COPY --from=builder --chown=node:node /app/packages/java-engine/dist ./packages/java-engine/dist
COPY --from=builder --chown=node:node /app/packages/sql-engine/package.json ./packages/sql-engine/
COPY --from=builder --chown=node:node /app/packages/sql-engine/dist ./packages/sql-engine/dist
COPY --from=builder --chown=node:node /app/packages/sql-engine/node_modules ./packages/sql-engine/node_modules
COPY --from=builder --chown=node:node /app/packages/stage/package.json ./packages/stage/
COPY --from=builder --chown=node:node /app/packages/stage/dist ./packages/stage/dist
COPY --from=builder --chown=node:node /app/packages/stage/node_modules ./packages/stage/node_modules
COPY --from=builder --chown=node:node /app/packages/ui/package.json ./packages/ui/
COPY --from=builder --chown=node:node /app/packages/ui/dist ./packages/ui/dist
COPY --from=builder --chown=node:node /app/packages/ui/node_modules ./packages/ui/node_modules
COPY --from=builder --chown=node:node /app/apps/backend/package.json ./apps/backend/
COPY --from=builder --chown=node:node /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder --chown=node:node /app/apps/backend/node_modules ./apps/backend/node_modules
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist

ARG OIDE_APP_BUILD_SHA=
ENV OIDE_APP_BUILD_SHA=$OIDE_APP_BUILD_SHA

USER node
EXPOSE 5500

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "import('node:http').then(({default:http})=>{const req=http.get({host:'127.0.0.1',port:Number(process.env.OIDE_PORT||5500),path:'/health/live',headers:{Host:process.env.OIDE_IDE_HOST||'localhost'}},(res)=>{process.exit(res.statusCode===200?0:1)});req.on('error',()=>process.exit(1));})"

CMD ["node", "apps/backend/dist/server.js"]
