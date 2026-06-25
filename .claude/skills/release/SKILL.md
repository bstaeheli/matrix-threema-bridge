---
name: release
description: Cut a new versioned release of the matrix-threema-bridge (e.g. /release 0.2.2). Two phases — a Haiku release agent runs the quality gate and bumps the version on a release branch (phase 1), you squash-merge that PR, then tag the merged main commit (phase 2), which triggers CI to build the Docker image + Forgejo release. Use when the user wants to publish a new version.
argument-hint: <X.Y.Z>
---

The user wants to publish a new release. The target version is: `$ARGUMENTS`

Do the following:

1. **Validate the version.** It must be `X.Y.Z` (e.g. `0.2.2`), with NO leading `v`. If `$ARGUMENTS`
   is empty or malformed, ask the user for a valid version (or, if obvious, propose the next patch
   from the current `package.json` version) before continuing.

   **Why two phases:** direct pushes to `main` are blocked by branch protection, and the version
   bump lands via a SQUASH PR — which rewrites the commit SHA. If the tag were created before the
   merge (the old single-shot behaviour) it would point at the pre-squash commit, which never
   enters main's history (orphaned tag, wrong `git describe`). So the tag is created in phase 2, on
   the actual merged main commit. See [[release-push-blocked-by-protection]].

2. **Make sure the release is ready to be cut.** The release agent only does phase-1 *mechanics*
   (gate + version bump on a release branch); it refuses to run on a dirty working tree. So first
   check `git status --porcelain --ignore-submodules=untracked`:
   - If there are uncommitted changes that belong in this release, that is a judgment call — commit
     them yourself with a good message (or confirm the split/message with the user) BEFORE delegating.
     Never stage `vendor/threema-desktop` or the gitignored `dev/config/registration.yaml` /
     `dev/config/bridge.dev.yaml` (secrets).
   - If the tree is already clean, proceed directly.

3. **Compose the release notes.** This is your job (it needs judgment) — do NOT delegate it to the
   Haiku agent. Read what changed since the previous tag and write a human-facing description:
   - `git describe --tags --abbrev=0` to find the previous tag, then
     `git log <prev-tag>..HEAD --oneline` and skim the diff/commit bodies for the substance.
   - Match the style of the existing Forgejo releases (a one-line summary as the **title**, then a
     short intro line, then `## Highlights`, and `## Upgrade notes` when there are migrations,
     config/registration changes, or limitations). Look at the v0.2.0 / v0.2.1 release bodies on
     `https://codeberg.org/bstaeheli/matrix-threema-bridge/releases` for the template.
   - Keep it accurate — call out new config keys, required registration regeneration
     (`push_ephemeral` etc.), DB migrations, and known limitations.

4. **Phase 1 — delegate the gate + version bump to the Haiku agent.** Spawn the `release-manager`
   subagent (it is pinned to `model: haiku` in its definition — do not override the model) via the
   Agent tool, with a prompt stating the target version, e.g.:
   "Run phase 1 of release `<X.Y.Z>` for /home/dev/scm/matrix-threema-bridge. The working tree is
   already clean. Follow your release procedure exactly."
   The agent runs the quality gate and `dev/scripts/release.sh bump X.Y.Z`, which creates branch
   `release/vX.Y.Z` with the version bump and pushes it. It does NOT tag or push to main.
   - If the agent reports a precondition failure (not on main, behind origin, dirty tree, tag/branch
     exists) or a failing gate, surface it and STOP — do not force the release.

5. **Open and squash-merge the bump PR.** Once the agent confirms `release/vX.Y.Z` is pushed:
   - Create the PR with `mcp__forgejo-codeberg__create_pull_request` (owner `bstaeheli`, repo
     `matrix-threema-bridge`, head `release/vX.Y.Z`, base `main`, title `chore: release vX.Y.Z`).
   - Wait until its checks are green (branch protection requires it; squash-merging early returns a
     405). Poll `mcp__forgejo-codeberg__get_pull_request_by_index` / the commit status until success.
   - Squash-merge it: `mcp__forgejo-codeberg__merge_pull_request` with `Do: "squash"`.

6. **Phase 2 — tag the merged main commit.** Sync local main and tag it (this triggers CI):
   - `git checkout main && git pull` (local main must now equal origin/main with the bump commit).
   - Run `bash dev/scripts/release.sh tag X.Y.Z`. It asserts the merged `package.json` is at X.Y.Z,
     creates the annotated tag on main HEAD, and pushes it. CI (`.forgejo/workflows/docker.yml`,
     triggered on `tags: ["v*"]`) then builds the Docker image and creates the Forgejo release.
   - If the script aborts (main not synced, version mismatch, tag exists), surface it and STOP.

7. **Attach the release notes to the Forgejo release.** `release.sh tag` only writes a bare `vX.Y.Z`
   tag annotation, and CI's release job creates the Forgejo release with an *empty* body — so the
   description must be set afterwards via the API. After the tag is pushed:
   - Poll until the release exists (CI creates it within ~15-30s):
     `curl -s -o /dev/null -w '%{http_code}' https://codeberg.org/api/v1/repos/bstaeheli/matrix-threema-bridge/releases/tags/vX.Y.Z`
     until it returns `200` (give it a couple of minutes; the slow Docker job is separate and need
     not finish first).
   - Then set the title and body with the forgejo MCP tool `mcp__forgejo-codeberg__edit_release`
     (owner `bstaeheli`, repo `matrix-threema-bridge`, the release `id` from the GET above; pass
     `name` = your title and `body` = your notes). This is the "last write" so it won't be clobbered
     by CI's auto-notes step (which already ran).

8. **Relay the result** to the user: quality-gate result, the bump PR URL, the tagged main commit +
   tag, the release URL (`.../releases/tag/vX.Y.Z`), and confirmation the description was set.

Note: a release creates a public tag/build/release — that is the whole point and is authorized by the
user invoking `/release`. The version bump reaches `main` via a squash PR (phase 1 + 5), never a direct
push. If any step reports a precondition failure, surface it and stop rather than forcing the release.
