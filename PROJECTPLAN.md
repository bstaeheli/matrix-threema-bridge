# Project Plan

## Objective

Build a headless, multi-user Matrix-Threema bridge that uses the official Threema Desktop codebase
for all Threema-specific behavior and `matrix-appservice-bridge` for Matrix Application Service
functionality.

The first release should support multiple Matrix users, each linking their own Threema secondary
device, and 1:1 text message bridging in both directions.

## Guiding Principles

- Reuse Threema Desktop backend logic.
- Do not reverse engineer Threema internals.
- Do not run Electron headlessly.
- Keep bridge code isolated in `apps/bridge`.
- Make upstream merges from `threema-ch/threema-desktop` practical.
- Treat multi-user support as a foundational requirement.
- Keep the MVP small and reliable before adding rich messaging features.
- Prove each risky architectural assumption with a small gate before implementing dependent features.
- Do not implement Matrix-side double puppeting in the MVP.
- Keep bridge metadata database-agnostic; PostgreSQL must remain a first-class deployment target.

## Puppeting Strategy

The MVP uses Threema-side per-user puppeting and Matrix-side ghost users.

Required for MVP:

- Each Matrix user links their own Threema secondary-device profile.
- Outgoing Matrix messages are sent through the owning Matrix user's Threema session.
- Incoming Threema contacts are represented by Application Service ghost users.
- Matrix rooms include the real Matrix user plus the relevant Threema ghost user.

Not required for MVP:

- Matrix-side double puppeting with real Matrix user access tokens.
- Matrix encrypted-room puppeting.
- Acting as the Matrix user for room management beyond normal AppService behavior.

Double puppeting may be added later if Matrix E2EE or improved UX requires it, but it must not block
the first working bridge.

## Mautrix-Inspired Persistence Strategy

Use the same conceptual split as mautrix bridges:

- A real Matrix user owns one or more remote-network logins.
- For this bridge, a login is a Threema secondary-device session.
- A portal maps one remote conversation to one Matrix room for one login/owner.
- A ghost represents one remote Threema contact in Matrix.
- Message mappings are stored for deduplication and future reply/edit/delete support.

The bridge should not treat per-user folders as the metadata model. Per-user Threema profile
directories are only an implementation detail for Threema Desktop's opaque profile/key-storage state.
The bridge source of truth for users, logins, portals, ghosts, and events must be the database.

Database requirements:

- Support PostgreSQL from the beginning.
- Allow SQLite for development and small single-user setups.
- Keep SQL dialect differences out of domain logic.
- Use migrations with either dialect-specific sections or a query builder that supports both targets.
- Avoid SQLite-only assumptions such as file-path database identity, implicit row IDs, or SQLite-only
  locking behavior.
- Include `owner_matrix_user_id` and `login_id` in user-specific records.

Current implementation status: bridge metadata now has SQL-backed stores for user logins, remote users,
portals, and event mappings. PostgreSQL is covered against the devcontainer database, SQLite is covered
for local development, and SQL access stays behind storage interfaces so routers stay database-dialect
neutral.

## Gate-Based Validation Strategy

The implementation must proceed through explicit Go/No-Go gates. A gate failure means the agent must
stop, document the blocker, and propose an alternative before continuing.

| Gate | Validates | How to test | Go criteria |
|---|---|---|---|
| G1 | Headless app target | Run `pnpm run dev:bridge` | Starts without Electron |
| G2 | Headless profile inspection | Call `hasIdentity(profileDir)` | Returns true/false from existing Threema logic |
| G3 | Headless identity loading | Call `loadExistingIdentity()` | Loads a paired profile without Electron |
| G4 | Headless pairing | Run `!threema pair` or equivalent CLI spike | Real Threema mobile app can pair |
| G5 | Restart persistence | Restart bridge after pairing | Same user session reloads |
| G6 | Multi-user isolation | Pair two Matrix users | Separate profile dirs and no cross-routing |
| G7 | Matrix routing without Threema | Use fake `ThreemaBridgeClient` | Matrix events route to correct fake session |
| G8 | Threema to Matrix text | Send real Threema test message | Message appears in correct Matrix room |
| G9 | Matrix to Threema text | Send Matrix test message | Message arrives at real Threema contact |

G1 through G4 are architecture validation gates. No broad bridge implementation should proceed until
they pass.

## Test Strategy

Use several test layers instead of relying only on manual end-to-end testing.

Unit tests:

- Config parsing.
- Matrix user ID and ghost user ID generation.
- Stable owner hash generation.
- Mapping store behavior.
- Admin command parsing.
- Loop prevention.

Contract tests:

- Matrix layer against a fake `ThreemaBridgeClient`.
- Session manager with multiple fake user sessions.
- Mapping store with two users sharing the same Threema contact ID.

Integration tests:

- Local Matrix homeserver with Application Service registration.
- Management room commands.
- Ghost user creation.
- Room creation.
- Matrix event routing to fake Threema sessions.

Manual or semi-automated Threema tests:

- Pair a real Threema account as a secondary device.
- Restart and reload the paired profile.
- Receive a real Threema text message.
- Send a real Matrix text message to Threema.

The Threema-facing tests can start manual because they depend on real Threema infrastructure and a
mobile app, but every stable behavior discovered during the spike should be wrapped in contract tests
around the bridge-owned adapter interface.

## Phase 0: Repository Setup

Goal: Establish a merge-friendly fork/vendor workflow.

Tasks:

1. Fork or vendor `threema-ch/threema-desktop`.
2. Track upstream `stable`.
3. Create a bridge development branch from upstream `stable`.
4. Confirm Node.js and pnpm versions match upstream expectations.
5. Confirm the upstream project can install and build in the local development environment.

Success criteria:

- The repository can receive updates from `upstream/stable`.
- Existing upstream build behavior is preserved.
- No bridge-specific code is added to upstream files yet.

## Phase 1: Bridge App Skeleton

Goal: Add a new headless app target.

Tasks:

1. Create `apps/bridge`.
2. Add `apps/bridge/package.json`.
3. Add `apps/bridge/tsconfig.json`.
4. Add `apps/bridge/src/main.ts`.
5. Add root scripts:
   - `dev:bridge`
   - `build:bridge`
   - `test:bridge`, if tests are added
6. Add basic structured logging.
7. Add config loading from YAML or JSON.

Success criteria:

- `pnpm run dev:bridge` starts a headless Node.js process.
- The process loads config and exits cleanly.
- No Electron process starts.

## Phase 2: Multi-User Data Model

Goal: Establish persistent per-user bridge state before implementing protocol flows.

Tasks:

1. Add bridge database layer with PostgreSQL and SQLite support.
2. Add migrations or explicit schema setup for both supported database types.
3. Create tables or collections for:
   - user logins
   - remote users
   - portals
   - events
   - per-user bridge state
4. Ensure all user-specific records include `owner_matrix_user_id` and `login_id`.
5. Add helpers to resolve per-login Threema profile directories without using folders as metadata.

Success criteria:

- The bridge can create, load, and list linked Matrix users and their logins.
- Per-user profile paths are deterministic and isolated.
- Mapping storage is ready before message bridging begins.
- The same storage interface can run against PostgreSQL and SQLite.

## Phase 3: Matrix AppService Skeleton

Goal: Start the Matrix Application Service side without Threema integration.

Tasks:

1. Add `matrix-appservice-bridge`.
2. Initialize the Application Service listener. The bridge now has a `matrix-appservice-bridge`
   adapter that maps AppService events into `MatrixAppServiceRuntime`; full Synapse reachability remains
   an environment-level integration test.
3. Support registration file generation or provide a documented registration template. Implemented via
   `createMatrixAppServiceRegistration*`.
4. Add bridge bot. Bot-intent adapter sends notices and QR media.
5. Add per-user management room handling. Management commands are dispatched per sender.
6. Implement initial admin commands:
   - `!threema status` implemented
   - `!threema help` implemented
7. Validate allowed users. `MatrixAppServiceRuntime` rejects unauthorized senders before routing.

Success criteria:

- Matrix homeserver can reach the AppService.
- An authorized Matrix user can interact with the bridge bot.
- The bridge can identify which Matrix user owns a command.

## Phase 4: Threema Backend Feasibility Spike

Goal: Validate that Threema Desktop backend functionality can be used without Electron.

Tasks:

1. Inspect and use existing CLI-related files:
   - `apps/desktop/src/cli/bin.ts`
   - `apps/desktop/src/cli/services.ts`
2. Inspect backend worker entry points:
   - `apps/desktop/src/worker/backend/backend-worker.ts`
   - `Backend.hasIdentity`
   - `Backend.createFromKeyStorage`
   - `Backend.createFromDeviceJoin`
3. Identify required factories and services for headless use.
4. Implement `ThreemaBridgeClient.hasIdentity()` for one profile directory.
5. Implement `ThreemaBridgeClient.loadExistingIdentity()` if possible.
6. Apply Desktop build wiring (`~/...` aliases and `import.meta.env` definitions) in a bridge-owned
   runtime loader.
7. Inventory the headless `BackendInit`, frontend service, loading-state, certificate-pin, and
   `FactoriesForBackend` contracts needed for `Backend.createFromKeyStorage`.
8. Add safe bridge-owned primitives for loading-state tracking, logging, system info, explicit
   frontend-service failures, and certificate-pin recovery failure reporting.
9. Locate the upstream Desktop storage/compression factory implementations and prove their Electron
   factory wiring can be transformed without Electron.
10. Add a bridge-owned factory adapter boundary that maps every `FactoriesForBackend` member to either
    bridge-owned implementation or upstream Desktop delegation, including profile-scoped path checks.
11. Add an executable bridge-owned virtual factory module that imports the upstream factory classes
    without running the Electron worker bootstrap.
12. Resolve the upstream runtime dependency context required to import those real factory classes.
13. Annotate missing runtime dependencies with upstream manifest/catalog/workspace context and
    build-sensitive native/WASM classification.
14. Import transformed executable factory probes from the vendored upstream filesystem context so bare
    dependencies can resolve from upstream `node_modules` once installed.
15. Add a controlled upstream dependency setup preflight for lockfile/tooling/runtime readiness before
    installing native/WASM packages.
16. Keep any upstream modifications limited to small exports or build hooks.

Success criteria:

- The bridge can check whether a specific user's Threema profile has an identity.
- The check runs in a headless Node process.
- Electron is not started.
- Gate G2 passes.
- G3 preflight can transform the Desktop backend worker entrypoint headlessly before full backend
  services/factories are implemented.
- G3 preflight can also transform the Desktop Electron factory wiring entrypoint headlessly, including
  nested `import.meta.env` values such as `LOG_PATH.BACKEND_WORKER`.
- G3 preflight can produce a profile-scoped factory adapter plan for a specific Matrix-owned login
  without allowing factory paths to escape that login's profile directories.
- G3 preflight can transform an executable bridge-owned factory module against the real vendored
  Desktop source, with no unresolved `~/...` aliases or remaining `import.meta.env` keys.
- G3 preflight reports missing upstream runtime dependencies separately from alias/build-wiring
  failures, so dependency installation/linking can be evaluated safely before native modules are
  introduced.
- G3 preflight classifies missing factory runtime dependencies by upstream package declaration,
  catalog version, workspace package path, JavaScript/native/WASM runtime kind, and whether the
  package is build-sensitive.
- G3 executable factory probing imports transformed output from a temporary file under the upstream
  root, so successful imports use the upstream Desktop dependency resolution context rather than
  requiring duplicate bridge package dependencies.
- G3 preflight reports whether the vendored Desktop dependency context is ready for install: upstream
  `pnpm-lock.yaml`, `.npmrc`, `.nvmrc`, Node.js engine match, pnpm runner availability, Rust/Cargo
  availability, WASM output presence, and the exact controlled install command.
- G3 preflight reports the remaining upstream service/factory contracts before a full load attempt.
- G3 preflight distinguishes covered, pending, and unsafe-to-no-op contract members.

## Phase 5: User Session Manager

Goal: Manage multiple independent Threema sessions.

Tasks:

1. Implement `BridgeSessionManager`. Implemented.
2. Implement `UserBridgeSession`. Implemented.
3. Ensure one runtime session per linked Matrix user. Implemented per Matrix-owned login.
4. Add session lifecycle:
   - create implemented through login store
   - load implemented via `ThreemaBridgeClient.loadExistingIdentity`
   - start implemented
   - stop implemented
   - reconnect implemented
5. Add status reporting per user. Implemented and wired to `!threema status`.

Success criteria:

- Multiple Matrix users can have separate bridge sessions in storage.
- Starting one user's session does not affect another user's session.
- Status commands report per-user state.

## Phase 6: Pairing Flow

Goal: Allow each Matrix user to pair their own Threema secondary device.

Tasks:

1. Use existing Threema Desktop device join logic.
2. Implement a headless `DeviceLinkingSetup`.
3. Expose pairing through `!threema pair`.
4. Return a QR code in the user's management room/admin channel. The raw join URI is secret
   transport material and must not be exposed as the primary UX or written to structured logs.
   Development pairing uses Threema's sandbox/test infrastructure and therefore requires a
   Sandbox-capable mobile app/account; do not switch the MVP test setup to live infrastructure.
   If no Sandbox-capable device is available, keep the real G4 proof blocked and continue bridge-side
   development with fake/simulated pairing states.
5. Store the resulting Threema profile in that user's profile directory.
6. Handle pairing failure states:
   - expired pairing
   - cancellation
   - network failure
   - invalid or incompatible pairing data
7. Add `!threema stop-pairing`. Implemented as management UX; real cancellation depends on the
   underlying Threema pairing operation exposing a cancellable handle.

Success criteria:

- At least two different Matrix users can pair different Threema identities.
- Each identity remains isolated in its own profile directory.
- Pairing does not require Electron UI.
- Gates G4, G5, and G6 pass.

## Phase 7: Threema to Matrix Text Messages

Goal: Bridge incoming Threema 1:1 text messages to Matrix.

Tasks:

1. Identify the existing Threema Desktop event source for new messages.
2. Normalize incoming text messages into a bridge-owned event type. A fake-input router now covers
   the bridge-owned core for incoming text.
3. Resolve the owner Matrix user from the active Threema session.
4. Create or reuse the Matrix room for the owner's Threema conversation.
5. Create or reuse a ghost user for the Threema contact.
6. Send the message to Matrix using the bridge-owned AppService intent adapter. The fake E2E path now
   creates direct rooms from the ghost intent and sends incoming text as the ghost user.
7. Store event mappings. The fake-input router records Matrix/Threema mappings after Matrix send, and
   the mapping can be persisted through the SQL-backed event store.

Success criteria:

- If Alice's Threema contact sends Alice a text message, it appears in Alice's Matrix room.
- If Bob has the same Threema contact ID, Bob's messages appear in Bob's separate Matrix room.
- Messages do not leak between Matrix users.

## Phase 8: Matrix to Threema Text Messages

Goal: Bridge Matrix text messages to Threema.

Tasks:

1. Receive Matrix `m.room.message` events. `MatrixAppServiceRuntime` now dispatches AppService-style
   Matrix events to management commands or outgoing text routing.
2. Ignore bridge bot events. Covered before outgoing routing.
3. Ignore ghost user events. Covered before outgoing routing.
4. Resolve `matrix_room_id` and sender to an owner Matrix user and Threema conversation.
5. Send text through that owner's `ThreemaBridgeClient`.
6. Store event mappings through the same in-memory or SQL-backed event store interface.
7. Report delivery failures to the Matrix room or management room. Runtime sends a user-actionable
   Matrix notice and rethrows the error so failures remain visible to operators.

Success criteria:

- Alice can reply from Matrix to her Threema contact.
- Bob can independently reply to his Threema contacts.
- Events are routed to the correct user's Threema identity.
- Looping is prevented.

## Phase 9: Reliability and Operations

Goal: Make the MVP suitable for long-running operation.

Tasks:

1. Add graceful shutdown. Implemented as ordered shutdown tasks and session stop support.
2. Add reconnect behavior. Implemented in `BridgeSessionManager`.
3. Add startup restoration of linked users. Implemented for stored `paired` logins.
4. Add config validation. Already covered by the existing config loader tests.
5. Add structured logs. Existing bridge entrypoint uses structured logging.
6. Add error reporting for user-actionable failures. Implemented for Matrix delivery failures and
   management pairing failures.
7. Add minimal operational documentation. README, architecture, and plan are kept in sync with the
   implemented gates.
8. Add Dockerfile or systemd example if desired.

Success criteria:

- Bridge restarts and restores linked users.
- Existing Matrix room mappings remain valid after restart.
- Existing Threema profiles remain usable after restart.
- A failed user session does not crash all other user sessions where avoidable.

## Phase 10: Documentation

Goal: Document the project for users, operators, and future LLM agents.

Tasks:

1. Keep `README.md` up to date.
2. Keep `ARCHITECTURE.md` up to date.
3. Keep `PROJECTPLAN.md` up to date.
4. Add setup instructions once implementation exists.
5. Document homeserver registration.
6. Document pairing.
7. Document upstream merge workflow.
8. Document known limitations.

Success criteria:

- A new contributor or LLM agent can understand the architecture and continue implementation without
  rediscovering the same decisions.

## Post-MVP Roadmap

Implement these only after the multi-user text MVP is stable:

1. Contact display name sync.
2. Contact avatar sync.
3. Media receive.
4. Media send.
5. Group chat support.
6. Delivery receipts.
7. Read receipts.
8. Typing notifications.
9. Message edits.
10. Message deletions/redactions.
11. Backfill.
12. Matrix end-to-bridge encryption.
13. Multi-process session isolation.

## Critical Risks

| Risk | Impact | Mitigation |
|---|---:|---|
| Threema backend is tightly bound to WebWorker/browser APIs | High | Build a minimal compatible headless worker host |
| Pairing flow is UI-coupled | High | Implement headless `DeviceLinkingSetup` using existing backend APIs |
| Headless pairing cannot be implemented cleanly | High | Stop after G4 and reconsider using a minimal upstream-supported CLI/backend host |
| Internal Threema APIs change frequently | High | Keep all internal usage inside `ThreemaDesktopAdapter` |
| Multi-user state leaks between users | High | Include `owner_matrix_user_id` in every user-specific mapping |
| AGPL obligations are ignored | High | Keep the full project AGPL-compatible |
| Upstream merge conflicts grow over time | Medium | Keep bridge code isolated and upstream edits minimal |
| MVP scope grows too early | Medium | Do not implement media/groups before text MVP is stable |

## Immediate Next Task for an LLM Agent

Read `docs/G3-LINUX-HANDOFF.md` first. It is the detailed handoff for continuing from a fresh Copilot
instance on Linux.

The first feasibility spike now has a headless bridge target, config loading, a minimal multi-user
metadata schema, deterministic `user_logins` profile resolution, a working
`ThreemaDesktopAdapter.hasIdentity(profileDir)` profile-state check, and an explicit
`loadExistingIdentity()` adapter boundary.

Current G3 finding:

- `Backend.createFromKeyStorage` exists in
  `vendor/threema-desktop/apps/desktop/src/common/dom/backend/index.ts`.
- It is exposed through
  `vendor/threema-desktop/apps/desktop/src/worker/backend/backend-worker.ts`.
- The existing path requires Desktop worker/proxy services, `FactoriesForBackend`, `BackendInit`
  frontend endpoints, and Vite `import.meta.env` constants.
- There is no standalone headless `loadExistingIdentity` API in the Desktop CLI today.
- `apps/bridge/src/threema/HeadlessThreemaBackendHost.ts` tracks this as a testable preflight rather
  than a prose-only blocker.
- `apps/bridge/src/threema/DesktopBackendBuildWiring.ts` now models the alias and `import.meta.env`
  data required by such a build path.
- `apps/bridge/src/threema/DesktopBackendRuntimeLoader.ts` applies that wiring to the backend worker
  and Electron factory wiring entrypoints.
- `apps/bridge/src/threema/HeadlessBackendFactoryAdapter.ts` now defines the profile-scoped factory
  adapter boundary for all `FactoriesForBackend` members.
- `apps/bridge/src/threema/HeadlessBackendFactoryRuntimeLoader.ts` now turns that boundary into a
  virtual executable module that can import the upstream factory classes without starting Electron.
- The real vendored factory module is transform-ready with no unresolved aliases or `import.meta.env`
  keys. It is still import-blocked by explicit upstream runtime dependencies including native and WASM
  pieces such as `better-sqlcipher`, `argon2`, and `@threema/libthreema-wasm`.
- The factory runtime diagnostics now include upstream dependency context for each external import,
  including catalog versions, workspace package paths, native/WASM classification, and build-sensitive
  package notes.
- The executable factory probe now imports from a temporary file below `vendor/threema-desktop`, which
  means later dependency installation can happen in the upstream Desktop context without changing the
  bridge package manifest.
- The sparse upstream checkout now includes `.npmrc`, `.nvmrc`, and `pnpm-lock.yaml`. The real
  dependency setup preflight currently blocks install in this host environment because Node.js is
  `26.2.0` while upstream requires `22.17.0`, and Rust/Cargo are not available while the WASM build
  output is missing.
- The bridge devcontainer is now project-owned and Linux-based, with Node.js `22.17.0`, Rust/Cargo,
  `wasm-bindgen`, and Binaryen for the upstream native/WASM dependency path. Native Windows remains
  suitable for editing and quick bridge tests, but not for proving G3 dependency loading.
- `dev/scripts/install-threema-upstream-deps.mjs` provides the controlled upstream install command and
  refuses to run unless the expected Node/toolchain/lockfile prerequisites are present.

Current next implementation focus:

```text
Keep the real Threema gates blocked unless a Sandbox-capable Threema mobile app/account is available.
Do not switch the development setup to live infrastructure.

Bridge-side MVP work may continue against fake/simulated ThreemaBridgeClient instances:
- wire the AppService server adapter into the real CLI/config entrypoint,
- run a local Synapse/AppService registration integration test,
- identify the real Desktop incoming-message event source behind ThreemaDesktopAdapter,
- keep all direct Desktop internals behind bridge-owned adapters,
- do not start Electron and do not copy Threema protocol logic.
```

This keeps progress focused on the Matrix/runtime surfaces while the external G4 pairing proof remains
blocked by missing Sandbox device access.

## MVP Status (as of 2026-05-31)

All nine validation gates are **PASSED**. The MVP defined in the original scope is complete and
verified end-to-end with a real Threema Sandbox account.

| Gate | Status | Verified |
|---|---|---|
| G1 | ✅ PASS | `apps/bridge` starts without Electron |
| G2 | ✅ PASS | `hasIdentity(profileDir)` returns correctly from headless context |
| G3 | ✅ PASS | `loadExistingIdentity()` loads a paired profile without Electron |
| G4 | ✅ PASS | Real secondary-device pairing via `!threema pair` + QR code on mobile |
| G5 | ✅ PASS | Bridge restart reloads all paired sessions from PostgreSQL |
| G6 | ✅ PASS | Two Matrix users pair separate Threema identities; no cross-routing |
| G7 | ✅ PASS | AppService routing verified with fake `ThreemaBridgeClient` in contract tests |
| G8 | ✅ PASS | Incoming Threema text message appears in correct Matrix portal room |
| G9 | ✅ PASS | Matrix text message delivered to real Threema contact |

### What was built

**Infrastructure:**
- Headless Threema Desktop backend host (`HeadlessThreemaBackendHost`, `HeadlessBackendRuntimeLoader`)
  using esbuild to bundle the upstream Threema Desktop backend worker without Electron
- Per-login profile directory isolation (one SQLite/key-storage tree per Threema session)
- PostgreSQL-backed storage for user logins, portals, remote users, and event mappings
- SQLite also supported for dev/single-user setups via a shared SQL interface

**Matrix AppService:**
- `matrix-appservice-bridge`-based AppService HTTP server
- Ghost users (`@threema_<identity>:homeserver`) for Threema contacts
- Portal rooms (one per login × Threema conversation)
- Management room with `!threema` commands: `status`, `pair`, `unpair`, `help`
- Auto-join for bridge-managed users; real Matrix users must accept invites normally
- AppService namespace includes both ghost users (exclusive) and bot user (non-exclusive)

**Session management:**
- `BridgeSessionManager` with per-login Threema client lifecycle
- Auto-reconnect on connection error (DESK-487 / duplicate connection handling)
- Graceful shutdown with ordered teardown tasks

**Message bridging:**
- Incoming 1:1 Threema text → Matrix portal (ghost sends `m.text`)
- Outgoing Matrix text → Threema contact (via owning login's session)
- Cross-user isolation enforced: Matrix events only routed through owning login
- Ghost user display names set from Threema contact's name on every message
- Event deduplication via `events` table (Matrix event ID ↔ Threema message ID)

**Developer tooling:**
- Bridge devcontainer (`.devcontainer/bridge-dev/`) with Synapse + PostgreSQL sidecars
- `dev/scripts/setup-dev.sh`, `register-bridge.sh`
- `bridge.dev.yaml.example` with all config documented
- Docker Compose service for bridge container
- 80 automated tests (unit + contract + integration), 0 failures

### Post-MVP Roadmap

The text-message MVP is proven. The "do not implement before MVP" constraint is lifted.
Priority order for next phases:

**Phase A – Media messages (next)**
- Incoming Threema images, videos, audio clips, and files → Matrix (`m.image`, `m.video`,
  `m.audio`, `m.file`)
- Caption text as Matrix message body
- Ghost user avatar sync from Threema contact profile picture
- Configurable displayname_template (following mautrix/signal pattern)

**Phase B – Group chats**
- Threema group conversations → Matrix group portal rooms
- Group membership ghost users
- Group admin events (member join/leave, name change)

**Phase C – Message events**
- Incoming message edits → Matrix `m.replace`
- Incoming message deletes → Matrix redactions
- Threema delivery/read receipts → Matrix read markers (optional)
- Typing notifications (low priority)

**Phase D – Reliability and ops**
- Backfill on first join
- Matrix end-to-bridge encryption (E2EE for portal rooms)
- Matrix-side double puppeting (real user token for outgoing messages)
- Production Docker image (self-contained, no repo mount required)
