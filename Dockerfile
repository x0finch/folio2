# syntax=docker/dockerfile:1

# Build: the whole workspace, so the server bundle can inline every internal package.
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /src
# package.json too: it pins the pnpm version corepack installs and lists the builds pnpm may run.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm fetch --frozen-lockfile
COPY . .
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --offline
# No .git in the build context: the version comes in as an argument (CI passes the tag or commit).
ARG APP_VERSION=unknown
ENV APP_VERSION=${APP_VERSION}
RUN pnpm --filter @folio/web build

# Run: the bundle carries its dependencies, so no node_modules and no package manager here.
FROM node:22-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
RUN echo '{"type":"module"}' > package.json
COPY --from=build --chown=node:node /src/apps/web/dist ./dist
COPY --from=build --chown=node:node /src/apps/web/server.mjs ./server.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.mjs"]
