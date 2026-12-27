# Matrix-Threema Bridge — Production Dockerfile
# Multi-stage build: install deps + compile TypeScript, then copy to slim runtime.

# ---------------------------------------------------------------------------
# Stage 1: Build
# ---------------------------------------------------------------------------
FROM node:24.22.1-bookworm-slim AS builder

RUN corepack enable && corepack prepare pnpm@10.34.6 --activate

# The vendored Threema Desktop workspace pins its own package manager (packageManager:
# pnpm@11.26.0, engineStrict, pmOnFail: error) and no longer ships an .npmrc. Its install must
# run with exactly that pnpm version; the bridge workspace root stays on its own pnpm.
ARG VENDOR_PNPM_VERSION=11.26.0

WORKDIR /build

# Copy workspace root
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./

# Copy bridge app
COPY apps/bridge/ apps/bridge/

# Copy vendored Threema Desktop source (needed for esbuild at runtime)
COPY vendor/threema-desktop/ vendor/threema-desktop/

# Install workspace dependencies (bridge + dev deps for build)
RUN pnpm install --frozen-lockfile

# Install upstream Threema Desktop dependencies (tweetnacl, etc.) with upstream's pnpm version
RUN cd vendor/threema-desktop \
    && npx --yes "pnpm@${VENDOR_PNPM_VERSION}" install --frozen-lockfile --ignore-scripts

# ---------------------------------------------------------------------------
# Build the upstream libthreema WASM (Rust -> wasm32). The headless backend
# loads packages/libthreema-wasm/.../build/wasm/web/{libthreema.js,libthreema_bg.wasm}
# at runtime; upstream gitignores this build output, so it must be produced at
# image build time (otherwise device pairing fails with "WASM output is missing").
# ---------------------------------------------------------------------------
# Must match the wasm-bindgen crate version in libthreema's Cargo.lock and the
# binaryen (wasm-opt) version upstream uses (.devcontainer/start.sh). Debian's
# binaryen is too old and fails with "error parsing wasm" on modern features.
ARG WASM_BINDGEN_VERSION=0.2.114
ARG BINARYEN_VERSION=124
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates bash build-essential protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

# wasm-opt (binaryen), version-pinned to upstream.
RUN curl -fsSL "https://github.com/WebAssembly/binaryen/releases/download/version_${BINARYEN_VERSION}/binaryen-version_${BINARYEN_VERSION}-x86_64-linux.tar.gz" \
      | tar -xz -C /opt \
    && ln -s "/opt/binaryen-version_${BINARYEN_VERSION}/bin/wasm-opt" /usr/local/bin/wasm-opt

# Rust toolchain. The channel (1.94) and the wasm32 target are taken from the
# package's rust-toolchain.toml and auto-installed by rustup on first use.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none

# wasm-bindgen CLI (prebuilt, version-pinned to the crate).
RUN curl -fsSL "https://github.com/rustwasm/wasm-bindgen/releases/download/${WASM_BINDGEN_VERSION}/wasm-bindgen-${WASM_BINDGEN_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
      | tar -xz -C /usr/local/bin --strip-components=1 \
        "wasm-bindgen-${WASM_BINDGEN_VERSION}-x86_64-unknown-linux-musl/wasm-bindgen"

# cargo build -> wasm-bindgen -> wasm-opt, then drop the large cargo target dir
# so it does not bloat the runtime image (which copies the whole vendor tree).
RUN cd vendor/threema-desktop/packages/libthreema-wasm/libs/libthreema \
    && bash ./tools/build-wasm.sh --target=web --no-container \
    && rm -rf target

# Build TypeScript
RUN pnpm build:bridge

# ---------------------------------------------------------------------------
# Stage 2: Production runtime
# ---------------------------------------------------------------------------
FROM node:24.22.1-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.34.6 --activate

# See the builder stage: the vendor workspace is installed with upstream's pinned pnpm.
ARG VENDOR_PNPM_VERSION=11.26.0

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
RUN cd vendor/threema-desktop \
    && npx --yes "pnpm@${VENDOR_PNPM_VERSION}" install --frozen-lockfile --ignore-scripts

# argon2 and better-sqlcipher (both threema-ch forks) are native node-gyp addons. The
# upstream install above runs with --ignore-scripts (so electron & friends are not
# compiled), which leaves their build/Release/*.node binaries missing. The headless
# backend needs both: key-storage imports argon2 eagerly, and the db factory constructs
# a better-sqlcipher Database during pairing (createFromDeviceJoin). Build exactly these
# two native modules here (toolchain installed and removed in the same layer to keep the
# image slim). They belong to the apps/desktop workspace project, so the rebuild must be
# recursive (pnpm rebuild -r ...); a non-recursive root-scope rebuild silently does
# nothing. The verify both requires argon2 (eager native load) and opens an in-memory
# better-sqlcipher database (its native binding loads lazily, only on construction).
RUN apt-get update && apt-get install -y --no-install-recommends python3 build-essential \
    && (cd vendor/threema-desktop && npx --yes "pnpm@${VENDOR_PNPM_VERSION}" rebuild -r argon2 better-sqlcipher) \
    && node -e "const {createRequire}=require('module'); const {pathToFileURL}=require('url'); const req=createRequire(pathToFileURL('/app/vendor/threema-desktop/apps/desktop/package.json')); req('argon2'); const DB=req('better-sqlcipher'); new DB(':memory:').close(); console.log('argon2 + better-sqlcipher native bindings load OK');" \
    && (apt-get purge -y python3 build-essential && apt-get autoremove -y || true) \
    && rm -rf /var/lib/apt/lists/*

# Copy entrypoint
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Create data directories
RUN mkdir -p /data/profiles /data/config && chown -R node:node /data

# The headless backend loaders bundle the upstream Desktop backend with esbuild at
# runtime and write the bundle into a temp dir inside apps/desktop before importing it
# (the bundle keeps better-sqlcipher/argon2/tweetnacl/libthreema-wasm external, so the
# probe module must resolve them against the upstream node_modules). The container runs
# as uid 1000 (node), so this directory must be writable by that user; otherwise device
# pairing fails with "EACCES ... mkdtemp '.../apps/desktop/.matrix-threema-bridge-...'".
RUN chown node:node /app/vendor/threema-desktop/apps/desktop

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
