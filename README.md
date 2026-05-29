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
- Start with a small MVP: multi-user 1:1 text message bridging in both directions.

## Non-Goals

- No custom implementation of Threema pairing, cryptography, transport, or message protocol.
- No UI automation of the Threema Desktop Electron app.
- No Playwright, Puppeteer, or desktop-window control.
- No Go implementation modeled after mautrix bridges.
- No deep fork of Threema Desktop internals unless absolutely necessary.
- No full feature parity in the first milestone.

## Recommended Repository Strategy

This project should be developed as a fork of Threema Desktop, with the bridge added as a separate
headless app target.

```text
matrix-threema-bridge/
├── apps/
│   ├── desktop/        # Upstream Threema Desktop app
│   └── bridge/         # New headless Matrix-Threema bridge
├── packages/           # Upstream Threema packages
├── README.md
├── LICENSE.md
├── ARCHITECTURE.md
└── PROJECTPLAN.md
```

The bridge code should live primarily in `apps/bridge`. Existing Threema Desktop files should only
be changed when a small export, build configuration, or adapter hook is required.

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

## MVP Scope

The MVP should support:

- Multi-user account provisioning.
- Matrix management room commands.
- Per-user Threema secondary-device pairing.
- Persistent per-user Threema sessions.
- Incoming Threema 1:1 text messages to Matrix.
- Outgoing Matrix text messages to Threema.
- Persistent mapping of users, rooms, conversations, and events.
- Restart-safe operation.

Out of scope for the MVP:

- Threema group chats.
- Media messages.
- Message edits.
- Message deletion/redaction.
- Reactions.
- Read receipts.
- Typing notifications.
- Backfill.
- Matrix end-to-bridge encryption.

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

## First Implementation Target

The first technical milestone is a feasibility spike:

1. Add an `apps/bridge` target.
2. Start a headless Node process.
3. Load bridge configuration.
4. Accept a Matrix user ID and resolve its Threema profile location through the session store.
5. Call existing Threema Desktop logic to determine whether that profile has a Threema identity.
6. Start without Electron.

If this works, the main architectural assumption is validated: Threema Desktop backend functionality
can be used from a headless bridge target.

## Current Spike Status

- `apps/bridge` starts as a headless Node.js process with `pnpm run dev:bridge`.
- Bridge config is loaded from `dev/config/bridge.dev.yaml` or the committed example config.
- A database-neutral metadata schema has been started for `user_logins`, `remote_users`, `portals`,
  `events`, and `bridge_state`.
- `ThreemaDesktopAdapter.hasIdentity(profileDir)` performs the same profile-state check used by the
  Threema Desktop backend worker: current `data/keystorage.bin` or deprecated `data/keystorage.pb3`.
- `ThreemaDesktopAdapter.loadExistingIdentity()` is exposed as the next adapter boundary, but full
  loading is blocked until `Backend.createFromKeyStorage` can be run with the Desktop worker/proxy
  services and Vite-provided `import.meta.env` values in a headless build.
- `HeadlessThreemaBackendHost` now performs a preflight against the vendored Desktop source and
  reports the exact G3 blockers programmatically.
- `DesktopBackendBuildWiring` models the Desktop `~/...` alias mappings and the `import.meta.env`
  definitions needed by the bridge-owned runtime loader.
- `DesktopBackendRuntimeLoader` now applies that wiring to both the Desktop backend worker entrypoint
  and the Desktop Electron factory wiring entrypoint in headless esbuild probes. G3 is still blocked
  on the full backend service/factory host, not on alias or `import.meta.env` transformation.
- The backend-host preflight also emits a contract inventory for the remaining G3 work: required
  `BackendInit` endpoints, `ServicesForBackendController` frontend services, loading-state and
  certificate-pin handlers, and `FactoriesForBackend` methods.
- Headless primitives now cover the safe non-storage pieces of that contract surface:
  `HeadlessLoadingStateTracker`, `HeadlessLoggerFactory`, `createHeadlessSystemInfo`, explicit
  failure proxies for UI-only frontend services, endpoint tokens, and a certificate-pin recovery
  handle that fails loudly instead of becoming a no-op. The preflight currently reports 20/25
  upstream contract members covered and 5 still pending.
- The remaining 5 pending G3 members are the upstream storage/compression factories. Their Desktop
  source implementations and Electron factory wiring are now located and transformable headlessly;
  `HeadlessBackendFactoryAdapter` now turns that into a profile-scoped adapter boundary plan,
  distinguishing bridge-owned factory members from upstream-delegated members and verifying that
  factory paths stay inside the owning login's profile directories.
- `HeadlessBackendFactoryRuntimeLoader` now builds a bridge-owned virtual factory module that imports
  the upstream Desktop factory classes without running the Electron worker bootstrap. The real
  vendored Desktop source transforms with no unresolved `~/...` aliases or `import.meta.env` values;
  importing it is now blocked only by explicit upstream runtime dependencies.
- The factory runtime preflight now annotates those dependencies from the upstream Desktop manifests:
  catalog-managed JavaScript packages can be distinguished from build-sensitive native/WASM packages
  such as `better-sqlcipher`, `argon2`, and `@threema/libthreema-wasm`. This keeps the next G3 step
  focused on a safe dependency-context strategy rather than blindly adding native modules to the
  bridge package.
- When dependencies are resolvable, the executable factory probe imports the transformed module from a
  temporary file below `vendor/threema-desktop` so bare upstream package imports resolve from the
  upstream Desktop dependency context. The probe cleans up its temporary file after import.
- The backend-host preflight also reports whether the vendored Desktop dependency context is ready for
  a controlled install. The current checkout now includes upstream `.npmrc`, `.nvmrc`, and
  `pnpm-lock.yaml`; this environment still needs the upstream Node.js `22.17.0` runtime and Rust/Cargo
  before native/WASM dependencies can be built safely.
- Native Windows is fine for editing and bridge unit tests, but G3 dependency work should happen in a
  Linux environment. The project-owned bridge devcontainer uses Node.js `22.17.0`, Rust/Cargo,
  `wasm-bindgen`, and Binaryen so the vendored Threema Desktop native/WASM packages can be built in
  the same shape expected later for Docker deployment.
- The official Threema Desktop source is checked out under `vendor/threema-desktop` from
  `threema-ch/threema-desktop` `stable`.

Useful commands:

```sh
pnpm run build:bridge
pnpm run test:bridge
pnpm run check:threema-upstream-deps
pnpm run install:threema-upstream-deps
pnpm run dev:bridge
pnpm run dev:bridge -- --check-identity-for=@alice:localhost
pnpm run dev:bridge -- --check-threema-backend-host
pnpm run dev:bridge -- --load-existing-identity-for=@alice:localhost
```

## Documentation

- [Architecture](./ARCHITECTURE.md)
- [Project Plan](./PROJECTPLAN.md)
- [G3 Linux Handoff](./docs/G3-LINUX-HANDOFF.md)
- [License](./LICENSE.md)
