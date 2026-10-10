# IMPORTANT: This Dockerfile does NOT currently produce a fully working bridge image.
#
# The bridge uses vendor/threema-desktop at runtime (esbuild compiles its TypeScript sources
# on first use and loads native modules: better-sqlcipher, argon2, @threema/libthreema-wasm).
# Those vendor sources and their node_modules (~725 MB) are not yet included here.
#
# For development and self-hosted use, run the bridge via the docker-compose service in
# .devcontainer/bridge-dev/docker-compose.yml (the "bridge" service mounts the full repo,
# making vendor sources available at runtime without any image-size penalty).
#
# To run the bridge service:
#   THREEMA_KEY_STORAGE_PASSWORD=... docker compose \
#     -f .devcontainer/bridge-dev/docker-compose.yml up bridge
#
# Set UPSTREAM_ROOT env var (default: auto-detected from __dirname) to override the vendor path.
#
# A self-contained production image is a future task.
FROM node:22.17.0-alpine AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /workspace

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/bridge/package.json apps/bridge/tsconfig.json ./apps/bridge/

RUN pnpm install --frozen-lockfile --filter @matrix-threema-bridge/bridge...

COPY apps/bridge/src ./apps/bridge/src

RUN pnpm --filter @matrix-threema-bridge/bridge build \
 && pnpm deploy --filter @matrix-threema-bridge/bridge --prod /out

FROM node:22.17.0-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV BRIDGE_CONFIG=/config/bridge.yaml

RUN addgroup -S bridge && adduser -S -G bridge bridge

COPY --from=build /out/dist ./dist
COPY --from=build /out/node_modules ./node_modules

RUN printf '{"type":"module"}\n' > package.json \
 && chown -R bridge:bridge /app

USER bridge

EXPOSE 9000

CMD ["node", "dist/main.js"]
