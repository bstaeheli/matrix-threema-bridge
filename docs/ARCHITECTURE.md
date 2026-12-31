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

- The project is a Node.js 24 / TypeScript / Rust / WASM monorepo.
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

The bridge runs as a **parent supervisor process plus one child worker process per active login**
(see [Process Model](#process-model-one-backend-process-per-login-arc-08) below). The parent owns the
Matrix side; each child owns exactly one Threema backend.

```text
┌─────────────────────────────────────────────────────────────┐
│ Matrix Homeserver                                           │
└───────────────────────┬─────────────────────────────────────┘
                        │ Matrix Application Service API
┌───────────────────────▼─────────────────────────────────────┐
│ Parent supervisor process (exactly one)                     │
│                                                             │
│  ┌───────────────────────┐    ┌───────────────────────────┐ │
│  │ Matrix AppService     │    │ Admin Command Layer       │ │
│  │ matrix-appservice-    │    │ Pairing/status commands   │ │
│  │ bridge                │    └───────────────────────────┘ │
│  └───────────┬───────────┘                                  │
│  ┌───────────▼───────────┐    ┌───────────────────────────┐ │
│  │ Session Manager +     │    │ Mapping Store             │ │
│  │ ReconnectSupervisor   │    │ users/rooms/events/state  │ │
│  └───────────┬───────────┘    └───────────────────────────┘ │
│  ┌───────────▼───────────┐  (one ChildWorkerClient per login)│
│  │ ChildWorkerClient     │  implements ThreemaBridgeClient   │
│  └───────────┬───────────┘                                  │
└──────────────┼──────────────────────────────────────────────┘
               │ child_process.fork IPC (serialization: advanced)
   ┌───────────┴────────────┬───────────────────────┐
   ▼                        ▼                        ▼
┌───────────────────┐  ┌───────────────────┐   (one worker process per
│ Worker: @alice    │  │ Worker: @bob      │    active login)
│ ThreemaDesktop-   │  │ ThreemaDesktop-   │
│ Adapter + headless│  │ Adapter + headless│   Each holds exactly one
│ backend + WASM    │  │ backend + WASM    │   libthreema init.
└───────────────────┘  └───────────────────┘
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

The Matrix-side parent process is shared. Each login's **Threema backend runs in its own child
process** (the runtime is one-backend-per-OS-process — see Process Model). Threema identity,
credentials, storage, mappings, and backend runtime state are per Matrix user/login.

The per-user filesystem paths shown above are only for Threema Desktop's opaque profile/key-storage
state (`profiles_dir/<loginId>`, where `loginId = sha256(matrixUserId)`). Bridge metadata such as
users, logins, portals, rooms, and events lives behind a database abstraction and does not depend on
scanning user folders.

## Process Model: One Backend Process Per Login (ARC-08)

**Vendor constraint.** The headless Threema runtime can host **exactly one backend per OS process**:
libthreema's global logging/panic hook initializes once per process, and `createEndpointService`
asserts it is created once. A single process therefore cannot serve more than one Threema identity,
and cannot reconnect or re-pair in-process (an in-process second load panics or collides with
`4112 "Duplicate connection"`). This was proven by a live double-load probe (2026-06-04).

**Outcome.** A **parent supervisor** forks **one child worker process per active login**. The parent
owns the Matrix Application Service listener, the database, the routers, ghost/room management, and the
admin commands — it owns **no** Threema backend. Each child runs exactly one `ThreemaDesktopAdapter` +
headless backend.

### The seam

`ThreemaBridgeClient` (`apps/bridge/src/threema/ThreemaBridgeClient.ts`) is the boundary between the
Matrix side and the Threema side. In the parent, `clientFactory(login)` builds a
**`ChildWorkerClient implements ThreemaBridgeClient`** (`apps/bridge/src/worker/ChildWorkerClient.ts`)
that forks a child and proxies every method over IPC. The **child** (`apps/bridge/src/worker/worker.ts`)
runs the real adapter and turns its callbacks into child→parent events. No router or storage code
changes across the seam — they keep talking to a `ThreemaBridgeClient`.

### IPC

- **Transport:** `child_process.fork(workerEntry, { serialization: "advanced", env: { … } })`.
  `serialization: "advanced"` (structured clone) carries `Buffer`/`TypedArray` for media bytes.
  `THREEMA_KEY_STORAGE_PASSWORD` is passed via **env only** — never over an IPC message, never logged.
- **Protocol** (`apps/bridge/src/worker/ipc-protocol.ts`): a discriminated union keyed by
  `kind: "command" | "response" | "event"`, plus a transport-agnostic `RpcEndpoint` that correlates
  each `command` to its `response` by id.
  - Commands (parent→child): `load`, `hasIdentity`, `sendText`, `sendMedia`,
    `waitForBacklog`, `listBackfill`, `fetchBackfill`, `disconnect`, `startPairing`.
  - Events (child→parent): `ready`, `incomingMessage`, `connectionError`, `connectionState`,
    `pairingState`, `fatal`.
- The non-serializable `onPairingState` callback is reconstructed in the parent from `pairingState`
  events.

### Dev vs prod fork target

`resolveWorkerForkTarget` resolves the child entry: in dev it forks `worker.ts` with
`execArgv: ["--import", <absolute tsx loader URL>]` (a bare `--import tsx` fails because it resolves
against the child cwd, which has no top-level `node_modules/tsx` link in this pnpm workspace); in prod
it forks the compiled `dist/worker/worker.js`.

### Lifecycle (exactly one backend load per child)

- **Boot** (`startStoredSessions`): for each `paired` login the parent forks a session child; the child
  loads the identity once, connects, and emits `ready`. The logins start one after the other. The next one
  does not wait long for a slow one: all are started within 30 s, see "Start" below. So with more than about 6
  logins, several load at the same time, which needs more memory and CPU for this moment.
- **Outbound** (Matrix→Threema): `getClient(owner, login)` → that login's `ChildWorkerClient` →
  `sendText`/… → IPC → the child adapter.
- **Inbound** (Threema→Matrix): child `incomingMessage` event → the parent's per-login
  `onIncomingMessage` closure → `ThreemaIncomingTextRouter` (unchanged).
- **Reconnect** (resolves COR-09): on a child `connectionError` or unexpected exit, the
  `ReconnectSupervisor` (`apps/bridge/src/session/ReconnectSupervisor.ts`) re-forks that login's child
  with exponential backoff and a retry cap — a fresh single load, never an in-process reload, isolated
  to that login. A deliberate `disconnect()` is suppressed from this path so it does not self-trigger.
  A session that dies soon after each start keeps its backoff, so the cap applies to it too.
  When the cap is reached, the user gets one message in the management room. A session whose start fails
  (`onStartFailed`), also at the bridge start, is handled in the same way. A new child is forked only after
  the old one has exited, so that two never use the same profile; the same applies to a pairing. If a process does not
  even end after SIGKILL, for example because the disk hangs, the bridge tries again every minute without giving up.
  Meanwhile, `status` says why, and `pair` is refused.
- **Connection status:** in a running child, Threema's own code reconnects every 5 s and reports no error. The child
  sends each change of the state (`connectionState`), and `ConnectionTracker`
  (`apps/bridge/src/session/ConnectionTracker.ts`) turns it into what `status` shows. Five connections in a row that
  reached the server and ended within a minute count as failing. If that lasts for 5 minutes, the user gets one notice in
  the management room, and the next one only after a connection that lasted an hour. Nothing is restarted. A lost internet
  connection does not count.
- **Refusal** (`apps/bridge/src/session/sessionRefusal.ts`): if Threema refuses a session for good (for
  example because the device was removed in the app), it is not reconnected. The worker stops, the user
  gets one message in the management room, and the login gets the status `error`, so it does not start
  again until it is paired. The profile stays. If only the protocol version is not supported, or if
  Threema detected another device with the same ID, the status stays `paired` and the next bridge start
  tries again. If the homeserver is away, sending the message is repeated for about an hour. The same
  applies if the profile cannot be used: the key storage password is wrong, or the key storage is damaged
  or missing. The status stays `paired`, because the bridge administrator may be able to correct that.
- **Unsent messages** (`apps/bridge/src/session/unsentMessages.ts`, #164, #168): Threema Desktop saves an outgoing
  message in its database, but the queue that sends it is only in memory. So after each session start, the bridge sends
  the messages again that Threema has not confirmed (`sentAt` is empty).
  - Only messages from before this session start that come from Matrix (they have a `matrix-to-threema` row in `events`).
    Messages that the user wrote on the phone have no `sentAt` either until the phone reports it. A message that was
    delivered or read counts as sent.
  - They keep their message ID, as they may have arrived: the worker can end between the confirmation and saving it, or
    only some members of a group got the message. Threema's apps drop a message whose ID they already have.
  - The bridge reads each event and its edits from the homeserver first. If the message was deleted, it sends the
    deletion instead. If it was edited, it sends the newest text, then the edit for those who have the old one.
  - Only `M_NOT_FOUND` and `M_FORBIDDEN` mean that the homeserver does not have the event. After everything else, such as
    a 404 of a proxy, the message is held back: nothing is sent unchecked. The bridge asks again every 30 s, and as soon
    as a new message waits. An edit that comes meanwhile is kept in the worker. If there is still no answer when the
    message is 24 h old, it gets the notice below, even if it was deleted.
  - The worker queues the old messages once the backlog of the reflection queue is processed, as it can contain the
    confirmation, but after 45 s at the latest. They go out in the order in which they were saved.
  - New messages wait behind them in the worker, but not longer than 3 s after a login. They are saved before they
    wait, so a stop or a crash does not lose them.
  - Not sent again: messages older than 24 h, those whose event the homeserver does not have (any more), those that a
    session gave up (see "Messages that fail" below), and those that three sessions tried to send. An attempt counts only
    with a login at Threema, and is saved (`unsent_attempts` in `bridge_state`) before the message goes out, in case it is
    what ends the worker. The worker waits up to 5 s until that is saved, but if it fails once, not again in this session.
  - If the chat has another room since then (`reset-portal`, or its room was encrypted), its unsent messages are not sent
    again either: the bridge does not know in which room their events are.
  - One notice per chat names these messages, with the time and a link, but not their text, which the user may have
    deleted meanwhile. The link is missing for messages from an earlier room of the chat. More than 50 get another
    notice. Messages older than 7 days are only counted in the log.
  - A notice is saved (`unsent_notices` in `bridge_state`) before it is sent, and repeated unchanged with the same
    transaction ID until the homeserver has it, also after a restart: after 30 s, later up to every 5 min. If the chat
    refuses it or has no room any more, it goes to the management room. After that, `reported_unsent_messages` has the
    IDs of its messages, which are never sent again. An ID is dropped once Threema does not list the message as unsent
    any more, but not while some chat or message cannot be read.
  - The runtime refuses edits and reactions of a message that is not sent again (`MessageNotSentError`, no error in the
    log). The answer fits the notice, but only the session that gave up a message knows that nothing was sent. After a
    restart, the answer is that it may not have arrived.
  - It sends a deletion, as some members of a group may have the message. It never uses upstream's own deletion: that one
    fails without `sentAt`, and keeps the chat locked until Threema has confirmed it.
  - Known limits: reactions, read marks, edits and deletions that were still queued are lost without a notice. So is a
    message that the worker does not have yet when the bridge ends, for example because its file is still being loaded,
    or that is saved in Threema but whose ID is not saved in `events` yet. If the backlog takes longer than 3 s and a new
    message waits, a delivered message can be sent again. The age counts at the start of a session, not later. After
    `unpair`, nothing is sent again, as the profile is deleted.
- **Messages that fail** (`guardOutgoingTasks` in the runtime file, #167): upstream runs its queue one by one. A task that
  fails ends the connection and stays first in the queue, so one message that always fails would block both directions.
  The runtime wraps the tasks for messages, edits, reactions and deletions, without a change to upstream.
  - A task that fails before it wrote anything, for example because the upload of a file is refused, leaves the queue. The
    connection stays. It is tried again after 10 s, 30 s, 1, 2, 5 and 10 min, then given up. Attempts without a login do
    not count. If the file is missing in the profile, it is given up at once. An edit is given up after 1 min 40 s: it fails
    like this only if the phone has not reported the message as sent.
  - Upstream does not expect that the connection ends while it reflects the "sent" state of a message, or while it handles
    a message from another device during a task. Each of these would end the worker. `patchConnectionEnd` changes these two
    lines when the runtime is bundled.
  - If the connection ends while a task runs, the task stays first in the queue, as in upstream. If it had written something
    on three connections that ended, it may be the reason, so it leaves the queue too. After that, it is tried only on a
    connection that has lasted a minute, one such task at a time, and each connection that ends costs an attempt. If this
    takes more than an hour (without the time when no server is reached), it is given up.
  - A task that fails after it wrote something also leaves the queue, and the connection ends. Upstream must not get a
    `ConnectionClosed` for that: it would wait for the server's answer and count as connected until then, if need be for
    ever. The error has the mark `endsConnection` instead, which `patchConnectionEnd` accepts in the same two lines.
  - Edits and reactions stay behind their message. If it is given up, they are refused. A deletion cancels everything that
    waits, and is sent only if a recipient may have the message.
  - What waits is only in memory. A stop does not wait for it. The next start sends the messages again.
  - A message that is given up gets the notice of "Unsent messages" above (event `messageGivenUp`), whose text says whether
    it can have arrived.
  - Known limits: a hanging upload blocks the queue until Node's `fetch` ends it after 5 min. If a server neither confirms a
    message nor ends the connection, the queue waits. A reaction that is given up is only in the log. If the profile
    picture that is due with a message cannot be uploaded, the message is given up too, after about 20 min.
- **Contacts' messages** (`apps/bridge/src/session/ContactMessageDelivery.ts`): one object per login brings
  them to Matrix, each one once. Live messages are sent directly. What was received while the worker was
  not running (#90), and what could not be sent (#124), is sent in a *pass* over Threema's message store.
  Passes run in the background, one at a time per login. With double puppeting, the owner's own messages from the
  Threema app take the same way (see "Own messages after a stop" below).
  1. Before the child is forked, the parent pins the anchor: the time of the newest
     `threema-to-matrix` event minus 60 s (7 days back if there is none). It is stored in
     `bridge_state` (`offline_backfill_since`) until nothing is missing, so neither live messages nor an
     interrupted pass can move it past messages that are still missing.
  2. After `ready`, the parent sends `waitForBacklog`; the child answers once the phone's reflection backlog is
     **processed**. Upstream's `ReflectionQueueDry` only means *transmitted*, so the child also waits for the
     number of messages the server announced. Until the backlog is listed, live messages wait for a pass, so
     that none overtakes an older one (#161). After that, they are bridged immediately, one after the other in
     each chat.
  3. The first pass then bridges everything newer than the anchor that has no event mapping: `listBackfill`
     returns the ids of all candidates across conversations, oldest first, and `fetchBackfill` one
     message with its media, so there is no cap and no oversized IPC response. If the `waitForBacklog`
     answer takes longer than 45 s, it bridges what is there and repeats the pass when it arrives. Until then,
     live messages wait for a pass, at most every 5 s, for up to 10 min; then they are bridged immediately.
     The first pass covers all chats of the login, so after a start new messages in every chat wait until the older
     ones are sent. After a long downtime with many files, this can take minutes.
  4. If a message cannot be sent or fetched, live or in a pass, the anchor moves to just before the oldest
     such message, and the pass is repeated after 5 s, 10 s and so on up to 5 min. The anchor is deleted
     once nothing is missing. Until then, live messages are not sent directly, but start a pass (at most
     every 5 s), so that none overtakes an older one.
     If the homeserver is away, the bridge asks it every 3 s (`whoami`) until it answers, once for all users
     (`HomeserverWatch`, #176). Then the next pass starts at once, or a few seconds after the last one, and the pauses
     begin again at 5 s. Only an answer with a Matrix error code or the bridge's user ID counts, not the page of a
     proxy. Live messages start no pass in the meantime. The passes with growing pauses go on, in case only that request
     fails. An overloaded homeserver can seem to be away and return again and again: each return until a pass has sent
     something doubles the shortest time between two passes, up to 5 min.
  5. A pass ends at the first message that gets no answer. If the homeserver answers `whoami` at that moment,
     the next pass continues after that message, so one that never gets an answer does not block
     the others. While the homeserver is away, and for 1 min after it returned, the newer messages of the same chat are
     held back after every failure that is not about the message itself, also after a 500 with a Matrix error code:
     the homeserver can answer some requests before it can send. The price is that a message that always gets such an
     error holds up its chat for that minute, and for longer only if the homeserver does not answer `whoami` either and
     nothing gets through in other chats. After it, or without a return (overload), messages can appear in the
     wrong order if the homeserver takes some of them, but not all.
  6. A message is given up after 5 failed attempts, each at least 1 min apart. An attempt counts only if
     the homeserver refused this message, or if another message got through in the same pass, so never
     during an outage. The owner gets one notice for each pass that gives up messages. The attempts are kept in memory,
     the IDs of the last 100 messages given up in `bridge_state`, so that a restart does not try them again.
     A file the Threema server no longer has is replaced by a "Media unavailable" notice.
  7. When the download of a file starts, the child announces the message without it (`mediaPending`), and the
     message counts as missing: the anchor stays before it, and read receipts of the chat wait. It is delivered once
     the download is over, which goes on for as long as data comes in. No other message waits for it, so it can appear
     below newer ones. In case it is not delivered (failed download, restart), passes ask for it, at most 20 s
     apart. They wait up to 10 s for a download they start. A failed one counts as an attempt if any other
     message got through since the last one. A file the contact deletes during its download is not delivered, and
     the next pass takes it off the list. The message-store observer handles all files; the notification hook
     only passes on texts.
  8. Stopping a session ends its passes first and waits up to 5 s for the messages being sent, so that
     their events, or their failure, are recorded before the database closes.

  Repeating leaves no duplicates. The transaction ID of a send comes from the Threema sender and message
  ID, so the homeserver returns the first event if only its answer was lost. Synapse keeps these IDs in
  memory for 30 to 60 min; if it restarts between storing an event and answering, the event appears twice.
  A portal room carries an ID in its `m.room.create` event, by which a repeated creation finds it. If it finds
  nothing, it waits until 2 min after the failed attempt, as the homeserver may still be working on it, unless the
  connection was not possible at all. Because of the pauses between the passes, the first message of a new chat can
  arrive about 2.5 min late then, or up to 5 min if the attempt was a later one. It does not wait if the homeserver was
  not asked for a room yet, for example because registering the contact failed. If one of the contact's rooms cannot
  be read, it may be the one, so the search goes on until that lasted for 2 min although the homeserver lists the rooms.
  A second room appears only if the creation takes longer than that, if the created room itself stays unreadable, or if
  the bridge restarts in between.

  A portal room that the ghost can no longer use (403, for example because it was deleted) is replaced, but not a
  room that has not accepted a message yet, and at most one for each message: otherwise the homeserver refuses the
  message, and every repeat would create a room.

  Threema marks a whole conversation as read, so the owner's read receipt waits until the first pass is
  complete and no message of that conversation is missing. If a missing message was sent in the meantime,
  the receipt is dropped, because the owner had not seen that message; reading it sends a new one. If the worker
  never reports the backlog as processed, receipts are passed on after 10 min.

  Known limit: a reply to a file that is still being downloaded does not wait for it, so it arrives without its link to
  the file. This applies to replies of contacts and of the owner.

  A live message whose sending takes more than 30 s, or that waits that long behind another one of its chat, is in the
  anchor from then on, so that the next start finds it if the bridge is stopped or killed. A shorter time is covered by
  the 60 s of step 1. It does not count as failed, so other chats do not wait for it.

  What refers to a message waits until that message is in Matrix or was given up (`afterMessage`), also if it is being
  sent right now or a contact's file is still being downloaded. What refers to the same message is handled one after
  the other, nothing else waits for it, and it starts no pass. The owner's own reactions go to `OwnEventQueue` after that.

  Contacts' reactions, withdrawn reactions, edits and deletions are repeated until they are in Matrix (`deliverChange`,
  #169):

  - Each one is in the table `contact_changes` from before its first attempt until it is done, so it survives a restart.
    The new text of an edit is not stored. After a restart, the bridge reads it from Threema's profile.
  - What failed is repeated at the end of the passes, after the missing messages, so with the same pauses and the same
    signal when the homeserver is back. During an outage, there is no attempt right away.
  - A new edit replaces one that waits. A deletion replaces everything that waits for its message. A reaction and its
    withdrawal are both sent, in this order. Each attempt to send a reaction has the same transaction ID, so if only
    the answer was lost, the next attempt still gets the event ID, which the withdrawal needs.
  - A change is given up after 5 failed attempts, each at least 1 min apart. An attempt counts if
    the homeserver refused the change, if an edit cannot be read, or if anything else of this login got through since
    the last attempt that counted, in a pass or directly. That is in the log, and for a deletion the owner gets a
    notice.
  - If the message itself was given up, or is not sent at all, the change is dropped at once, with a line in the log.

  Not repeated: read marks, of contacts and of the owner. The next one in the chat makes up for one that failed. After
  10 min without the message, there is a line in the log and the mark is lost. It is also lost if the bridge stops while
  it waits.

  Not noticed: what contacts change while the bridge or its Threema session is stopped.

  If a contact deletes a message, the bridge redacts its edits too, then the original event (#130). The
  edits are not in the database, so it asks the homeserver for them first; Synapse does not return them
  any more once the original is redacted. What fails is tried once more after 2 s. If the homeserver is away, the whole
  deletion is repeated, and the original is not redacted before its edits. But if it is up, for at least 1 min after an
  outage, and only this request keeps failing, or if it refuses it, the original is redacted anyway, so that it does
  not stay readable because of its edits. An edit that stays is in the log.

  **Own messages after a stop** (#175). With double puppeting, passes also take what the owner wrote in the Threema app,
  and send it as the owner:

  - *Order:* own messages have no `receivedAt`. Upstream orders a chat by the `ordinal`, which is `receivedAt` for a
    contact's message, and the time of sending for an own one, or of writing while it is not sent. The common list uses
    it for own messages, so the order in Matrix is that of the Threema app.
  - *Since when:* `bridge_state` contains the time when double puppeting was switched on (`own_messages_since`): the
    first start of a login with it, also after an update from a version without this entry. A start without double
    puppeting deletes the entry. What was written before is never sent.
  - *Messages from Matrix* are own messages in Threema too. Their Threema ID is in `events`, so they are skipped. The
    bridge learns this ID only after the message is in Threema. If it is killed in between, the row has no ID. So for
    an own message without a row, the bridge looks for rows without an ID from the 10 min before the message was
    written, and reads these events from Matrix. If one is a message with the same text, or a file of the same size, in
    this room, the message is that one, and the row gets its ID. The row also stays if a worker ends during a send. A
    message that the owner writes in Threema with the same text in this time is taken for the one from Matrix.
  - *Not sent, but no reason to wait:* a message in a group without a room (#121), and one that the homeserver does not
    let the bridge send as the owner. Both are in the log.
  - A message that the homeserver refuses, for example because the file is too large, is repeated and given up like one
    of a contact, with a notice.

  The message-store observer skips contacts' messages received more than 10 s before the child started; those are
  the first pass's job. It passes on own messages of any age when they are added, because a phone that was offline sends
  them later. Of old files, it announces only that they are there, and the passes fetch them one by one. Where both see
  a message, `ThreemaIncomingTextRouter` serializes check and send per Threema message id, so it is sent once.
- **Pairing** (resolves COR-08): `!threema pair` → `ChildWorkerClient.startPairing` forks a transient
  **pairing child** (`BRIDGE_WORKER_MODE=pair`) that streams QR/emoji as `pairingState` events, writes
  key storage, and **exits**. `startPairing` resolves only after that exit, so the pairing connection
  is closed before `completePairing` forks a fresh **session child**. The pairing child writes to
  `<profile>.pairing`; the parent puts it in place of the old profile after that exit and then deletes
  the old one, so a failed pairing leaves the old profile intact. The old one waits in
  `<profile>.replaced` during that change; if the bridge stops in between, the next load or pairing
  finishes it. Pair and load never share a
  process → no endpoint-once trip and no `4112`. `!threema stop-pairing` and the 5-minute limit
  terminate the pairing child and delete `<profile>.pairing`. Once the child reports the `encrypting`
  phase, a stop is refused, because Threema has linked the device by then. `!threema unpair` ends a
  running pairing in any phase and discards its result. A shutdown ends it like `stop-pairing`,
  so it does not wait for a pairing that Threema is just completing: the user then has to pair again.
- **Shutdown:** the parent closes the Matrix listener, gives the events that are left up to 5 s (see "Order" below),
  cancels pending reconnects, stops all children at the same time, and closes the database. Before a child
  disconnects, it waits up to 10 s until Threema has what is queued (`finishSending`), because that queue is only in
  memory: messages, reactions, edits and deletions. It does not wait if nothing is queued or if there is no
  connection. A child that hangs is ended with SIGTERM, then SIGKILL. All this takes less than 30 s in the worst case,
  so `stop_grace_period` should be 30 s. After an earlier kill, for example after Docker's default of 10 s, the next
  start sends the messages that were left (see "Unsent messages" above). Only this shutdown waits: `unpair`, a pairing
  and a reconnect do not.
- **Loss of the parent:** if the parent is killed, crashes or ends itself after an unexpected error, the IPC
  channel closes, and each child, also a loading or pairing one, logs that and exits. Otherwise the open
  connection to Threema would keep it running next to the new child after a restart. A child that is already
  shutting down gets 3 s to finish. A pairing is lost, as its result needs the parent.

### Prebuilt runtime artifact (optimization)

Each child would otherwise re-bundle the vendor runtime with esbuild on boot (~5–8s). Instead the
parent builds the runtime once at startup (`prebuildHeadlessRuntimeArtifact`, esbuild only — no WASM
init) to a stable path and publishes it via `BRIDGE_RUNTIME_ARTIFACT`; each child `import()`s the
prebuilt `.mjs` (still a fresh process-local WASM init per child). Best-effort: if the prebuild fails
or the artifact is missing, a child falls back to building its own. The artifact is removed on shutdown.

The container image differs: its build runs `dist/prebuildRuntime.js`, which runs the backend preflight
and writes one artifact per Threema environment into the vendor tree, and sets
`BRIDGE_PREBUILT_RUNTIME=1`. The bridge then only reads that artifact, skips the preflight in the
workers and refuses to start if the artifact is missing. It writes nothing outside `/data` and the
temp directory, so the image runs under any uid and with a read-only root filesystem. Running from
source never sets the variable and always bundles fresh.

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
backend internals. It runs **inside each login's child worker process** (not the parent); the parent
reaches it only over the IPC seam via `ChildWorkerClient` (see
[Process Model](#process-model-one-backend-process-per-login-arc-08)).

```text
apps/bridge/src/threema/ThreemaDesktopAdapter.ts   (runs in the child worker)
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
    waitForBacklogProcessed(): Promise<void>;
    listBackfillCandidates(sinceMs: number): Promise<BackfillCandidateList>;
    fetchBackfillMessage(conversationTag: string, messageId: string): Promise<BackfillFetchResult>;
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

Matrix-side double puppeting means that the bridge can perform Matrix actions as the real Matrix user,
instead of only as an Application Service ghost or ordinary room participant. This is the mautrix-style
["appservice double puppet" method](https://docs.mau.fi/bridges/general/double-puppeting.html): a
dedicated homeserver appservice (`matrix-appservice-double-puppet` in the MDAD playbook) covers all users
of the homeserver, and the bridge sends its requests with that appservice's `as_token` (not the bridge's)
and the `user_id` of the owner.

Double puppeting is **implemented and opt-in** (`double_puppet.enabled` in config, off by default;
tracked in [#26](https://github.com/bstaeheli/matrix-threema-bridge/issues/26)). It closes four
gaps that plain ghosting cannot:

- **Own reactions.** A reaction the owner makes on their Threema phone is mirrored into Matrix as
  the owner's own `m.reaction`, not a ghost's — because it did not come from the ghost, it came
  from the owner's second device.
- **Own read receipts.** The owner reading an inbound message on their phone is mirrored as the
  owner's own Matrix read receipt on the mapped event.
- **Own messages.** A message typed/sent on the Threema phone (text or media, 1:1 or group) is
  mirrored into the matching Matrix portal as the owner's own `m.room.message`, not a ghost's or
  the bot's — the canonical double-puppeting behavior (WP8, tracked alongside
  [#26](https://github.com/bstaeheli/matrix-threema-bridge/issues/26)/
  [#7](https://github.com/bstaeheli/matrix-threema-bridge/issues/7)). Message **create** only;
  editing/deleting a phone-sent message is not yet mirrored (separate follow-up; edits/deletes of
  messages sent *through* the bridge already work today, independent of double puppeting).
- **Owner auto-join.** Portals and the personal space are joined directly as the owner in addition
  to being invited, since some Matrix clients hide space/group invites. For a portal, this join runs in the
  background. `DoublePuppetService` waits for the automatic join before it sends an own event to that room. If the join
  fails, the homeserver refuses the first own event (403). `DoublePuppetService` then joins the owner once more and
  repeats the request, but only if the owner never answered the invitation: the member event of an owner who left, was
  banned or was invited again replaced an earlier one (`getRoomEntry`). They stay out, and the event is not
  mirrored. If the join gets no answer, the event is repeated like after any other outage. If the owner is in the
  room by now, for example because they accepted the invitation at that moment, the request is repeated once without
  another join, which would replace their name in this room.

`DoublePuppetService` (`src/matrix/DoublePuppet.ts`) sends all of these requests. The `as_token` can act as
any user, so `user_id` is set in one place only (`#send`), from the owner of the login that reported the
action. The token is sent in the `Authorization` header and never appears in a URL or a log; error logs
contain only the HTTP status, Matrix `errcode` and error name.

Before the first action of an owner, the bridge asks the homeserver with `GET /account/whoami` whether it
may act as them. If the homeserver refuses (401 for an unknown token, 403 for a user outside of the
namespace), the owner gets one notice in the management room. The next action asks again, so no restart of
the bridge is needed once the registration is right. Every other failure counts as temporary and causes no
notice. `!threema status` asks each time. A misconfigured or absent double-puppet appservice never blocks
bridging, it just falls back to today's ghost/invite-only behavior.

Up to v0.7.2, the bridge instead logged in as each owner (`m.login.application_service`) and stored the
access token in `bridge_state`. With such a token, the message limit of the homeserver applies to the owner,
and bursts of own messages were lost
([#125](https://github.com/bstaeheli/matrix-threema-bridge/issues/125)). Requests with the `as_token` are not
limited if the registration contains `rate_limited: false`. At startup, the bridge logs out the stored tokens
and deletes them. An older version simply logs in again. If the homeserver is not reachable then, the tokens
stay valid until the next start of the bridge.

**Repeating own messages and reactions.** Own messages are repeated like those of contacts, see "Contacts' messages".
For own reactions, there is `OwnEventQueue`, which sends them one after the other per owner. After a
server or connection error, a 429 or a timeout (60 s), it repeats a request after 1 s, 2 s and
so on up to 60 s, or after the pause the homeserver asks for. While the homeserver is away (`HomeserverWatch.isUp`,
asked after every failed attempt), no reaction is dropped for its age, and the time limit begins again when it is back.
Otherwise, a reaction is dropped 10 min after it arrived (but never without an attempt), so that one that always fails
does not hold up the others for good. It is dropped at once if 100 of this owner are waiting. The owner gets one notice
for all dropped reactions as soon as they can be sent again. The queue exists in memory only, so reactions that are
waiting when the bridge stops are lost, also during an outage. Own read receipts are not repeated.

A reaction needs its message in Matrix. So it first waits in `ContactMessageDelivery.afterMessage`, without a time limit
and without holding up others, until that message arrived or is given up. After a start, this includes the messages of
the backlog. Only then it enters the queue, and its 10 min begin. If its message never came to Matrix, the reaction is
dropped, and the log says so.

Repeating normally leaves no duplicates: the transaction ID of a message comes from its Threema ID, the echo
stores the mapping, and the homeserver refuses a second equal reaction. But Synapse remembers the transaction IDs
of appservice requests in memory only. If the answer to a send is lost and Synapse restarts before the bridge
gets the event, the message appears twice in Matrix. The second event must not go to the contact as a message of
the owner. So the marker of each sent message contains a random `send_id`: if a marked event arrives for a Threema
message that already has another event, `acceptMirrored` reads that event and compares. A different `send_id` means
that the bridge sent the message twice, the same one that the owner copied it, which is sent to the contact. If
the event cannot be read, it counts as a copy, so that nothing the owner writes is lost. The exceptions are a
copy of the duplicate itself in the same chat and an edit of the duplicate: neither is sent, and there is no notice.

If the answer to a reaction is lost, the bridge learns its event ID only from the echo. If the owner withdraws the
reaction in the Threema app before the echo arrives, it stays in Matrix.

**Own-message echo detection** is the crux of mirroring phone-sent messages: a message the bridge
itself just sent Matrix→Threema reflects back through the same observer path used for phone-typed
messages and must not loop back to Matrix. Two layers guard against it, and a third one after a kill (see "Own messages
after a stop"): (1) `ThreemaDesktopAdapter`
tracks the `threemaMessageId` of every message it just sent in a short-lived pending-echo set
(same seam as the own-reaction tracker above) and swallows the matching reflection; (2)
`ThreemaIncomingTextRouter.routeOwnMessage` additionally checks whether the Threema message id is
already mapped to *any* bridged event before mirroring — a restart-safe, cross-process backstop
independent of the adapter's in-memory state. In the other direction, the homeserver delivers what
the bridge sent as the owner to the bridge again (the AS-namespace `suppressEcho` filter does not
cover the owner), and it can do that before it answers the send. Messages, reactions and redactions
sent as the owner therefore carry the content key
`io.github.bstaeheli.matrix_threema_bridge.mirrored` (like `fi.mau.double_puppet_source` of
mautrix). `AppServiceTextMessageRouter.acceptMirrored` recognizes them by it, stores a mapping that
is still missing (also after a restart in between), and never sends them to Threema. A Matrix client
can copy the key into something new, for example when forwarding. The marker therefore names the
bot, the room and the Threema message, and it only counts in this room and for the first Matrix
event of this Threema message.

Why the bridge otherwise still works without double puppeting (single-puppet mode, the default):

- The Application Service receives events from rooms it participates in.
- The Matrix user sends messages as themselves in the bridged room.
- Threema-side ownership is handled by the per-user Threema session.
- Own reactions/reads/messages from the phone are simply not mirrored, and portals/spaces are
  invite-only — both no worse than before double puppeting existed.

#### Notes for future Matrix E2EE support (#8, non-blocking)

An `EncryptedEventBroker` (or equivalent) for
[#8](https://github.com/bstaeheli/matrix-threema-bridge/issues/8) needs a device per owner, which
`DoublePuppetService` does not have: it acts with the `as_token` and creates no sessions. The
service is deliberately kept free of any room-content knowledge (it only issues plain Client-Server
API calls), and the `bridge_state` key namespace it uses leaves room for future keys (e.g. an
`e2ee_device_id` or pickle key) without a schema change. E2EE remains parked and unimplemented; this
is a forward-compatibility note, not a design commitment.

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

Room mappings always include the Matrix owner user ID. Group rooms contain the owner, the bridge bot,
and the ghosts of all current group members. Each incoming group message carries the group's name,
picture and members, and `ThreemaIncomingTextRouter` applies the changes: it invites new members and
removes those who left. The last known members are only kept in memory, so a member who leaves is not
removed if the bridge restarts before the next message in the group.

A new picture of a contact that gets no answer from the homeserver is tried again with the next message of this contact.
The same applies to a new name of a chat, and to the picture and members of a group. If the homeserver refuses a change, it is not tried again before the next change or restart. The log says what failed. A
message waits up to 5 s for the changed picture of its sender.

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

In the user's management room the `!threema` prefix is optional; the bare command word is accepted. If none is
stored (first contact, or after an unpair), a room with only the user and the bot counts as one. In all other
rooms, above all in portals, only messages with the prefix are commands. Captions and file names never are.

Pairing flow (process-per-login; resolves COR-08):

```text
1. Matrix user sends !threema pair in their management room.
2. ChildWorkerClient.startPairing forks a transient PAIRING child (BRIDGE_WORKER_MODE=pair).
3. The pairing child runs Threema Desktop's secondary-device join flow.
4. The child streams pairingState events (QR/emoji); the parent renders them to the management room.
5. User scans the QR and confirms the emoji with their Threema mobile app.
6. The pairing child writes the profile/key storage, replies success, and EXITS (connection closed).
7. startPairing resolves only after that exit; completePairing then forks a fresh SESSION child that
   loads the new identity once and connects — no second connection in one process, so no 4112.
8. Bridge confirms success in Matrix.
```

Because the pairing child and the session child are separate processes, the device-join connection is
torn down (the pairing process exits) before the session connects. See
[Process Model](#process-model-one-backend-process-per-login-arc-08).

## Message Flow: Threema to Matrix

```text
1. Threema user sends a text or media message (1:1 or group).
2. The headless Threema Desktop backend receives and decrypts it and fires a new-message notification.
3. The runtime loader normalizes it into an IncomingThreemaMessageEvent. For media, it downloads the
   blob from the Threema blob mirror and decrypts it (NaCl secretbox) inside the headless host. If that
   takes long, the message follows later (see `ContactMessageDelivery` above).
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
2. The Matrix layer ignores events from the bridge bot and ghost users. In a portal, it also ignores everybody but
   its owner, commands included. The first message or reaction of such a person gets a notice, one per room (#170):
   `other_people_notice:<room ID>` in `bridge_state` remembers it across restarts. After `reset-portal`, or if
   encryption ended the portal, the bridge ignores other people in the old room too, without a notice:
   `former_portal:<room ID>` has the former owner.
3. AppServiceTextMessageRouter resolves the portal (incl. owner) and checks event ownership.
4. The owner's ThreemaBridgeClient sends the message to the portal's Threema conversation tag
   (1:1 or group). Media is downloaded from the Matrix content repo and sent as a Threema file/image.
   Images also carry their dimensions and a homeserver-generated thumbnail (best effort); their type
   is detected from the bytes, and HTML/JSON/empty content sent as m.image is rejected.
5. The event mapping is stored.
6. Delivery failures are reported as a notice in the room/management room. Expected refusals, for example while the
   session is not running, are one warning in the log, all others an error with its stack.
```

**Encryption.** The bridge cannot read an encrypted room. If encryption is turned on in a portal
(`m.room.encryption`), it sends a notice to the room and to the management room and deletes the portal, so the next
message from Threema opens a new room (#151). Messages from before that are sent first. An encrypted message of the
owner in a portal has the same effect. It covers portals that were encrypted before the bridge handled this, and
notices that could not be sent. If neither notice can be sent, the portal stays until the next such message.

A homeserver can encrypt all new rooms by itself (Synapse: `encryption_enabled_by_default_for_room_type`), and the
bridge cannot prevent that for its rooms. A new portal would be encrypted again, so the bridge first checks this with an
empty room that it leaves at once. If that is encrypted, it keeps the portal and tells the owner once in the
management room, and the log names the option. It remembers this until it is restarted. For the same reason, it does
not replace an encrypted management room then: the bot can still write there, but not read commands.

**Start.** The library confirms a transaction before its events are handled, and the homeserver never sends a
confirmed one again. So `TransactionGate` accepts transactions only once every stored session runs or could not
be started, but at the latest 60 s after the first one was started (#188). Until then a request waits for up to
30 s and is then refused with 503; the homeserver keeps the events, also if the bridge stops meanwhile. The port is
bound before the sessions load: it keeps a second bridge away from the same Threema profiles, and `/health` answers.
Messages from Threema do not wait for the gate.

The gate opens for all users at the same time, and management commands wait too. If a session is still loading after
these 60 s, the log names it, and what its user sends is refused with a notice, also what waited since a downtime. A
login that hangs is given up after `threema.worker_startup_timeout_seconds` (default 300) and then tried again. So that
all others can run within the 60 s, a slow session gets only its share of the first 30 s before the next one starts:
several can load at the same time then. After a refused request or a downtime, Synapse tries again after 2 s, then 4,
8, ... up to 512 s, so messages can arrive that much later than the gate opens.

**Order.** `RoomEventQueue` handles the events of a room one after the other (#147). Otherwise messages could
overtake each other, and an edit, reaction or deletion could come before the bridge knows the Threema ID of its
message. Rooms do not wait for each other.

- Commands with the prefix do not wait. No command makes the next event wait, so `stop-pairing` works during a
  pairing.
- An edit or deletion lets the next event start as soon as the worker has it, because Threema applies it only once
  it is connected.
- A file that is not loaded from the homeserver after 2 min is not sent, as it would be out of order later. The user
  gets a notice in the room, and the next messages go on. Each file has its own limit, so several files that hang add
  up. A reply to such a file is sent without the quote, and a reaction to it is dropped.
- Sending to a worker has no time limit. If a worker hangs, each room with a message for it waits until the worker
  ends. The rooms of other users go on.
- If a user edits or deletes their own message and the bridge does not know it in Threema, because it was never sent or
  is older than the bridge, they get a notice. There is none if it was already deleted when the homeserver delivered
  it, for example after a downtime.
- The library's check of who sent the original of an edit is off, because later events overtook the edit meanwhile.
  `AppServiceTextMessageRouter` checks the owner of the portal instead, and Threema refuses edits of contacts' messages.
- At a shutdown, the bridge takes no more transactions and waits up to 5 s until the workers have the events that are
  left. Within this time, it also waits for the notices about events that failed, and for edits and deletions that
  Threema has not answered yet: they let the next event go on, but can still fail. An event that takes longer is lost,
  also after a crash. For what a worker has, but Threema does not, see "Unsent messages" above.

## Validation and Testing Strategy

The bridge is covered by an automated test suite (`pnpm test:bridge`) across these layers:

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
threema:    { environment: live|sandbox, tls_pinning, worker_startup_timeout_seconds }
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

Upstream is consumed as the pinned `vendor/threema-desktop` git submodule (no fork, no local
upstream modifications; all patches are applied at bundle time in `apps/bridge/src/threema/*`).
Expected update flow (pin a release tag, not a moving branch):

```bash
git -C vendor/threema-desktop fetch origin --tags
git -C vendor/threema-desktop checkout v2.0-betaNN
git add vendor/threema-desktop
# Vendor install uses upstream's own pnpm (packageManager); the repo root stays on pnpm 10.
(cd vendor/threema-desktop && npx --yes pnpm@<upstream packageManager version> install --frozen-lockfile --ignore-scripts)
(cd vendor/threema-desktop && npx --yes pnpm@<upstream packageManager version> rebuild -r argon2 better-sqlcipher)
pnpm run build:bridge
pnpm run test:bridge
```

Then audit new `import.meta.env` keys (the runtime bundler fails with "Unresolved import.meta.env
keys"), the bundle-time patch markers (`createVendorBlobFetchHardeningPlugin`, `patchConnectionEnd`), TLS pins, new
upstream profile DB migrations (they run automatically on the first worker start; raise
`threema.worker_startup_timeout_seconds` if they are slow) and Docker/CI pnpm versions.

## Risks and Accepted Limitations

Critical risks and the standing mitigations:

| Risk | Impact | Mitigation |
|---|---:|---|
| Upstream Threema internal APIs change | High | Keep all internal usage behind `ThreemaDesktopAdapter`; pin the `vendor/threema-desktop` submodule and merge deliberately |
| Multi-user state leaks between users | High | `owner_matrix_user_id` + `login_id` in every user-specific record; ownership checks before any Threema send |
| Upstream merge conflicts grow over time | Medium | Keep bridge code in `apps/bridge`; touch upstream only via small exports/build hooks |
| AGPL obligations | High | Keep the whole project AGPL-compatible; preserve upstream notices |
| Double puppeting token handling | High | Opt-in (`double_puppet.enabled`, off by default); the `as_token` is used in `DoublePuppetService` only, and `user_id` is set in one place; redacted in logging config; errors logged as status/errcode only, never headers/body |
| Future Matrix E2EE token handling (#8) | High | Parked/unimplemented; when built, reuse the same isolation approach as double puppeting above |

Accepted limitations (deliberate design decisions, not bugs; actionable follow-ups live in the
[GitHub issues](https://github.com/bstaeheli/matrix-threema-bridge/issues)):

- **All Threema logins share one key-storage password** — the operator's
  `THREEMA_KEY_STORAGE_PASSWORD` (`main.ts` `keyStoragePasswordForLogin`). Each user's profile/key
  storage lives in its own directory (`profiles_dir/<loginId>`) and is separately encrypted, but
  with the same secret. Acceptable for the first multi-user cut (it is an operator secret, not an
  end-user one); per-user passwords are tracked as future hardening.
- **Ghost IDs are not namespaced per owner**, so two Matrix owners sharing a Threema contact share
  one ghost (portals still isolate conversations). Per-owner ghost namespacing is tracked as future
  hardening.
