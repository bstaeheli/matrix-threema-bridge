# Matrix Threema Bridge

A headless, multi-user Matrix Application Service bridge for Threema, built on top of the official
[`threema-desktop`](https://github.com/threema-ch/threema-desktop) codebase.

The project goal is to bridge Matrix accounts and Threema identities without reimplementing the
Threema protocol, secondary-device pairing, cryptography, local storage, or synchronization logic.
Instead, the bridge should reuse the existing Threema Desktop backend logic as much as possible and
add a thin Matrix bridge layer around it.

## Core Goals

- Run as a headless Node.js service, not as a headless Electron application.
- Use Threema Desktop as an upstream fork/vendor project.
- Keep upstream changes small so updates from `threema-ch/threema-desktop` can be merged regularly.
- Use [`matrix-appservice-bridge`](https://github.com/matrix-org/matrix-appservice-bridge) for the
  Matrix Application Service side.
- Support multiple Matrix users, where each Matrix user can link their own Threema identity as a
  secondary device.
- Avoid reverse engineering and avoid custom Threema protocol implementations.
- Bridge 1:1 and group chats with text and media in both directions.

## Non-Goals

- No custom implementation of Threema pairing, cryptography, transport, or message protocol.
- No UI automation of the Threema Desktop Electron app.
- No Playwright, Puppeteer, or desktop-window control.
- No Go implementation modeled after mautrix bridges.
- No deep fork of Threema Desktop internals unless absolutely necessary.

## Repository Layout

The bridge is a standalone pnpm app; the official Threema Desktop source is pulled in as a git
submodule under `vendor/threema-desktop` (tracking `threema-ch/threema-desktop` `stable`) and used
as a build/runtime dependency, not modified in place.

```text
matrix-threema-bridge/
├── apps/
│   └── bridge/                 # The headless Matrix-Threema bridge (all bridge code)
├── vendor/
│   └── threema-desktop/        # Upstream Threema Desktop (git submodule, pinned)
├── docs/                       # DEPLOYMENT.md, RELEASING.md
├── dev/                        # Devcontainer/dev config and scripts
├── .forgejo/workflows/         # CI pipeline (build + test + image push)
├── Dockerfile
├── README.md  ARCHITECTURE.md  PROJECTPLAN.md  AGENTS.md  LICENSE.md
```

All bridge code lives in `apps/bridge`. Upstream Threema Desktop files are used through bridge-owned
adapters and a headless runtime loader; they are not edited beyond what a small export or build hook
requires.

## Multi-User Model

The bridge is intended to serve multiple Matrix users from one Application Service instance.

Each Matrix user can have an independent Threema bridge session:

```text
@alice:example.org ── linked to ── Alice's Threema secondary device profile
@bob:example.org   ── linked to ── Bob's Threema secondary device profile
@carol:example.org ── linked to ── Carol's Threema secondary device profile
```

Each linked user gets:

- Their own Threema runtime profile, initially stored in a per-user filesystem directory because
  Threema Desktop currently uses filesystem-backed profile/key storage.
- Their own key storage.
- Their own device pairing lifecycle.
- Their own Matrix-to-Threema room mappings.
- Their own remote contact ghost users and event mappings.

The Application Service process is shared, but Threema sessions must be isolated per Matrix user.

Bridge metadata must not be tied to the filesystem. User/session/room/event mappings should go
through a database abstraction that supports PostgreSQL as a first-class backend.

## Mautrix-Inspired Concepts

The bridge should follow the same broad model used by mautrix bridges:

- A Matrix Application Service controls a namespace of ghost users.
- A real Matrix user can create a remote-network login.
- A remote-network login owns portals, contacts, message mappings, and connection state.
- PostgreSQL should be supported for multi-user deployments; SQLite is acceptable only for small
  development or single-user setups.
- Optional Matrix-side double puppeting can be added later, but the MVP should not depend on it.

For this bridge, a "remote-network login" corresponds to one Matrix user's Threema secondary-device
session.

## Features

Implemented and verified end-to-end:

- Multi-user account provisioning; each Matrix user links their own Threema secondary device.
- Matrix management room commands: `pair`, `help`, `status`, `stop-pairing`, `unpair`, `repair-rooms`.
- Per-user Threema sessions that survive restarts (auto-restore, reconnect, graceful shutdown).
- **1:1 and group** chats, both directions.
- **Media** both directions: images, video, audio, files, with captions.
- Backfill of messages missed while the bridge was offline.
- Configurable ghost display-name template.
- Persistent mapping of users, logins, portals, ghosts, and events (PostgreSQL or SQLite).
- Echo-loop prevention for bridge-originated messages.
- Production Docker image and a Forgejo CI pipeline (see `docs/RELEASING.md`).

Not yet implemented (see [`PROJECTPLAN.md`](./PROJECTPLAN.md) for the roadmap): avatar sync, full
group membership sync, message edits/deletions, reactions, delivery/read receipts, typing
notifications, Matrix end-to-bridge encryption, Matrix-side double puppeting.

## Technology Choices

| Area | Choice |
|---|---|
| Runtime | Node.js 22 |
| Language | TypeScript |
| Matrix bridge framework | `matrix-appservice-bridge` |
| Threema implementation | Official Threema Desktop backend code |
| Packaging | Headless Node service |
| App model | Matrix Application Service |
| Repository model | Fork/vendor of `threema-desktop` |
| Bridge metadata database | PostgreSQL first, SQLite acceptable for development |
| Threema profile storage | Per-user filesystem profile unless upstream allows another storage backend |

## Status

Post-MVP and running against live Threema. The headless backend is realized by bundling the upstream
Threema Desktop backend worker with esbuild (no Electron) and driving it through a bridge-owned
runtime loader and adapter. Pairing reuses the upstream secondary-device join flow and surfaces a QR
code in the Matrix management room; the raw join URI is treated as secret material and never logged.
Bridge metadata lives in PostgreSQL (or SQLite for dev) behind dialect-neutral storage interfaces;
Threema profile/key-storage state is kept in a per-login filesystem directory. The suite runs 105
automated unit/contract/integration tests.

For deployment and releases, see [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) and
[`docs/RELEASING.md`](./docs/RELEASING.md).

## Commands

```sh
pnpm run build:bridge   # compile TypeScript
pnpm run test:bridge    # run the test suite
pnpm run dev:bridge     # run the bridge from source
pnpm run start:bridge   # run the compiled bridge

pnpm run check:threema-upstream-deps    # verify the vendored Desktop dependency context
pnpm run install:threema-upstream-deps  # controlled install of upstream native/WASM deps

# Generate the AppService registration file and exit:
pnpm run start:bridge -- --generate-registration
```

## Documentation

- [Architecture](./ARCHITECTURE.md)
- [Project Plan](./PROJECTPLAN.md)
- [Deployment](./docs/DEPLOYMENT.md)
- [Releasing](./docs/RELEASING.md)
- [License](./LICENSE.md)
