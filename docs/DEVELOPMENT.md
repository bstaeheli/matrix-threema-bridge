# Development

Day-to-day development guide: devcontainer setup, dev services, and commands. The standing
project rules (architecture, multi-user model, storage, migrations, security) live in
[`AGENTS.md`](../AGENTS.md) — read them before implementation work.

## Setup

The bridge is developed in a VS Code devcontainer that bundles Synapse and PostgreSQL as
sibling services (`.devcontainer/bridge-dev/`).

1. Clone with submodules:

   ```bash
   git clone --recursive https://codeberg.org/bstaeheli/matrix-threema-bridge.git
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

4. Copy `dev/config/bridge.dev.yaml.example` to `dev/config/bridge.dev.yaml` and adjust it.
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
  generates and wires it (never overwrites). Without it, double-puppet login fails with 401
  `M_UNKNOWN_TOKEN` and the owner's own phone-sent messages are silently skipped.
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

## Upstream Threema Desktop dependencies

`vendor/threema-desktop` (pinned to upstream tag `v2.0-beta66`) is its own pnpm workspace and
declares its own package manager (`pnpm@11.15.1`, `engineStrict: true`, Node.js `22.17.0`). The
repository root stays on pnpm 10; only the vendor install uses pnpm 11, run through `npx`:

```sh
cd vendor/threema-desktop
npx --yes pnpm@11.15.1 install --frozen-lockfile --ignore-scripts
npx --yes pnpm@11.15.1 rebuild -r argon2 better-sqlcipher   # native addons used by the backend
```

Upstream no longer ships an `.npmrc`; build-script permissions come from `allowBuilds` in its
`pnpm-workspace.yaml` (read by `check:threema-upstream-deps`). The libthreema WASM output
(`packages/libthreema-wasm/libs/libthreema/build/wasm/web/`) must also be present; the Dockerfile
builds it, locally `pnpm run install:threema-upstream-deps` checks for the Rust/WASM toolchain.

The bridge bundles the upstream workspace packages (`@threema/protocol`, `@threema/crypto`,
`@threema/ts-utils`, ...) from source at runtime, so no upstream `tsc`/turbo build is needed.

## Releasing

See [`RELEASING.md`](./RELEASING.md) for the versioning scheme and the release script.
