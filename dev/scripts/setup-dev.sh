#!/usr/bin/env bash
# One-time development environment setup for the Matrix-Threema bridge.
#
# Run from the repository root BEFORE opening the devcontainer for the first time.
# Safe to re-run — all steps are idempotent.
#
# Requirements on the host:
#   - Docker Desktop (macOS/Windows) or Docker Engine + Compose plugin (Linux)
#   - bash (Git Bash on Windows, or WSL2)
#
# What this script does:
#   1. Creates required host directories.
#   2. Starts PostgreSQL and waits for it to be healthy.
#   3. Generates the Synapse homeserver.yaml (first run only).
#   4. Patches homeserver.yaml with dev-mode settings.
#   5. Starts Synapse and waits for it to be healthy.
#   6. Creates a Matrix admin user for testing.
#   7. Ensures sparse vendored Threema Desktop tooling files are checked out.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/.devcontainer/bridge-dev/docker-compose.yml"
COMPOSE="docker compose -f $COMPOSE_FILE"
SENTINEL="$REPO_ROOT/dev/.synapse-initialized"

cd "$REPO_ROOT"

echo "=== Matrix-Threema Bridge — Dev Environment Setup ==="
echo ""

# ── Step 1: directories ───────────────────────────────────────────────────────
echo "[1/5] Creating required directories..."
mkdir -p \
  dev/synapse/appservices \
  dev/config \
  "$HOME/.local/share/threema-desktop-devcontainer/ThreemaDesktop"
# Place a gitkeep so the appservices directory is tracked.
touch dev/synapse/appservices/.gitkeep

if [ ! -f dev/config/bridge.dev.yaml ]; then
  random_token() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
  sed -e "s/^  as_token: REPLACE_WITH_RANDOM_TOKEN$/  as_token: $(random_token)/" \
    -e "s/^  hs_token: REPLACE_WITH_RANDOM_TOKEN$/  hs_token: $(random_token)/" \
    dev/config/bridge.dev.yaml.example > dev/config/bridge.dev.yaml
  echo "      Created dev/config/bridge.dev.yaml from the example, with new tokens."
fi

git -C vendor/threema-desktop sparse-checkout add \
  .nvmrc \
  pnpm-lock.yaml >/dev/null

# ── Step 2: PostgreSQL ────────────────────────────────────────────────────────
echo "[2/5] Starting PostgreSQL..."
$COMPOSE up -d postgres

echo "      Waiting for PostgreSQL to be healthy..."
for i in $(seq 1 30); do
  if $COMPOSE exec -T postgres pg_isready -U bridge -d matrix_threema_bridge &>/dev/null; then
    echo "      PostgreSQL ready."
    break
  fi
  [ "$i" -eq 30 ] && { echo "ERROR: PostgreSQL did not become healthy in time."; exit 1; }
  sleep 2
done

# ── Step 3 & 4: Synapse first-time init ──────────────────────────────────────
if [ -f "$SENTINEL" ]; then
  echo "[3/5] Synapse already initialized — skipping generate."
else
  echo "[3/5] Generating Synapse configuration (one-time)..."
  $COMPOSE run --rm \
    -e SYNAPSE_SERVER_NAME=localhost \
    -e SYNAPSE_REPORT_STATS=no \
    synapse generate

  echo "[4/5] Patching homeserver.yaml with dev-mode settings..."
  $COMPOSE run --rm --entrypoint="" synapse sh -c "
    printf '%s\n' \
      '' \
      '# ── Dev-mode overrides — DO NOT USE IN PRODUCTION ──' \
      'enable_registration: true' \
      'enable_registration_without_verification: true' \
      'registration_shared_secret: dev-only-change-in-production' \
      'suppress_key_server_warning: true' \
      >> /data/homeserver.yaml
    echo 'homeserver.yaml patched.'
  "
  touch "$SENTINEL"
fi

# ── Step 5: start Synapse ─────────────────────────────────────────────────────
echo "[5/5] Starting Synapse..."
$COMPOSE up -d synapse

echo "      Waiting for Synapse to be healthy (up to 120 s)..."
for i in $(seq 1 24); do
  if curl -fSs http://localhost:8008/health &>/dev/null; then
    echo "      Synapse ready."
    break
  fi
  [ "$i" -eq 24 ] && { echo "ERROR: Synapse did not become healthy in time."; exit 1; }
  sleep 5
done

# ── Create admin user ─────────────────────────────────────────────────────────
echo ""
echo "Creating Matrix admin user @admin:localhost ..."
$COMPOSE exec -T synapse register_new_matrix_user \
  -c /data/homeserver.yaml \
  -u admin \
  -p "dev-admin-password" \
  --admin \
  http://localhost:8008 2>&1 | grep -v "already exists" || true

echo ""
echo "╔══════════════════════════════════════════════════════╗"
echo "║  Dev environment is ready!                           ║"
echo "╠══════════════════════════════════════════════════════╣"
echo "║  PostgreSQL:   localhost:5432                        ║"
echo "║  Synapse:      http://localhost:8008                 ║"
echo "║  Matrix admin: @admin:localhost / dev-admin-password ║"
echo "╠══════════════════════════════════════════════════════╣"
echo "║  Next steps:                                         ║"
echo "║  1. Open VS Code → select 'Matrix-Threema Bridge     ║"
echo "║     Dev' devcontainer.                               ║"
echo "║  2. Inside container: pnpm install                   ║"
echo "║     (corepack runs the root packageManager pnpm 10)  ║"
echo "║  3. Install upstream deps:                           ║"
echo "║     pnpm install:threema-upstream-deps               ║"
echo "║  4. Build/test:                                      ║"
echo "║     pnpm build:bridge                                ║"
echo "║     pnpm test:bridge                                 ║"
echo "║  5. Run G3 preflight:                                ║"
echo "║     pnpm dev:bridge --                               ║"
echo "║       --check-threema-backend-host                   ║"
echo "╚══════════════════════════════════════════════════════╝"
