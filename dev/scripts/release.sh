#!/usr/bin/env bash
# Release script for the Matrix-Threema bridge.
#
# Usage:  bash dev/scripts/release.sh <X.Y.Z>
# Or:     pnpm release <X.Y.Z>
#
# Bumps the version in both package.json files, commits, creates an annotated
# tag, and pushes. The CI then builds the Docker image and creates a Forgejo
# release automatically.
#
# Do NOT include the 'v' prefix — the script adds it.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# ── Argument validation ───────────────────────────────────────────────────────
VERSION="${1:-}"

if [[ -z "$VERSION" ]]; then
  echo "Usage: bash dev/scripts/release.sh <X.Y.Z>"
  echo "Example: bash dev/scripts/release.sh 0.2.0"
  exit 1
fi

if [[ "$VERSION" == v* ]]; then
  echo "Error: don't include the 'v' prefix — the script adds it."
  echo "Run: bash dev/scripts/release.sh ${VERSION#v}"
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: version must be in X.Y.Z format (e.g. 0.2.0), got: $VERSION"
  exit 1
fi

TAG="v$VERSION"

# ── Preconditions ─────────────────────────────────────────────────────────────
echo "=== Checking preconditions for $TAG ==="

# 1. Working tree must be clean (ignore untracked files inside the
#    vendor/threema-desktop submodule — those are upstream dev artifacts)
if [[ -n "$(git status --porcelain --ignore-submodules=untracked)" ]]; then
  echo "Error: working tree is not clean. Commit or stash changes first."
  git status --short --ignore-submodules=untracked
  exit 1
fi

# 2. Must be on main
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$BRANCH" != "main" ]]; then
  echo "Error: releases must be cut from 'main', currently on '$BRANCH'."
  exit 1
fi

# 3. Must not be behind origin/main (being ahead is fine — we are about to push)
git fetch -q origin main
LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse origin/main)"
MERGE_BASE="$(git merge-base HEAD origin/main)"
if [[ "$MERGE_BASE" != "$REMOTE" ]]; then
  echo "Error: local main is behind origin/main — pull first."
  echo "  local:       $LOCAL"
  echo "  origin/main: $REMOTE"
  exit 1
fi

# 4. Tag must not already exist
if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "Error: tag $TAG already exists."
  exit 1
fi

echo "  ✓ working tree clean"
echo "  ✓ on branch main"
echo "  ✓ in sync with origin/main"
echo "  ✓ tag $TAG does not exist yet"

# ── Bump versions ─────────────────────────────────────────────────────────────
echo
echo "=== Bumping versions to $VERSION ==="

node -e "
const fs = require('fs');
for (const p of ['package.json', 'apps/bridge/package.json']) {
  const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
  pkg.version = '$VERSION';
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
  console.log('  Updated ' + p);
}
"

# ── Commit ────────────────────────────────────────────────────────────────────
echo
echo "=== Committing ==="
git add package.json apps/bridge/package.json
git commit -m "chore: release $TAG"
echo "  ✓ committed"

# ── Tag ───────────────────────────────────────────────────────────────────────
echo
echo "=== Creating annotated tag $TAG ==="
git tag -a "$TAG" -m "$TAG"
echo "  ✓ tagged"

# ── Push ──────────────────────────────────────────────────────────────────────
echo
echo "=== Pushing ==="
git push
git push --tags
echo "  ✓ pushed"

# ── Summary ───────────────────────────────────────────────────────────────────
MINOR="${VERSION%.*}"
echo
echo "╔══════════════════════════════════════════════════════════════════╗"
echo "║  Release $TAG triggered successfully                    "
echo "╠══════════════════════════════════════════════════════════════════╣"
echo "║  CI will build and push Docker images:                          ║"
echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:$VERSION       "
echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:$MINOR         "
echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:latest          ║"
echo "║                                                                  ║"
echo "║  Forgejo release:                                                ║"
echo "║    https://codeberg.org/bstaeheli/matrix-threema-bridge/releases ║"
echo "╚══════════════════════════════════════════════════════════════════╝"
