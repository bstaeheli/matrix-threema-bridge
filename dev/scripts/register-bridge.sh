#!/usr/bin/env bash
# Register the bridge AppService with the local Synapse homeserver.
#
# Run this after the bridge has generated its registration.yaml for the first time.
# Copies the registration file into the Synapse appservices directory, patches
# homeserver.yaml if needed, and restarts Synapse.
#
# Usage:
#   dev/scripts/register-bridge.sh [path/to/registration.yaml]
#
# If no path is given, defaults to dev/config/registration.yaml.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/.devcontainer/bridge-dev/docker-compose.yml"
COMPOSE="docker compose -f $COMPOSE_FILE"

REGISTRATION_SOURCE="${1:-$REPO_ROOT/dev/config/registration.yaml}"
APPSERVICES_DIR="$REPO_ROOT/dev/synapse/appservices"
REGISTRATION_DEST="$APPSERVICES_DIR/registration.yaml"

if [ ! -f "$REGISTRATION_SOURCE" ]; then
  echo "ERROR: Registration file not found: $REGISTRATION_SOURCE"
  echo ""
  echo "Generate it first by running:"
  echo "  cd apps/bridge && npx tsx src/main.ts --generate-registration"
  echo "  # or after build: node apps/bridge/dist/main.js --generate-registration"
  echo ""
  echo "Usage: $0 [path/to/registration.yaml]"
  exit 1
fi

echo "=== Registering bridge AppService with Synapse ==="
echo ""

echo "[1/3] Copying registration.yaml to Synapse appservices directory..."
cp "$REGISTRATION_SOURCE" "$REGISTRATION_DEST"
echo "      Written: $REGISTRATION_DEST"

echo "[2/3] Ensuring homeserver.yaml references the AppService registration..."
$COMPOSE exec -T synapse sh -c "
  if grep -q 'app_service_config_files' /data/homeserver.yaml; then
    echo '      app_service_config_files already configured.'
  else
    printf '%s\n' \
      '' \
      'app_service_config_files:' \
      '  - /data/appservices/registration.yaml' \
      >> /data/homeserver.yaml
    echo '      Added app_service_config_files to homeserver.yaml.'
  fi
"

echo "[3/3] Restarting Synapse..."
$COMPOSE restart synapse

echo "      Waiting for Synapse to be healthy..."
for i in $(seq 1 20); do
  if curl -fSs http://localhost:8008/health &>/dev/null; then
    echo "      Synapse ready."
    break
  fi
  [ "$i" -eq 20 ] && { echo "ERROR: Synapse did not restart in time."; exit 1; }
  sleep 5
done

echo ""
echo "AppService registration complete."
echo "You can now start the bridge and use it against the local Synapse."
