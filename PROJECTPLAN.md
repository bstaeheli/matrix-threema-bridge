# Project Plan

## Objective

A headless, multi-user Matrix–Threema bridge that reuses the official Threema Desktop backend for all
Threema-specific behavior and `matrix-appservice-bridge` for the Matrix Application Service side. The
MVP (multi-user 1:1 text) is complete; media and group chats are implemented. This plan tracks what
is done and prioritizes the next phases.

See `ARCHITECTURE.md` for the design and `AGENTS.md` for the standing rules (these are not repeated
here).

## Current Status — Completed

The bridge is past MVP and runs against live Threema. Implemented and verified end-to-end:

- **Multi-user provisioning & pairing** — per-user Threema secondary-device login; QR pairing in the
  Matrix management room; raw join URI treated as secret.
- **Sessions** — one runtime session per Matrix-owned login, restored on startup, with reconnect and
  ordered graceful shutdown (`BridgeSessionManager`).
- **Messaging, both directions** — 1:1 **and** group; text **and** media (image / video / audio /
  file) with captions; reactions; read receipts; echo-loop prevention for bridge-originated messages.
- **Backfill** — messages missed while offline are fetched on startup (`backfillMessagesSince`).
- **Ghosts & portals** — `@threema_<identity>` ghosts, per-owner portal rooms (`direct`/`group`),
  configurable `displayname_template`, stale-portal recovery, `repair-rooms`.
- **Management commands** — `pair`, `help`, `status`, `stop-pairing`, `unpair`, `repair-rooms`.
- **Storage** — PostgreSQL (first-class) and SQLite behind dialect-neutral interfaces; per-login
  filesystem profile/key-storage isolated from the metadata DB.
- **Headless runtime** — upstream backend worker bundled with esbuild (no Electron); media blobs
  fetched from the Threema blob mirror and NaCl-decrypted in-host.
- **Ops** — production Docker image, Forgejo CI pipeline (`docs/RELEASING.md`), bridge version in
  startup log / `/health` / `!threema status`. 105 automated tests.

> Historical note: bootstrapped through Go/No-Go gates G1–G9 (headless start, headless identity
> load, real pairing, restart persistence, multi-user isolation, AppService routing, real Threema↔
> Matrix text). All passed; the gate process is retired.

## Roadmap

Prioritized phases. Each lists scope, acceptance criteria, and the main code touched. Phases are
independent enough to ship one at a time.

### Phase 1 — Avatars & group completeness

Goal: make ghosts and group rooms look correct and stay in sync.

Scope:
- Fetch a Threema contact's profile picture in the headless host and expose it on incoming events /
  backfill; set it as the ghost's Matrix avatar via a new `MatrixRoomService` method (mirror the
  existing `ensureGhostProfile` display-name path in `ThreemaIncomingTextRouter.#ensureGhostAndPortal`).
- Persist/compare the avatar via the existing `remote_users.avatar_hash` column to avoid redundant
  uploads.
- Group rooms: sync full membership (invite/join the ghosts of all group members, handle member
  join/leave), keep the group name in sync (already partially via `setRoomName`), and set the group
  avatar.

Acceptance:
- A contact with a profile picture shows that avatar on its Matrix ghost; changing it updates Matrix.
- A bridged group room lists all current members as ghosts and reflects joins/leaves and name/avatar
  changes.

Touched: `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (avatar/member fetch),
`ThreemaBridgeClient.ts`/`HeadlessThreemaBackendHost.ts` (event fields),
`matrix/ThreemaIncomingTextRouter.ts` and `matrix/MatrixAppServiceRuntime.ts`
(`MatrixRoomService` avatar + membership), `storage/SqlRemoteUserStore.ts`.

### Phase 2 — Quoted replies, edits & deletes

Goal: keep bridged conversations faithful over time. All of these are message-relationship features
resolved against the `events` mapping table (counterpart message id ↔ Matrix event id).

Scope:
- **Quoted replies (found missing in the 2026-06-04 live test; both directions currently unbridged):**
  Incoming Threema quote → Matrix rich reply (`m.relates_to` → `m.in_reply_to.event_id` plus a
  fallback formatted body), resolving the quoted Threema message id to its Matrix event via the
  `events` table. Outgoing Matrix rich reply → Threema quote referencing the original Threema message
  id. When the quoted original isn't in the mapping (e.g. pre-bridge history), degrade gracefully to a
  plain message.
- Incoming Threema message edits → Matrix `m.replace`; deletes → Matrix redactions. Add the
  corresponding event types through the incoming routers, resolving the original via the `events`
  mapping table.
- Outgoing Matrix `m.replace` / `m.room.redaction` → corresponding Threema operations in
  `AppServiceTextMessageRouter`.

Acceptance:
- Replying with a quote on either side lands as a quote/rich-reply on the other, threaded to the
  correct original via the event mapping; an unknown original degrades to a plain message (no error).
- Editing/deleting on either side is reflected on the other, matched to the original message via the
  event mapping; no echo loops.

Touched: `HeadlessBackendRuntimeLoader.ts`, `matrix/ThreemaIncomingTextRouter.ts`,
`matrix/AppServiceTextMessageRouter.ts`, `storage/SqlBridgeEventStore.ts` (lookup by counterpart id).

### Phase 3 — Typing notifications

Goal: surface typing presence in both directions (comfort feature).

Scope:
- Typing notifications both directions: Threema typing → Matrix typing; Matrix typing → Threema
  typing.

Acceptance:
- Typing on either side shows through on the other. Configurable; off by default.

Touched: headless runtime (typing events), incoming/outgoing routers; `config.ts` for a toggle.

### Phase 4 — Double puppeting & E2EE

Goal: optional advanced integration (largest effort, security-sensitive).

Scope:
- Matrix-side double puppeting: use a real Matrix user's access token so outgoing messages appear
  from the user themselves; opt-in per user, secure token handling.
- Matrix end-to-bridge encryption (E2EE) for portal rooms.

Acceptance:
- With double puppeting enabled, the owner's own Threema-origin echoes attribute to their real Matrix
  user; portal rooms can be end-to-end encrypted without breaking bridging.

Touched: new credential storage, `MatrixAppServiceRuntime`/room service, crypto/E2EE integration,
`config.ts`.

### Phase 5 — Start conversations from Matrix (open by Threema ID)

Goal: let a Matrix user initiate a 1:1 Threema conversation by ID, instead of only being able
to reply once a contact has messaged them. (Independent of Phases 1–4 and relatively low-effort;
can be picked up early.)

Scope:
- Management command `!threema open <THREEMA-ID>` (aliases `dm`/`pm`) in `ManagementCommandHandler`:
  extend `#parseCommand` to also return the argument (today it drops everything after the verb),
  add the verb(s) to `#knownCommands`, validate the ID (`^[0-9A-Z*][0-9A-Z]{7}$`), and add an
  `openConversationForUser` callback.
- New client capability `openConversation(threemaId)` on `ThreemaBridgeClient`/`LoadedThreemaIdentity`,
  plumbed through the headless runtime. Upstream already supports add-by-identity: `model.contacts`
  does a directory lookup (`this._services.directory.identity(id)`,
  `vendor/threema-desktop/apps/desktop/src/common/model/contact.ts:563`) and `add.fromLocal(...)`
  when the contact is missing; return the `contact-<ID>` tag plus display name.
- Create the portal proactively by factoring an "ensure portal for a contact conversation" helper
  out of `ThreemaIncomingTextRouter.#ensureGhostAndPortal` and sharing it; key on `contact-<ID>` so
  a later incoming message reuses the same room.

Acceptance:
- `!threema open <ID>` for a never-contacted ID creates a Matrix portal; a message typed there is
  delivered on Threema; a reply lands in the same room. Idempotent for an existing contact; friendly
  errors for invalid/unknown IDs.

Touched: `management/ManagementCommandHandler.ts`, `main.ts` (wiring),
`threema/ThreemaBridgeClient.ts` + `threema/HeadlessBackendRuntimeLoader.ts` (new capability),
`matrix/ThreemaIncomingTextRouter.ts` (shared ensure-portal helper).

## Critical Risks

| Risk | Impact | Mitigation |
|---|---:|---|
| Upstream Threema internal APIs change | High | Keep all internal usage behind `ThreemaDesktopAdapter`; pin the `vendor/threema-desktop` submodule and merge deliberately |
| Multi-user state leaks between users | High | `owner_matrix_user_id` + `login_id` in every user-specific record; ownership checks before any Threema send |
| Upstream merge conflicts grow over time | Medium | Keep bridge code in `apps/bridge`; touch upstream only via small exports/build hooks |
| AGPL obligations | High | Keep the whole project AGPL-compatible; preserve upstream notices |
| Double puppeting / E2EE token handling | High | Treat as opt-in; isolate secret handling; never log tokens |

## Known limitations

- **All Threema logins share one key-storage password** — the operator's `THREEMA_KEY_STORAGE_PASSWORD`
  (`main.ts` `keyStoragePasswordForLogin`). Each user's profile/key storage lives in its own directory
  (`profiles_dir/<loginId>`) and is separately encrypted, but with the same secret. Acceptable for the
  first multi-user cut (it is an operator secret, not an end-user one); per-user passwords are future
  hardening.
- Ghost IDs are not namespaced per owner, so two Matrix owners sharing a Threema contact share one
  ghost (portals still isolate conversations). Per-owner ghost namespacing is possible future
  hardening.
- Group rooms currently contain only the owner, the bridge bot, and message senders' ghosts until
  Phase 1 lands full membership sync.
- `stop-pairing` provides management UX; real cancellation depends on the underlying Threema pairing
  operation exposing a cancellable handle.
- **Inbound images/files arrive with noticeable latency**: the headless blob download waits for the
  message's blob state to become downloadable before doing the direct blob-mirror fetch
  (`HeadlessBackendRuntimeLoader.ts`, `blob state after wait: <state> - attempting direct download`).
  Pre-existing and independent of the process-per-login split. Worth profiling the wait/poll and
  whether the direct download can start sooner (text and outbound media are not affected).
- ~~`UserBridgeSession.stop()` is a no-op → `4112 Duplicate connection` flap~~ — **resolved.** First by
  the real `disconnect()` teardown (COR-01, commit `2d34ea0`), then structurally by the process-per-login
  architecture (ARC-08): `stop()` SIGTERMs the login's worker child and every reconnect is a brand-new
  process (`ReconnectSupervisor`, WI-5), so two backends never share an OS process and the device-ID
  collision cannot recur.
- **`status` observability gaps** (`management/ManagementCommandHandler.#sendStatus`): the bridge
  version is only printed when a login exists (not in the "no login yet" reply); and `Session status:
  running` reflects only that `loadExistingIdentity()` resolved (backend created) — it is never updated
  from the live Threema connection, so it can read `running` while the mediator link is down. Print the
  version in both branches and surface a real connection state (the runtime already logs
  `loadingState 'ready'` / `connection.*` transitions).
- **In-flight backfill not bounded on shutdown**: the startup backfill IIFEs are not explicitly
  awaited or cancelled with a bounded timeout; they run to completion or are abandoned on process exit.
- **Factory runtime still an embedded string**: the small factory-runtime source
  (`createHeadlessDesktopFactoryVirtualSource`, ~130 lines) in `HeadlessBackendRuntimeLoader.ts` is
  still an inline string literal — not type-checked or linted. The main runtime is extracted to a real
  file (`threema/runtime/headless-backend-runtime.runtime.ts`). The factory string can be extracted
  as a follow-up.
- **`main.ts` decomposition deferred**: `main.ts` still mixes config wiring, live dispatch, backfill,
  and shutdown in one ~600-line file.
- **`exactOptionalPropertyTypes` tsconfig flag deferred**: the `?:` + `?? undefined` patterns in the
  codebase need a dedicated pass before this strict flag can be enabled in `tsconfig.base.json`.
