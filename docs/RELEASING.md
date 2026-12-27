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

1. The workflow derives the version from the tag name (`vX.Y.Z` without the `v`).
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
| Push tag `vX.Y.Z`   | Docker images `:X.Y.Z`, `:X.Y`, `:latest` on `ghcr.io` + GitHub release with auto-generated notes |

## Cutting a release

Direct pushes to `main` are blocked and PRs are squash-merged, so a release has two phases. The
release script validates the preconditions of each. **Do not include the `v` prefix**, the script
adds it.

1. Bump the version. This creates and pushes the branch `release/vX.Y.Z` with the commit
   `chore: release vX.Y.Z` (root `package.json` and `apps/bridge/package.json`):

   ```bash
   pnpm release bump 0.7.0
   ```

2. Open a PR titled `chore: release vX.Y.Z`, wait for the checks and squash-merge it:

   ```bash
   gh pr create --base main --head release/v0.7.0 --title "chore: release v0.7.0" --body ""
   gh pr checks release/v0.7.0 --watch
   gh pr merge release/v0.7.0 --squash
   ```

3. Tag the merged commit. This creates and pushes the annotated tag `vX.Y.Z`:

   ```bash
   git checkout main && git pull
   pnpm release tag 0.7.0
   ```

The CI then runs tests, builds and pushes the Docker image, and creates a GitHub release with
auto-generated notes. Check progress under **Actions** and the result under **Releases** and
**Packages** in the GitHub project.

## CI prerequisites

The workflows in `.github/workflows/` run on GitHub-hosted runners and need no secrets:

- **Registry and release auth** use the automatic `GITHUB_TOKEN`. Each job requests only the
  permissions it needs (`packages: write` for the image, `contents: write` for the release).
- **Package visibility**: the `matrix-threema-bridge` package must be public for anonymous pulls.
  Check this once after the first release (package settings, **Change visibility**).
- **Actions** are pinned by commit SHA with the version in a comment; update both together.
