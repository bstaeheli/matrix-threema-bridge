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

- **Threema environment**: always `sandbox` during development
  (`TURBO_BUILD_ENVIRONMENT=sandbox`). Never use `live` against a test setup.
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

## Releasing

See [`RELEASING.md`](./RELEASING.md) for the versioning scheme and the release script.
