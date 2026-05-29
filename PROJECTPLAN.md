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
2. Initialize the Application Service listener.
3. Support registration file generation or provide a documented registration template.
4. Add bridge bot.
5. Add per-user management room handling.
6. Implement initial admin commands:
   - `!threema status`
   - `!threema help`
7. Validate allowed users.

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
6. Keep any upstream modifications limited to small exports or build hooks.

Success criteria:

- The bridge can check whether a specific user's Threema profile has an identity.
- The check runs in a headless Node process.
- Electron is not started.
- Gate G2 passes.

## Phase 5: User Session Manager

Goal: Manage multiple independent Threema sessions.

Tasks:

1. Implement `BridgeSessionManager`.
2. Implement `UserBridgeSession`.
3. Ensure one runtime session per linked Matrix user.
4. Add session lifecycle:
   - create
   - load
   - start
   - stop
   - reconnect
5. Add status reporting per user.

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
4. Return QR code, pairing URL, or equivalent pairing data in the user's management room.
5. Store the resulting Threema profile in that user's profile directory.
6. Handle pairing failure states:
   - expired pairing
   - cancellation
   - network failure
   - invalid or incompatible pairing data
7. Add `!threema stop-pairing`.

Success criteria:

- At least two different Matrix users can pair different Threema identities.
- Each identity remains isolated in its own profile directory.
- Pairing does not require Electron UI.
- Gates G4, G5, and G6 pass.

## Phase 7: Threema to Matrix Text Messages

Goal: Bridge incoming Threema 1:1 text messages to Matrix.

Tasks:

1. Identify the existing Threema Desktop event source for new messages.
2. Normalize incoming text messages into a bridge-owned event type.
3. Resolve the owner Matrix user from the active Threema session.
4. Create or reuse the Matrix room for the owner's Threema conversation.
5. Create or reuse a ghost user for the Threema contact.
6. Send the message to Matrix using `matrix-appservice-bridge` intents.
7. Store event mappings.

Success criteria:

- If Alice's Threema contact sends Alice a text message, it appears in Alice's Matrix room.
- If Bob has the same Threema contact ID, Bob's messages appear in Bob's separate Matrix room.
- Messages do not leak between Matrix users.

## Phase 8: Matrix to Threema Text Messages

Goal: Bridge Matrix text messages to Threema.

Tasks:

1. Receive Matrix `m.room.message` events.
2. Ignore bridge bot events.
3. Ignore ghost user events.
4. Resolve `matrix_room_id` and sender to an owner Matrix user and Threema conversation.
5. Send text through that owner's `ThreemaBridgeClient`.
6. Store event mappings.
7. Report delivery failures to the Matrix room or management room.

Success criteria:

- Alice can reply from Matrix to her Threema contact.
- Bob can independently reply to his Threema contacts.
- Events are routed to the correct user's Threema identity.
- Looping is prevented.

## Phase 9: Reliability and Operations

Goal: Make the MVP suitable for long-running operation.

Tasks:

1. Add graceful shutdown.
2. Add reconnect behavior.
3. Add startup restoration of linked users.
4. Add config validation.
5. Add structured logs.
6. Add error reporting for user-actionable failures.
7. Add minimal operational documentation.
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

Implement a feasibility spike:

```text
Create apps/bridge as a headless Node.js app target.
Add config loading and logging.
Add a minimal multi-user storage model with user_logins.
Implement a first ThreemaBridgeClient.hasIdentity(profileDir) using existing Threema Desktop logic.
Expose a CLI command or dev startup mode that checks hasIdentity for a configured Matrix user.
Do not start Electron.
Do not implement Matrix message bridging yet.
Do not copy Threema protocol logic.
```

This spike validates the most important technical assumption before broader implementation begins.

