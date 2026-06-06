---
name: release
description: Cut a new versioned release of the matrix-threema-bridge (e.g. /release 0.2.2). Runs the quality gate and the repo release script via a Haiku-pinned release agent, which bumps the version, tags, and pushes (CI then builds the Docker image + Forgejo release). Use when the user wants to publish a new version.
argument-hint: <X.Y.Z>
---

The user wants to publish a new release. The target version is: `$ARGUMENTS`

Do the following:

1. **Validate the version.** It must be `X.Y.Z` (e.g. `0.2.2`), with NO leading `v`. If `$ARGUMENTS`
   is empty or malformed, ask the user for a valid version (or, if obvious, propose the next patch
   from the current `package.json` version) before continuing.

2. **Make sure the release is ready to be cut.** The release agent only does the *mechanics* (gate +
   version bump + tag + push); it refuses to run on a dirty working tree. So first check
   `git status --porcelain --ignore-submodules=untracked`:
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

4. **Delegate the mechanical release to the Haiku agent.** Spawn the `release-manager` subagent (it is
   pinned to `model: haiku` in its definition — do not override the model) via the Agent tool, with a
   prompt stating the target version, e.g.:
   "Cut release version `<X.Y.Z>` for /home/dev/scm/matrix-threema-bridge. The working tree is
   already clean. Follow your release procedure exactly."
   The agent runs the quality gate and `dev/scripts/release.sh`, which pushes the tag and triggers CI.

5. **Attach the release notes to the Forgejo release.** `dev/scripts/release.sh` only writes a bare
   `vX.Y.Z` tag annotation, and CI's release job creates the Forgejo release with an *empty* body — so
   the description must be set afterwards via the API. After the agent reports the tag was pushed:
   - Poll until the release exists (CI creates it within ~15-30s):
     `curl -s -o /dev/null -w '%{http_code}' https://codeberg.org/api/v1/repos/bstaeheli/matrix-threema-bridge/releases/tags/vX.Y.Z`
     until it returns `200` (give it a couple of minutes; the slow Docker job is separate and need
     not finish first).
   - Then set the title and body with the forgejo MCP tool `mcp__forgejo-codeberg__edit_release`
     (owner `bstaeheli`, repo `matrix-threema-bridge`, the release `id` from the GET above; pass
     `name` = your title and `body` = your notes). This is the "last write" so it won't be clobbered
     by CI's auto-notes step (which already ran).

6. **Relay the result** to the user: quality-gate result, release commit + tag, the release URL
   (`.../releases/tag/vX.Y.Z`), and confirmation the description was set.

Note: a release pushes to `main` and creates a public tag/build/release — that is the whole point and
is authorized by the user invoking `/release`. But if the agent reports a precondition failure (not on
main, behind origin, dirty tree, tag exists), surface it and stop rather than forcing the release.
