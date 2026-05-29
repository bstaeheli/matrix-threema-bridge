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

These findings support building a headless bridge target that reuses backend APIs rather than driving
Electron.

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

Unlike some mautrix deployments where group portals may be shared between users, the MVP should keep
Threema portals private per Matrix owner user. This is safer for the first multi-user implementation
and avoids accidental leakage between users who happen to share the same Threema contact or group.

## Session Manager

The session manager owns all per-user Threema sessions.

Responsibilities:

- Create and load user bridge sessions.
- Ensure one active Threema runtime per linked Matrix user.
- Keep profile directories isolated.
- Start pairing for a specific Matrix user.
- Stop or reconnect a specific user session.
- Route Matrix events to the correct Threema session.
- Route Threema events back to the correct Matrix rooms.

Suggested interface:

```ts
export interface BridgeSessionManager {
    getSession(matrixUserId: string): Promise<UserBridgeSession | undefined>;
    createSession(matrixUserId: string): Promise<UserBridgeSession>;
    startSession(matrixUserId: string): Promise<UserBridgeSession>;
    stopSession(matrixUserId: string): Promise<void>;
    listSessions(): Promise<UserBridgeSessionSummary[]>;
}
```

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

Suggested public interface:

```ts
export interface ThreemaBridgeClient {
    hasIdentity(): Promise<boolean>;
    startPairing(options: StartPairingOptions): Promise<PairingSession>;
    loadExistingIdentity(options: LoadIdentityOptions): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
    getOwnIdentity(): Promise<ThreemaOwnIdentity>;
    listConversations(): Promise<ThreemaConversation[]>;
    listContacts(): Promise<ThreemaContact[]>;
    sendTextMessage(
        conversationId: ThreemaConversationId,
        text: string,
        options?: SendMessageOptions,
    ): Promise<ThreemaMessageId>;
    on(event: 'message', handler: (event: ThreemaIncomingMessageEvent) => void): void;
    on(event: 'conversation-updated', handler: (event: ThreemaConversationUpdatedEvent) => void): void;
    on(event: 'connection-state', handler: (event: ThreemaConnectionStateEvent) => void): void;
}
```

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

For the MVP, incoming Threema contacts are represented as Matrix ghost users owned by the Application
Service.

```text
Threema contact ECHOECHO for Alice -> @threema_<alice_hash>_ECHOECHO:example.org
Threema contact ECHOECHO for Bob   -> @threema_<bob_hash>_ECHOECHO:example.org
```

The real Matrix user remains present as themselves in the bridged room. Outgoing Matrix messages are
read from the room event stream and forwarded to the correct Threema session.

### Matrix-side double puppeting

Matrix-side double puppeting means using a real Matrix user's access token so the bridge can perform
Matrix actions as that user. This is common in some mautrix bridges, especially for better UX and
encrypted-room support.

Double puppeting is not required for the MVP and should not be implemented first.

Reasons:

- The Application Service can already receive events from rooms it participates in.
- The Matrix user can send messages as themselves in the bridged room.
- Threema-side ownership is handled by the per-user Threema session.
- Double puppeting introduces extra token handling and security risk.
- Matrix E2EE support is out of scope for the MVP.

The architecture should keep double puppeting possible later, but the MVP should use Application
Service ghost users plus real Matrix users in rooms.

## Ghost Users

Ghost users represent Threema contacts in Matrix.

For multi-user support, ghost user IDs must avoid collisions. Two Matrix users may both have a
Threema contact with the same Threema ID but different display expectations or room mappings.

Recommended ID strategy:

```text
@threema_<owner_hash>_<threema_identity>:example.org
```

Example:

```text
@threema_a1b2c3d4_ECHOECHO:example.org
```

Where `owner_hash` is a stable, non-secret hash derived from the owning Matrix user ID.

## Room Mapping

For the MVP, each Matrix user gets a separate Matrix room for each bridged Threema 1:1 conversation.

```text
(@alice:example.org, Threema conversation ECHOECHO) -> !room1:example.org
(@bob:example.org, Threema conversation ECHOECHO)   -> !room2:example.org
```

Room mappings must include the Matrix owner user ID.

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

## Admin and Pairing Flow

Pairing must be initiated by an authorized Matrix user.

MVP command model:

```text
!threema status
!threema pair
!threema stop-pairing
!threema reconnect
!threema logout
```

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
1. Threema user sends text message.
2. Existing Threema Desktop backend receives and decrypts message.
3. ThreemaBridgeClient emits normalized message event.
4. Session manager identifies owning Matrix user.
5. Mapping store finds or creates Matrix room.
6. Matrix ghost user sends message into the room.
7. Event mapping is stored.
```

## Message Flow: Matrix to Threema

```text
1. Matrix user sends m.room.message in bridged room.
2. Matrix layer ignores messages from bridge bot or ghost users.
3. Matrix layer resolves room mapping including owner Matrix user ID.
4. Session manager routes message to the owner's ThreemaBridgeClient.
5. ThreemaBridgeClient sends text message through existing Threema Desktop backend.
6. Event mapping is stored.
7. Errors are reported to the Matrix room or management room.
```

## Validation and Testing Strategy

The project must be developed through short feasibility gates. Each gate should prove or disprove one
architectural assumption before significant follow-up work starts.

### Test layers

```text
Unit tests
- Config parsing
- Matrix ID generation
- owner_hash generation
- mapping lookups
- loop prevention
- command parsing

Contract tests
- Matrix layer against a fake ThreemaBridgeClient
- Threema adapter against a narrow expected interface
- Session manager with multiple fake user sessions

Integration tests
- Local Matrix homeserver plus Application Service registration
- AppService command handling
- room creation
- ghost user sending
- Matrix-to-fake-Threema routing

Manual or semi-automated Threema tests
- real secondary-device pairing
- loading paired profile after restart
- receiving one test Threema message
- sending one test Threema message
```

### Mandatory gates

The agent must stop and reassess the architecture if any of these gates fails.

| Gate | Question | Required proof |
|---|---|---|
| G1 | Can `apps/bridge` run without Electron? | `pnpm run dev:bridge` starts and exits cleanly |
| G2 | Can existing Threema profile state be inspected headlessly? | `hasIdentity(profileDir)` works in Node |
| G3 | Can an existing Threema identity be loaded headlessly? | `loadExistingIdentity()` works without Electron |
| G4 | Can secondary-device pairing be driven headlessly? | A real Threema mobile app can pair with the bridge |
| G5 | Can one user session survive restart? | Paired profile reloads and reconnects |
| G6 | Can two users be isolated? | Alice and Bob can pair separate identities with separate profile dirs |
| G7 | Can Matrix AppService routing work without Threema? | Matrix events route to a fake Threema client |
| G8 | Can Threema-to-Matrix text work? | One real incoming Threema text appears in Matrix |
| G9 | Can Matrix-to-Threema text work? | One Matrix text reaches a real Threema contact |

### Fail-fast rule

No broad feature work should start before gates G1 through G4 pass. In particular, do not implement
media, groups, receipts, backfill, Matrix E2EE, or double puppeting until the multi-user text MVP is
proven end to end.

## Configuration

Example:

```yaml
bridge:
  domain: example.org
  bindAddress: 127.0.0.1
  port: 9009
  publicUrl: http://127.0.0.1:9009
  dataDir: ./data
  logLevel: info

database:
  # Supported: postgres, sqlite
  type: postgres
  # PostgreSQL example:
  uri: postgres://matrix_threema:CHANGE_ME@postgres/matrix_threema?sslmode=disable
  # SQLite development example:
  # uri: file:./data/bridge.sqlite
  maxOpenConnections: 5
  maxIdleConnections: 1

matrix:
  homeserverUrl: https://matrix.example.org
  serverName: example.org
  appserviceToken: CHANGE_ME
  homeserverToken: CHANGE_ME
  botUserId: "@threemabridge:example.org"
  userPrefix: "threema_"
  registrationPath: ./registration.yaml

threema:
  # Stores opaque Threema Desktop profile/key-storage state per login.
  # This is separate from the bridge metadata database.
  profileRootDir: ./data/threema-profiles
  restoreOldMessagesOnPairing: false

admin:
  allowUsers:
    - "@alice:example.org"
    - "@bob:example.org"
  allowRegistration: false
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

