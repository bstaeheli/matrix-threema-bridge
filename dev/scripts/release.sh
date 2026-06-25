#!/usr/bin/env bash
# Release script for the Matrix-Threema bridge.
#
# Two phases, because direct pushes to `main` are blocked by branch protection
# and the version bump lands via a SQUASH PR (which rewrites the commit SHA):
#
#   bash dev/scripts/release.sh bump <X.Y.Z>
#     Phase 1 — bump the version on a `release/vX.Y.Z` branch, commit, push.
#     You then open a PR and squash-merge it into main.
#
#   bash dev/scripts/release.sh tag <X.Y.Z>
#     Phase 2 — AFTER the bump PR is squash-merged: tag the real main commit and
#     push the tag. CI then builds the Docker image and the Forgejo release.
#
# Why tag in phase 2 and not phase 1: if we tagged the local release commit
# before the squash-merge (the old single-shot behaviour), the tag pointed at
# the pre-squash commit — which never enters main's history. The result was an
# orphaned tag and a wrong `git describe` (main appeared to descend from the
# previous release). Tagging main HEAD after the merge keeps the tag on a commit
# that is actually in main.
#
# Do NOT include the 'v' prefix — the script adds it.
#
# Usage:  bash dev/scripts/release.sh <bump|tag> <X.Y.Z>
# Or:     pnpm release <bump|tag> <X.Y.Z>

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# ── Argument validation ───────────────────────────────────────────────────────
PHASE="${1:-}"
VERSION="${2:-}"

usage() {
  echo "Usage: bash dev/scripts/release.sh <bump|tag> <X.Y.Z>"
  echo "  bump  Phase 1: bump version on a release/vX.Y.Z branch and push (open a squash PR after)."
  echo "  tag   Phase 2: after the PR is squash-merged, tag main HEAD and push (triggers CI)."
  echo "Example: bash dev/scripts/release.sh bump 0.2.6"
}

if [[ "$PHASE" != "bump" && "$PHASE" != "tag" ]]; then
  echo "Error: first argument must be 'bump' or 'tag', got: '${PHASE:-<empty>}'"
  usage
  exit 1
fi

if [[ -z "$VERSION" ]]; then
  echo "Error: missing version."
  usage
  exit 1
fi

if [[ "$VERSION" == v* ]]; then
  echo "Error: don't include the 'v' prefix — the script adds it."
  echo "Run: bash dev/scripts/release.sh $PHASE ${VERSION#v}"
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: version must be in X.Y.Z format (e.g. 0.2.0), got: $VERSION"
  exit 1
fi

TAG="v$VERSION"
RELEASE_BRANCH="release/$TAG"
MINOR="${VERSION%.*}"

# ── Shared helper: assert package.json files are at $VERSION ───────────────────
assert_package_versions() {
  local expected="$1"
  for p in package.json apps/bridge/package.json; do
    local got
    got="$(node -e "process.stdout.write(require('./$p').version)")"
    if [[ "$got" != "$expected" ]]; then
      echo "Error: $p version is '$got', expected '$expected'."
      return 1
    fi
  done
}

# ══════════════════════════════════════════════════════════════════════════════
# Phase 1 — bump
# ══════════════════════════════════════════════════════════════════════════════
if [[ "$PHASE" == "bump" ]]; then
  echo "=== Phase 1 (bump): preconditions for $TAG ==="

  # 1. Working tree clean (ignore untracked vendor submodule artifacts)
  if [[ -n "$(git status --porcelain --ignore-submodules=untracked)" ]]; then
    echo "Error: working tree is not clean. Commit or stash changes first."
    git status --short --ignore-submodules=untracked
    exit 1
  fi

  # 2. On main
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$BRANCH" != "main" ]]; then
    echo "Error: start the release from 'main', currently on '$BRANCH'."
    exit 1
  fi

  # 3. In sync with origin/main
  git fetch -q origin main
  if [[ "$(git merge-base HEAD origin/main)" != "$(git rev-parse origin/main)" ]]; then
    echo "Error: local main is behind origin/main — pull first."
    exit 1
  fi

  # 4. Tag must not already exist (locally or on origin)
  git fetch -q origin "refs/tags/$TAG" 2>/dev/null || true
  if git rev-parse "$TAG" >/dev/null 2>&1; then
    echo "Error: tag $TAG already exists."
    exit 1
  fi

  # 5. Release branch must not already exist
  if git rev-parse --verify --quiet "$RELEASE_BRANCH" >/dev/null; then
    echo "Error: branch $RELEASE_BRANCH already exists locally."
    exit 1
  fi
  if git ls-remote --exit-code --heads origin "$RELEASE_BRANCH" >/dev/null 2>&1; then
    echo "Error: branch $RELEASE_BRANCH already exists on origin."
    exit 1
  fi

  echo "  ✓ working tree clean"
  echo "  ✓ on branch main, in sync with origin"
  echo "  ✓ tag $TAG does not exist"
  echo "  ✓ branch $RELEASE_BRANCH is free"

  echo
  echo "=== Creating branch $RELEASE_BRANCH and bumping versions to $VERSION ==="
  git checkout -b "$RELEASE_BRANCH"

  node -e "
const fs = require('fs');
for (const p of ['package.json', 'apps/bridge/package.json']) {
  const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
  pkg.version = '$VERSION';
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
  console.log('  Updated ' + p);
}
"

  echo
  echo "=== Committing and pushing ==="
  git add package.json apps/bridge/package.json
  git commit -m "chore: release $TAG"
  git push -u origin "$RELEASE_BRANCH"
  echo "  ✓ pushed $RELEASE_BRANCH"

  echo
  echo "╔══════════════════════════════════════════════════════════════════╗"
  echo "║  Phase 1 done. Next steps:                                         "
  echo "║    1. Open a PR for $RELEASE_BRANCH → main and SQUASH-merge it.    "
  echo "║    2. git checkout main && git pull                                "
  echo "║    3. bash dev/scripts/release.sh tag $VERSION                     "
  echo "╚══════════════════════════════════════════════════════════════════╝"
  exit 0
fi

# ══════════════════════════════════════════════════════════════════════════════
# Phase 2 — tag
# ══════════════════════════════════════════════════════════════════════════════
if [[ "$PHASE" == "tag" ]]; then
  echo "=== Phase 2 (tag): preconditions for $TAG ==="

  # 1. On main
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$BRANCH" != "main" ]]; then
    echo "Error: tag the release from 'main', currently on '$BRANCH'."
    echo "Run: git checkout main && git pull, then re-run."
    exit 1
  fi

  # 2. Working tree clean
  if [[ -n "$(git status --porcelain --ignore-submodules=untracked)" ]]; then
    echo "Error: working tree is not clean."
    git status --short --ignore-submodules=untracked
    exit 1
  fi

  # 3. Up to date with origin/main (the squash-merged bump must be present)
  git fetch -q origin main
  if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
    echo "Error: local main is not equal to origin/main — run 'git pull' first."
    echo "  local:       $(git rev-parse HEAD)"
    echo "  origin/main: $(git rev-parse origin/main)"
    exit 1
  fi

  # 4. The merged commit must already carry the bumped version
  if ! assert_package_versions "$VERSION"; then
    echo "Hint: did the bump PR get squash-merged into main yet? Run phase 1 first."
    exit 1
  fi

  # 5. Tag must not already exist
  git fetch -q origin "refs/tags/$TAG" 2>/dev/null || true
  if git rev-parse "$TAG" >/dev/null 2>&1; then
    echo "Error: tag $TAG already exists."
    exit 1
  fi

  echo "  ✓ on main, equal to origin/main"
  echo "  ✓ package.json files are at $VERSION"
  echo "  ✓ tag $TAG does not exist"

  echo
  echo "=== Creating annotated tag $TAG on $(git rev-parse --short HEAD) and pushing ==="
  git tag -a "$TAG" -m "$TAG"
  git push origin "refs/tags/$TAG"
  echo "  ✓ pushed tag $TAG"

  echo
  echo "╔══════════════════════════════════════════════════════════════════╗"
  echo "║  Release $TAG tagged on main. CI will build and push:             "
  echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:$VERSION          "
  echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:$MINOR            "
  echo "║    codeberg.org/bstaeheli/matrix-threema-bridge:latest            "
  echo "║                                                                   "
  echo "║  Forgejo release:                                                 "
  echo "║    https://codeberg.org/bstaeheli/matrix-threema-bridge/releases  "
  echo "╚══════════════════════════════════════════════════════════════════╝"
  exit 0
fi
