# Architecture

## Summary

The Matrix Threema Bridge is a headless, multi-user Matrix Application Service that reuses the
official Threema Desktop backend code for all Threema-specific functionality.

The bridge must not reimplement Threema pairing, cryptography, transport, storage, or synchronization.
It should instead add a small bridge-specific layer around the existing Threema Desktop backend.

## Architectural Decision

The bridge should be implemented as a new TypeScript/Node.js app target inside a fork/vendor copy of
the Threema Desktop monorepo.

```text
apps/bridge
```

It should not run the Electron app in headless mode.

## Why Not Headless Electron

Running Electron as a daemon would introduce unnecessary operational and maintenance complexity:

- Display and window lifecycle issues.
- Renderer/main/preload process coupling.
- Desktop-specific crash behavior.
- More complex packaging.
- Higher memory usage.
- Fragile dependency on UI state.

The bridge needs a stable server process, not a desktop shell.

## Relevant Threema Desktop Findings

Threema Desktop is already structured in a way that suggests a headless integration may be possible:

- The project is a Node.js 22 / TypeScript / Rust / WASM monorepo.
- The Electron app is under `apps/desktop`.
- Shared packages are under `packages`.
- `packages/libthreema-wasm` contains the WASM integration for Threema protocol functionality.
- The Threema Desktop documentation describes the backend worker as the application core.
- The backend worker handles heavy functionality such as cryptography, networking, and database
  access.
- The Electron UI is not the conceptual owner of all business logic.
- A CLI target already exists:
  - `build:desktop:cli`
  - `dev:desktop:cli`
- Existing CLI files include:
  - `apps/desktop/src/cli/bin.ts`
  - `apps/desktop/src/cli/services.ts`
- Existing backend entry points include:
  - `apps/desktop/src/worker/backend/backend-worker.ts`
  - `Backend.hasIdentity`
  - `Backend.createFromKeyStorage`
  - `Backend.createFromDeviceJoin`

These findings supported building a headless bridge target that reuses backend APIs rather than
driving Electron.

**Implemented approach:** rather than using the Desktop CLI, the bridge bundles the upstream backend
worker (`backend-worker.ts` / `Backend.createFromKeyStorage` / `Backend.createFromDeviceJoin`) with
esbuild into a bridge-owned headless runtime (`apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts`
and `HeadlessThreemaBackendHost.ts`), supplying the `~/...` alias and `import.meta.env` build wiring
and headless replacements for Electron-only frontend services. Media blobs are fetched from the
Threema blob mirror and decrypted (NaCl) inside this host. All direct Desktop internals stay behind
`ThreemaDesktopAdapter`.

## High-Level Component Diagram

```text
┌─────────────────────────────────────────────────────────────┐
│ Matrix Homeserver                                           │
└───────────────────────┬─────────────────────────────────────┘
                        │ Matrix Application Service API
┌───────────────────────▼─────────────────────────────────────┐
│ Matrix Threema Bridge                                       │
│                                                             │
│  ┌───────────────────────┐    ┌───────────────────────────┐ │
│  │ Matrix AppService     │    │ Admin Command Layer       │ │
│  │ matrix-appservice-    │    │ Pairing/status commands   │ │
│  │ bridge                │    └───────────────────────────┘ │
│  └───────────┬───────────┘                                  │
│              │                                              │
│  ┌───────────▼───────────┐    ┌───────────────────────────┐ │
│  │ Session Manager       │    │ Mapping Store             │ │
│  │ one session per       │    │ users/rooms/events/state  │ │
│  │ Matrix account        │    └───────────────────────────┘ │
│  └───────────┬───────────┘                                  │
│              │                                              │
│  ┌───────────▼───────────┐                                  │
│  │ ThreemaBridgeClient   │                                  │
│  │ thin adapter layer    │                                  │
│  └───────────┬───────────┘                                  │
└──────────────┼──────────────────────────────────────────────┘
               │ Existing Threema Desktop backend APIs
┌──────────────▼──────────────────────────────────────────────┐
│ Threema Desktop Backend / libthreema / Storage              │
└─────────────────────────────────────────────────────────────┘
```

## Multi-User Architecture

The bridge is an Application Service instance that can serve multiple Matrix users. Multi-user
support is a core requirement.

Each Matrix user can independently pair a Threema secondary device.

```text
Matrix AppService Process
├── User Session: @alice:example.org
│   ├── Threema profile: data/threema-profiles/<alice-login-id>
│   ├── Key storage
│   ├── Conversation mappings
│   └── Event mappings
├── User Session: @bob:example.org
│   ├── Threema profile: data/threema-profiles/<bob-login-id>
│   ├── Key storage
│   ├── Conversation mappings
│   └── Event mappings
└── User Session: @carol:example.org
    ├── Threema profile: data/threema-profiles/<carol-login-id>
    ├── Key storage
    ├── Conversation mappings
    └── Event mappings
```

The bridge process is shared. Threema identity, credentials, storage, mappings, and runtime state are
per Matrix user.

The per-user filesystem paths shown above are only for Threema Desktop's opaque profile/key-storage
state. Bridge metadata such as users, logins, portals, rooms, and events must live behind a database
abstraction and must not depend on scanning user folders.

## Mautrix-Inspired Data Model

Mautrix bridges generally separate these concepts:

- The Application Service and bridge bot.
- Real Matrix users.
- Remote-network logins owned by Matrix users.
- Portals that map remote chats to Matrix rooms.
- Ghost users that represent remote users.
- Message mappings for deduplication, replies, edits, and status handling.

This bridge should use equivalent concepts even if names differ:

| Mautrix concept | Matrix-Threema bridge concept |
|---|---|
| User login | One Matrix user's Threema secondary-device session |
| Portal | Matrix room mapped to one Threema conversation for one owner user |
| Ghost | Matrix representation of a Threema contact |
| Bridge database | Metadata DB for users, logins, rooms, ghosts, events, state |
| Network store | Threema Desktop profile/key-storage state |

Unlike some mautrix deployments where group portals may be shared between users, this bridge keeps
Threema portals private per Matrix owner user. This avoids accidental leakage between users who happen
to share the same Threema contact or group.

## Session Manager

The session manager owns all per-user Threema sessions.

Responsibilities:

- Create and load user bridge sessions from the login store.
- Ensure one active Threema runtime per linked Matrix user/login.
- Keep profile directories isolated.
- Start, stop, reconnect, and restore paired sessions.
- Report status for management commands.
- Provide the client registry used by Matrix-to-Threema routing so outgoing events can only use the
  owning user's Threema session.

Implemented shape:

```ts
export interface ThreemaClientRegistry {
    getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient>;
}
```

The concrete `BridgeSessionManager` also exposes startup restoration (`startStoredSessions()`),
shutdown (`stopAllSessions()`), reconnect, and status snapshots.

## User Bridge Session

One user bridge session represents one Matrix user's linked Threema identity.

Suggested interface:

```ts
export interface UserBridgeSession {
    matrixUserId: string;
    hasIdentity(): Promise<boolean>;
    startPairing(): Promise<PairingSession>;
    loadExistingIdentity(): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
    sendTextMessage(matrixRoomId: string, text: string): Promise<void>;
}
```

## Threema Adapter

The Threema adapter is the only bridge-owned layer that may directly interact with Threema Desktop
backend internals.

```text
apps/bridge/src/threema/ThreemaDesktopAdapter.ts
```

Rules:

- Do not copy Threema protocol logic.
- Do not duplicate cryptographic behavior.
- Do not manually parse or construct Threema protocol messages.
- Prefer small export additions to upstream files over copied internal code.
- Keep all internal API usage behind a stable bridge-owned interface.

Implemented public interface (`apps/bridge/src/threema/ThreemaBridgeClient.ts`):

```ts
export interface ThreemaBridgeClient {
    hasIdentity(): Promise<boolean>;
    loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity>;
    startPairing(options: StartPairingOptions): Promise<PairingResult>;
    sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage>;
    sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage>;
    backfillMessagesSince(sinceMs: number, maxMessages?: number): Promise<readonly BackfillMessage[]>;
}
```

`sendTextMessage`/`sendMediaMessage` take a `conversationId` (the Threema conversation tag) and work
for both 1:1 (`contact-…`) and group (`group-…`) conversations. Incoming messages are delivered
through an `onIncomingMessage(event: IncomingThreemaMessageEvent)` callback configured on the adapter
(`ThreemaDesktopAdapter`), not an event emitter; the event carries sender, optional body, optional
media (with caption), optional group name, conversation tag, and message id. Connection failures are
reported via an `onConnectionError` callback that drives reconnect.

## Matrix Layer

The Matrix layer should use `matrix-appservice-bridge`.

Responsibilities:

- Run the Application Service HTTP listener.
- Generate or consume the registration file.
- Manage the bridge bot.
- Manage per-user management rooms.
- Create ghost users for Threema contacts.
- Create Matrix rooms for Threema conversations.
- Receive Matrix messages and route them to the correct user session.
- Send incoming Threema messages into Matrix rooms via ghost users.

## Puppeting Model

The term "puppeting" can mean two different things. The project must distinguish them clearly.

### Threema-side puppeting

On the Threema side, each linked Matrix user operates their own Threema secondary device session.
This is required for multi-user support.

```text
@alice:example.org -> Alice's Threema secondary device
@bob:example.org   -> Bob's Threema secondary device
```

When Alice writes in a bridged Matrix room, the bridge sends the message through Alice's Threema
session. When Bob writes in a bridged Matrix room, the bridge sends the message through Bob's Threema
session. The bridge must never route Alice's Matrix event through Bob's Threema identity or profile.

### Matrix-side ghosting

Incoming Threema contacts are represented as Matrix ghost users owned by the Application Service
(`@threema_<identity>:example.org`; see [Ghost Users](#ghost-users)). The real Matrix user remains
present as themselves in the bridged room. Outgoing Matrix messages are read from the room event
stream and forwarded to the correct Threema session.

### Matrix-side double puppeting

Matrix-side double puppeting means using a real Matrix user's access token so the bridge can perform
Matrix actions as that user. This is common in some mautrix bridges, especially for better UX and
encrypted-room support.

Double puppeting is **not implemented**. It is an optional future feature (see `PROJECTPLAN.md`).

Why the bridge works without it:

- The Application Service receives events from rooms it participates in.
- The Matrix user sends messages as themselves in the bridged room.
- Threema-side ownership is handled by the per-user Threema session.
- Double puppeting introduces extra token handling and security risk.

The architecture keeps double puppeting possible later, alongside Matrix E2EE support, but the bridge
today uses Application Service ghost users plus real Matrix users in rooms.

## Ghost Users

Ghost users represent Threema contacts in Matrix.

Implemented ID strategy (`createGhostMatrixUserId` in
`apps/bridge/src/storage/remote-users.ts`):

```text
@threema_<sanitized_threema_identity>:example.org
```

Example (Threema identity `ECHOECHO`):

```text
@threema_echoecho:example.org
```

The Threema identity is lower-cased and sanitized to a valid Matrix localpart. Note that the ghost ID
does **not** encode the owning Matrix user, so two Matrix owners who both have the same Threema
contact currently share one ghost user (their separate portals still keep conversations isolated).
This is an accepted trade-off today; per-owner ghost namespacing is a possible future hardening if
cross-owner display-name or avatar divergence becomes a problem.

## Room Mapping

Each Matrix owner gets a separate Matrix portal room per bridged Threema conversation, for both 1:1
and group conversations. The portal's `conversation_type` is `direct` or `group`, and the Threema
conversation tag distinguishes them (`contact-<identity>` vs `group-<creator>-<hexid>`).

```text
(@alice:example.org, contact-ECHOECHO)            -> !room1:example.org  (direct)
(@bob:example.org,   contact-ECHOECHO)            -> !room2:example.org  (direct)
(@alice:example.org, group-ECHOECHO-fd59…)        -> !room3:example.org  (group)
```

Room mappings always include the Matrix owner user ID. Group rooms currently contain the owner, the
bridge bot, and the ghost(s) of the message sender(s); full group membership sync is on the roadmap.

## Storage Model

Bridge metadata must be stored through a database abstraction that can support PostgreSQL and SQLite.
PostgreSQL must be treated as a first-class target and should be recommended for multi-user
deployments. SQLite can be supported for local development and small single-user instances.

Do not hard-code SQLite-specific SQL, file paths, auto-increment behavior, JSON operators, or locking
semantics in the domain logic. Dialect-specific behavior must be isolated in migrations or a database
adapter.

Suggested tables or collections:

```text
user_logins
- matrix_user_id
- login_id
- status
- profile_dir
- created_at
- updated_at

remote_users
- owner_matrix_user_id
- login_id
- threema_identity
- matrix_user_id
- display_name
- avatar_hash

portals
- owner_matrix_user_id
- login_id
- threema_conversation_id
- matrix_room_id
- conversation_type
- created_at
- updated_at

events
- owner_matrix_user_id
- login_id
- threema_message_id
- matrix_event_id
- direction
- timestamp

bridge_state
- owner_matrix_user_id
- login_id
- key
- value
```

Every mapping table must include `owner_matrix_user_id` unless it is truly global.

The `profile_dir` points to the Threema Desktop profile/key-storage directory for that login. It is
not the primary source of bridge metadata. The database is the source of truth for which Matrix users
are linked, which rooms exist, and how events map between networks.

### Schema migrations

The bridge runs against live, persistent multi-user databases, so the schema evolves through a
**versioned, forward-only migration runner** rather than ad-hoc DDL. The runner lives in
`apps/bridge/src/storage/migrations.ts` and runs on every startup via `migrate()`, which both
`PostgresBridgeDatabase` and `SqliteBridgeDatabase` delegate to it through the shared `SqlExecutor`
seam.

How it works:

- A bookkeeping table `schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`
  records which versions have been applied. It is deliberately separate from `bridge_state`.
- `MIGRATIONS` is an ordered, append-only list of steps, each with a strictly increasing integer
  `version`, a `name`, and an `up(executor, dialect)` routine that issues statements through the
  dialect-neutral `SqlExecutor`. The runner rejects a list whose versions are not strictly increasing.
- On start, the runner ensures `schema_migrations` exists, reads the current `MAX(version)`, and
  applies every step with a higher version in ascending order. Each step runs in its own transaction
  (`BEGIN` → `up()` → record the version row → `COMMIT`, `ROLLBACK` on any error), so a database is
  never left with a half-applied step or a recorded-but-unapplied version.
- **Migration #1 (`baseline-schema`)** is the original `CREATE TABLE/INDEX IF NOT EXISTS` set. Because
  those statements stay `IF NOT EXISTS`, a database created before the runner existed is *adopted*
  non-destructively: re-running them is a no-op on the existing tables, after which version 1 is
  recorded. A fresh database runs the same statements to create everything. Both converge to an
  identical version-1 schema.
- SQLite drives `BEGIN`/`COMMIT`/`ROLLBACK` through `DatabaseSync.exec`; PostgreSQL issues them as
  plain statements on its single `pg.Client`. If a connection pool is ever introduced (review finding
  ARC-05), the transaction boundary must move to a single pinned/checked-out connection.

**Adding a schema change:** append a new `Migration` to `MIGRATIONS` with the next `version`, never
edit a released one, keep its SQL dialect-neutral (or branch on `dialect` inside `up`), and add a test
that starts from the prior schema, applies the step, and asserts the result — alongside the fresh
install path. See the developer rules in `AGENTS.md` ("Schema Migrations") and the tests in
`apps/bridge/test/migrations.test.ts`.

## Admin and Pairing Flow

Pairing must be initiated by an authorized Matrix user.

Command model (implemented):

```text
!threema help
!threema status
!threema pair
!threema stop-pairing
!threema unpair
!threema repair-rooms
```

In a management room the `!threema` prefix is optional; the bare command word is accepted.

Pairing flow:

```text
1. Matrix user sends !threema pair in their management room.
2. Bridge creates or loads that user's bridge session.
3. Bridge starts Threema Desktop's existing secondary-device join flow.
4. Bridge sends the pairing QR code, pairing URL, or equivalent pairing data to the management room.
5. User scans it with their Threema mobile app.
6. Bridge stores the resulting profile/key storage in that user's profile directory.
7. Bridge starts the user's Threema session.
8. Bridge confirms success in Matrix.
```

## Message Flow: Threema to Matrix

```text
1. Threema user sends a text or media message (1:1 or group).
2. The headless Threema Desktop backend receives and decrypts it and fires a new-message notification.
3. The runtime loader normalizes it into an IncomingThreemaMessageEvent. For media, it downloads the
   blob from the Threema blob mirror and decrypts it (NaCl secretbox) inside the headless host.
   Outbound (self-sent) notifications are filtered out to prevent echo loops.
4. main.ts routes by conversation type: routeIncomingText / routeIncomingMedia (1:1) or
   routeIncomingGroupText / routeIncomingGroupMedia (group).
5. The router ensures the contact ghost user and the owner's portal room (creating them if needed).
6. The ghost user sends m.text or m.image/m.video/m.audio/m.file (caption as body) into the room.
7. The Threema↔Matrix event mapping is stored.
```

## Message Flow: Matrix to Threema

```text
1. Matrix user sends m.room.message (text or media) in a bridged room.
2. The Matrix layer ignores events from the bridge bot and ghost users.
3. AppServiceTextMessageRouter resolves the portal (incl. owner) and checks event ownership.
4. The owner's ThreemaBridgeClient sends the message to the portal's Threema conversation tag
   (1:1 or group). Media is downloaded from the Matrix content repo and sent as a Threema file/image.
5. The event mapping is stored.
6. Delivery failures are reported as a notice in the room/management room.
```

## Validation and Testing Strategy

The bridge is covered by 105 automated tests across these layers:

```text
Unit tests
- Config parsing
- Matrix ID / ghost ID generation
- mapping lookups
- loop prevention
- command parsing

Contract tests
- Matrix layer against a fake ThreemaBridgeClient
- Threema adapter against a narrow expected interface
- Session manager with multiple fake user sessions

Integration tests
- AppService event handling, room creation, ghost user sending
- Matrix-to-fake-Threema routing

Manual / live Threema tests
- real secondary-device pairing, restart reload, receiving and sending real messages
```

> Historical note: the project was bootstrapped through Go/No-Go gates G1–G9 (headless start,
> headless profile inspection, headless identity load, real pairing, restart persistence, multi-user
> isolation, AppService routing, real Threema↔Matrix text). All passed; the gate process is retired
> and the earlier "no media/groups before text MVP" rule no longer applies.

## Configuration

The bridge is configured by a YAML file (path via `BRIDGE_CONFIG`), validated by
`apps/bridge/src/config.ts`. The top-level sections are `homeserver`, `appservice`, `bridge`,
`database`, and `threema`, plus `profiles_dir` and `logging`. See the fully documented examples:

- `dev/config/bridge.dev.yaml.example` — development
- `docker/config.production.yaml.example` — production

Shape (abridged):

```yaml
homeserver: { domain, address }
appservice: { address, hostname, port, registration, as_token, hs_token, sender_localpart, id }
database:   { type: postgres|sqlite, uri }
bridge:
  username_template: "threema_{{.Identity}}"
  displayname_template: "{{.Name}} (Threema)"
  command_prefix: "!threema"
  allowed_users: ["@*:example.org"]
threema:    { environment: live|sandbox }
profiles_dir: /data/profiles   # per-login Threema profile/key-storage (separate from the metadata DB)
logging:    { level, format }
```

## Security Rules

- Never log Matrix access tokens.
- Never log Threema keys.
- Never log Threema database keys.
- Never log pairing secrets.
- Keep each user's Threema profile directory isolated.
- Validate that a Matrix event belongs to the correct owner before sending anything to Threema.
- Avoid broad catch-and-ignore error handling.
- Report user-actionable failures in the management room.

## Upstream Merge Strategy

The bridge should remain merge-friendly:

- Prefer new files under `apps/bridge`.
- Keep modifications to upstream files minimal.
- Avoid formatting upstream files.
- Avoid moving upstream files.
- Add only small exports or build hooks when needed.
- Keep all Threema internal API use in `ThreemaDesktopAdapter`.

Expected update flow:

```bash
git fetch upstream
git checkout bridge-main
git merge upstream/stable
pnpm install
pnpm run build:bridge
pnpm run test:bridge
```
