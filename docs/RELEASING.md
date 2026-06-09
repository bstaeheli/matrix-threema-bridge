# Releasing & Versioning

## Versioning scheme

The bridge uses **Semantic Versioning** (`MAJOR.MINOR.PATCH`) with manually
created, annotated git tags of the form `vX.Y.Z`. The git tag is the single
source of truth for a release.

- **MAJOR** — incompatible config/deployment changes.
- **MINOR** — new features, backwards compatible.
- **PATCH** — bug fixes only.

> The bridge's release version is **separate** from `BUILD_VERSION` in
> `apps/bridge/src/threema/DesktopBackendBuildWiring.ts`. That value is the
> **Threema Desktop client version** reported to Threema's servers (CSP
> client-info, HTTP User-Agent) and shown as the linked-device detail in the
> Threema mobile app. Do **not** couple it to the release version.

## How the version reaches the image

The pipeline injects the release version at image build time — no source file is
rewritten:

1. `docker/metadata-action` derives the version from the git ref.
2. It is passed as the `BRIDGE_VERSION` build-arg.
3. The `Dockerfile` turns it into `ENV BRIDGE_VERSION` and OCI image labels.
4. At runtime `main.ts` reads `process.env.BRIDGE_VERSION` (fallback `"dev"`) and
   surfaces it in:
   - the startup log line (`"Matrix-Threema bridge starting"`),
   - the `!threema status` command output (`Bridge version: X.Y.Z`).

   `GET /health` is an unauthenticated liveness probe and intentionally does **not**
   expose the version.

## What the pipeline creates on a tag push

| Trigger             | What is created                                           |
|---------------------|-----------------------------------------------------------|
| Pull request / main | Tests run only (no image, no release)                     |
| Push tag `vX.Y.Z`   | Docker images `:X.Y.Z`, `:X.Y`, `:latest` + Forgejo release with auto-generated notes |

## Cutting a release

Use the release script — it validates all preconditions and runs every step in order:

```bash
pnpm release 0.2.0
# or directly:
bash dev/scripts/release.sh 0.2.0
```

**Do not include the `v` prefix** — the script adds it.

What the script does:
1. Validates format (`X.Y.Z`), clean working tree, `main` branch, in sync with `origin/main`.
2. Bumps `package.json` (root) and `apps/bridge/package.json` to the new version.
3. Commits: `chore: release vX.Y.Z`.
4. Creates an annotated tag `vX.Y.Z`.
5. Pushes the commit and the tag.

The CI then runs tests, builds the Docker image, and creates a Forgejo release with
auto-generated notes. Check progress under **Actions** and the result under **Releases** and
**Packages** in the Forgejo project.

## CI prerequisites

- A Forgejo runner matching the `runs-on` labels in `.forgejo/workflows/docker.yml`
  (`node-22` for test/release; the image job overrides its container to `docker:cli`
  with a privileged `dind` service — the runner must allow privileged service containers).
- **Registry auth — no secret needed by default.** The workflow pushes with the
  automatic Actions job token (`github.token`) and `permissions: packages: write`.
  Only if your instance restricts package push via the auto token do you need a
  fallback: create a Codeberg access token with scope `write:package`
  (https://codeberg.org/user/settings/applications) and add it as the repo secret
  `REGISTRY_TOKEN` (https://codeberg.org/bstaeheli/matrix-threema-bridge/settings/actions/secrets).
  Optionally set `REGISTRY_USER` (defaults to the pushing user).
- Runner network access to github.com for the `vendor/threema-desktop` submodule
  checkout and the reusable actions.
