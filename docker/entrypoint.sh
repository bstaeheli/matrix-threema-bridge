#!/bin/sh
set -e

# Generate registration.yaml if it doesn't exist.
#
# We reuse the bridge's own, tested --generate-registration mode
# (apps/bridge/src/main.ts) instead of an ad-hoc inline yaml script. That mode
# reads the bridge config (BRIDGE_CONFIG), builds the registration via
# createMatrixAppServiceRegistrationYaml, and writes it to the path configured
# under appservice.registration (resolved against the workspace root; an
# absolute path such as /data/config/registration.yaml is used as-is).
REGISTRATION_PATH="${REGISTRATION_PATH:-/data/config/registration.yaml}"
if [ ! -f "$REGISTRATION_PATH" ]; then
  echo "Generating AppService registration at $REGISTRATION_PATH"
  node apps/bridge/dist/main.js --generate-registration
fi

exec "$@"
