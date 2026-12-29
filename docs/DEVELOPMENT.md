# Development

Day-to-day development guide: devcontainer setup, dev services, and commands. The standing
project rules (architecture, multi-user model, storage, migrations, security) live in
[`AGENTS.md`](../AGENTS.md) — read them before implementation work.

## Setup

The bridge is developed in a VS Code devcontainer that bundles Synapse and PostgreSQL as
sibling services (`.devcontainer/bridge-dev/`).

1. Clone with submodules:

   ```bash
   git clone --recursive https://github.com/bstaeheli/matrix-threema-bridge.git
   cd matrix-threema-bridge
   ```

2. Run the one-time setup **from the host** (requires Docker + Compose; idempotent, safe to
   re-run). It creates the required directories, starts PostgreSQL and Synapse, generates the
   dev `homeserver.yaml`, and creates a Matrix admin user:

   ```bash
   dev/scripts/setup-dev.sh
   ```

3. Open the repository in VS Code and select the **"Matrix-Threema Bridge Dev"** devcontainer
   (`.devcontainer/bridge-dev/`). Do **not** modify the upstream devcontainer under
   `.devcontainer/` — it is used by Threema Desktop maintainers and must stay merge-compatible.

4. Adjust `dev/config/bridge.dev.yaml`. The setup script created it from `bridge.dev.yaml.example` with
   random tokens. If you copy the example yourself, replace the tokens, or the bridge does not start.
   Never commit `bridge.dev.yaml` (it contains secrets).

5. After the first bridge start, register the AppService with the local Synapse:

   ```bash
   dev/scripts/register-bridge.sh
   ```

## Dev services

| Service    | From the container      | From the host           | Credentials                                          |
| ---------- | ----------------------- | ----------------------- | ---------------------------------------------------- |
| PostgreSQL | `postgres:5432`         | `localhost:5432`        | `bridge` / `bridge_dev`, db `matrix_threema_bridge`  |
| Synapse    | `http://synapse:8008`   | `http://localhost:8008` | `@admin:localhost` / `dev-admin-password`            |

- **Threema environment**: prefer `sandbox` (`TURBO_BUILD_ENVIRONMENT=sandbox`) when sandbox app
  builds are available. Normal Threema apps only pair against `live`, so dev/test setups may use
  `threema.environment: live` only with dedicated test identities (separate Threema IDs, e.g. on a
  second phone). Never pair a personal or production identity to a dev/test setup.
- **Double-puppet (dev)**: dev Synapse needs `dev/synapse/appservices/doublepuppet.yaml` (`id:
  doublepuppet`, `url: null`, `as_token` = `double_puppet.as_token` from `bridge.dev.yaml`, random
  `hs_token` and `sender_localpart`, `rate_limited: false`, non-exclusive users namespace
  `@.*:localhost`) listed in Synapse `app_service_config_files`. `dev/scripts/register-bridge.sh`
  generates and wires it (never overwrites). Without it, the homeserver refuses the token with 401
  `M_UNKNOWN_TOKEN`, the owner gets a notice, and their own phone-sent messages are skipped.
- **Real Threema pairing** requires a physical device with the Threema app. This cannot be
  emulated.
- **Database inspection**: `docker compose exec postgres psql -U bridge -d matrix_threema_bridge`
  from the host. No psql installation in the devcontainer is required.

## Commands

```sh
pnpm run build:bridge   # compile TypeScript
pnpm run test:bridge    # run the test suite
pnpm run dev:bridge     # run the bridge from source
pnpm run start:bridge   # run the compiled bridge

pnpm run lint           # eslint
pnpm run format:check   # prettier

pnpm run check:threema-upstream-deps    # verify the vendored Desktop dependency context
pnpm run install:threema-upstream-deps  # controlled install of upstream native/WASM deps

# Generate the AppService registration file and exit:
pnpm run start:bridge -- --generate-registration
```

`pnpm build:bridge` and `pnpm test:bridge` must both be green before a change is considered
done.

## Start and stop the dev bridge

`dev/scripts/dev-bridge.sh status|stop|start|restart [checkout]` controls a bridge that runs directly on the
host. It finds the bridge through its port, sends SIGTERM to the main process (a signal to the `pnpm dev:bridge`
parent does not stop it) and waits until the workers and the port are gone. `start` returns when all stored
sessions are connected, and prints the log file.

With the path of a git worktree, the bridge runs the code of that worktree with the dev setup of the main
checkout: `start` links `.env` and the two config files, and uses the vendor tree of the worktree if it has one,
else that of the main checkout. It refuses if the worktree uses or expects another `vendor/threema-desktop` commit
than the main checkout has, because that version could migrate the shared Threema profiles for good. Changed files
in the vendor tree only give a warning. This protects worktrees only: a separate clone is not compared with your
main checkout, so do not use the config of the main checkout there.

```sh
pnpm install --frozen-lockfile                         # once in the worktree
dev/scripts/dev-bridge.sh restart /path/to/worktree
pnpm live-smoke                                        # tests the running bridge, from any checkout
dev/scripts/dev-bridge.sh restart /path/to/main/checkout
```

A worktree with a new schema migration changes the shared dev database for good. Older code then runs against
the newer schema.

## Live smoke test

`pnpm live-smoke` drives two paired dev logins, `@testuser:localhost` (Alice) and
`@testuser2:localhost` (Bob), through the Matrix client API, and checks that each action of one arrives
through Threema in the other's portal. The dev bridge must be running, and each user needs a 1:1 portal with
the other. A run takes about 10 seconds, with `--restart` about 30.

**Use dedicated test identities only.** The messages go through the live Threema servers.

| Scenario                                          | Covered                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Text both ways, reply, reaction add and withdraw  | always                                                                                  |
| Read receipt, edit, delete, image, file           | always                                                                                  |
| Isolation                                         | always: no run event in another room of either user, none from a wrong sender, none twice |
| Restart persistence                               | only with `--restart`, else `SKIP`: restarts the bridge, then replies to older messages  |
| Pairing, actions on the phone (double puppeting)  | manual, they need a phone                                                               |
| Groups                                            | manual, see below                                                                       |

| Variable                                                     | Meaning                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| `LIVE_SMOKE_ALICE_THREEMA_ID`, `LIVE_SMOKE_BOB_THREEMA_ID`   | Threema IDs of the two test identities (required)                   |
| `LIVE_SMOKE_ALICE_PASSWORD`, `LIVE_SMOKE_BOB_PASSWORD`       | Matrix passwords, required for the first run                        |
| `LIVE_SMOKE_ALICE_TOKEN`, `LIVE_SMOKE_BOB_TOKEN`             | Matrix access tokens, used instead of password and saved session    |
| `LIVE_SMOKE_SESSION_FILE`                                    | Saved sessions (default `~/.local/state/matrix-threema-bridge/live-smoke.json`) |
| `LIVE_SMOKE_HS`                                              | Homeserver URL (default `http://localhost:8008`)                    |
| `LIVE_SMOKE_DB`                                              | Bridge PostgreSQL URL (default: the dev database on `localhost`)    |
| `LIVE_SMOKE_TIMEOUT_MS`                                      | Wait per expected event (default `30000`)                           |

The first run logs in with the passwords and saves the two access tokens outside the repository, readable
only by you (mode 600). Later runs need no password and do not hit Synapse's login rate limit. If a login is
rate-limited, the script waits as long as Synapse asks. To end the sessions, sign out the device
`live-smoke` of both users and delete the file. Keep the variables in the git-ignored `.envrc`; never commit
tokens or passwords.

The script sends only to the 1:1 chats of the two test identities, and stops if an ID is not the one that the user is
linked to. It cannot see Threema's own member list of a
group, so a message to a group could reach real people. Test groups by hand, in a group whose members you know.

The exit code is `0` if no scenario fails, `1` if one fails and `2` if the setup fails.

## Upstream Threema Desktop dependencies

`vendor/threema-desktop` (pinned to upstream tag `v2.0-beta68`) is its own pnpm workspace and
declares its own package manager (`pnpm@11.26.0`, `engineStrict: true`, Node.js `24.22.1`). The
repository root stays on pnpm 10; only the vendor install uses pnpm 11, run through `npx`:

```sh
cd vendor/threema-desktop
npx --yes pnpm@11.26.0 install --frozen-lockfile --ignore-scripts
npx --yes pnpm@11.26.0 rebuild -r argon2 better-sqlcipher   # native addons used by the backend
```

Upstream no longer ships an `.npmrc`; build-script permissions come from `allowBuilds` in its
`pnpm-workspace.yaml` (read by `check:threema-upstream-deps`). The libthreema WASM output
(`packages/libthreema-wasm/libs/libthreema/build/wasm/web/`) must also be present; the Dockerfile
builds it, locally `pnpm run install:threema-upstream-deps` checks for the Rust/WASM toolchain.

The bridge bundles the upstream workspace packages (`@threema/protocol`, `@threema/crypto`,
`@threema/ts-utils`, ...) from source at runtime, so no upstream `tsc`/turbo build is needed.

## Automated dependency updates

Dependabot version updates are configured in [`.github/dependabot.yml`](../.github/dependabot.yml).
Nothing is merged automatically.

| What | When | Pull requests |
| --- | --- | --- |
| pnpm workspace (root, `apps/bridge`) | weekly | minor and patch grouped, production and development separately; majors and `esbuild` one by one |
| `vendor/threema-desktop` submodule | weekly | at most one, prefixed `build(upstream-manual)` |
| Docker base images (except Node) | monthly | grouped; none today, all current base images are Node |
| GitHub Actions | monthly | grouped |

Not covered, update by hand: the Node version (it must match upstream's `engines.node`), pnpm
(`packageManager`, `PNPM_VERSION`, `VENDOR_PNPM_VERSION`), the `WASM_BINDGEN_VERSION` and
`BINARYEN_VERSION` build arguments, the images in the Compose files, and majors of `typescript`,
`@types/node` and `@types/express`.

A `build(upstream-manual)` PR only says that upstream's `stable` branch has moved. **Do not merge it
as it is**, even with green checks: they do not cover pairing, the profile database migrations or the
Docker image. Close it, or use it as the reminder to do the update by hand: pin a release tag and
follow the update flow in [`ARCHITECTURE.md`](./ARCHITECTURE.md#upstream-merge-strategy) ("Upstream Merge Strategy"),
then verify live.

## Releasing

See [`RELEASING.md`](./RELEASING.md) for the versioning scheme and the release script.
