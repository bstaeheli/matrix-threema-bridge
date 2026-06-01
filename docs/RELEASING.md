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
   - the `GET /health` response (`{ "ok": true, "version": "X.Y.Z" }`),
   - the `!threema status` command output (`Bridge version: X.Y.Z`).

## Image tags produced by the pipeline

| Trigger            | Tags pushed to `codeberg.org/bstaeheli/matrix-threema-bridge` |
|--------------------|---------------------------------------------------------------|
| Pull request       | none (build + test only)                                      |
| Push to `main`     | `:edge`, `:sha-<short>`                                        |
| Push tag `vX.Y.Z`  | `:X.Y.Z`, `:X.Y`, `:latest`                                    |

## Cutting a release

```bash
# 1. Bump the version in both manifests
#    - package.json (root)
#    - apps/bridge/package.json
$EDITOR package.json apps/bridge/package.json

# 2. Commit the bump
git commit -am "chore: release vX.Y.Z"

# 3. Tag (annotated) and push
git tag -a vX.Y.Z -m "vX.Y.Z"
git push && git push --tags
```

The `docker` workflow then runs the test job and, on success, builds and pushes
the release images. Verify under **Packages** in the Forgejo project, then deploy
by pulling `codeberg.org/bstaeheli/matrix-threema-bridge:X.Y.Z`.

## CI prerequisites

- A Forgejo runner whose labels match `runs-on` in
  `.forgejo/workflows/docker.yml` (currently `debian`), with a Docker daemon
  available.
- **Registry auth — no secret needed by default.** The workflow pushes with the
  automatic Actions job token (`github.token`) and `permissions: packages: write`.
  Only if your instance restricts package push via the auto token do you need a
  fallback: create a Forgejo access token with scope `write:package`
  (https://codeberg.org/user/settings/applications) and add it as the repo secret
  `REGISTRY_TOKEN` (https://codeberg.org/bstaeheli/matrix-threema-bridge/settings/actions/secrets).
  Optionally set `REGISTRY_USER` (defaults to the pushing user).
- Runner network access to github.com for the `vendor/threema-desktop` submodule
  checkout and the reusable actions.
