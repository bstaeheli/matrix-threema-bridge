# Matrix-Threema Bridge — Production Dockerfile
# Multi-stage build: install deps + compile TypeScript, then copy to slim runtime.

# ---------------------------------------------------------------------------
# Stage 1: Build
# ---------------------------------------------------------------------------
FROM node:22.17.0-bookworm-slim AS builder

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /build

# Copy workspace root
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./

# Copy bridge app
COPY apps/bridge/ apps/bridge/

# Copy vendored Threema Desktop source (needed for esbuild at runtime)
COPY vendor/threema-desktop/ vendor/threema-desktop/

# Install workspace dependencies (bridge + dev deps for build)
RUN pnpm install --frozen-lockfile

# Install upstream Threema Desktop dependencies (tweetnacl, etc.)
RUN cd vendor/threema-desktop && pnpm install --frozen-lockfile --ignore-scripts

# Build TypeScript
RUN pnpm build:bridge

# ---------------------------------------------------------------------------
# Stage 2: Production runtime
# ---------------------------------------------------------------------------
FROM node:22.17.0-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

# Copy workspace root manifests
COPY --from=builder /build/package.json /build/pnpm-lock.yaml /build/pnpm-workspace.yaml /build/tsconfig.base.json ./

# Copy bridge app (compiled JS + package.json)
COPY --from=builder /build/apps/bridge/package.json apps/bridge/package.json
COPY --from=builder /build/apps/bridge/dist/ apps/bridge/dist/

# Copy vendored Threema Desktop source tree (needed by esbuild at runtime for headless backend)
COPY --from=builder /build/vendor/threema-desktop/ vendor/threema-desktop/

# Install production dependencies only
RUN pnpm install --frozen-lockfile --prod

# Ensure upstream Threema deps are present (tweetnacl needed for blob decryption)
RUN cd vendor/threema-desktop && pnpm install --frozen-lockfile --ignore-scripts

# Copy entrypoint
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Create data directories
RUN mkdir -p /data/profiles /data/config && chown -R node:node /data

# Version metadata (injected by the build pipeline; default "dev" for local builds)
ARG BRIDGE_VERSION=dev
ARG VCS_REF=
ARG BUILD_DATE=

LABEL org.opencontainers.image.title="matrix-threema-bridge" \
      org.opencontainers.image.source="https://codeberg.org/bstaeheli/matrix-threema-bridge" \
      org.opencontainers.image.version="${BRIDGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}"

# Runtime configuration
ENV BRIDGE_CONFIG=/data/config/config.yaml
ENV NODE_ENV=production
ENV BRIDGE_VERSION=${BRIDGE_VERSION}

USER node
EXPOSE 9000

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "apps/bridge/dist/main.js"]
