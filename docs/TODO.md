# Backlog

Tracked follow-up work for the bridge. Newest/most important first. Remove an item
when it ships (the commit that closes it should reference this file).

---

## 1. Feature: open a new Threema conversation from Matrix by Threema ID

**Goal.** Let a Matrix user proactively start a 1:1 Threema conversation by entering a
Threema ID, instead of waiting for the contact to message them first. Today portals are
only created reactively, from *incoming* messages (`ThreemaIncomingTextRouter`), and the
user's own *outgoing* messages are intentionally skipped — so there is currently no way
to initiate a conversation from the Matrix side.

**Proposed UX.** A management command:

```
!threema open <THREEMA-ID>      # aliases: dm, pm
```

On success the bridge creates (or reuses) the portal room for `contact-<THREEMA-ID>`,
invites the owner, and posts a short notice. Then normal bidirectional bridging applies.

**Design.**

1. **Command parsing** — `ManagementCommandHandler` (`apps/bridge/src/management/ManagementCommandHandler.ts`).
   `#parseCommand` currently discards arguments (returns only the verb). Extend it to
   return the verb *and* the remaining argument string, add `open`/`dm`/`pm` to
   `#knownCommands`, and add a handler `#openConversation(event, threemaId)`.
   Validate the ID: 8 chars, `^[0-9A-Z*][0-9A-Z]{7}$` (gateway IDs start with `*`).
   Add a `ManagementCommandHandlerOptions` callback
   `openConversationForUser(matrixUserId, threemaId)`.

2. **Threema side — resolve/add the contact.** The client surface
   (`ThreemaBridgeClient` / `LoadedThreemaIdentity` in `apps/bridge/src/threema/ThreemaBridgeClient.ts`)
   has no "ensure contact" method yet. Add one, e.g.
   `openConversation(threemaId): Promise<{ conversationTag, displayName }>`, plumbed through:
   - virtual runtime source in `HeadlessBackendRuntimeLoader.ts` (`createVirtualRuntimeSource`),
     using `capturedHandle.model.contacts` — upstream already supports add-by-identity:
     `contact.ts:535–545` does a directory lookup (`this._services.directory.identity(id)`,
     `contact.ts:563`) and `this.add.fromLocal(contactInit)` when the contact is missing.
     Return `contact-<ID>` as the conversation tag plus the resolved display name.
   - expose it on the returned runtime object → `HeadlessBackendRuntimeLoader` →
     `ThreemaDesktopAdapter` → `ThreemaBridgeClient`/`LoadedThreemaIdentity`.

3. **Matrix side — create the portal proactively.** Reuse the existing portal path.
   `ThreemaIncomingTextRouter.#ensureGhostAndPortal` (→ `matrixRooms.ensureDirectRoom`
   + `portals.createPortal`) does exactly this for incoming messages; factor out an
   "ensure portal for a contact conversation" helper so both the incoming router and the
   new command share it. Key the portal on `contact-<ID>` so a later incoming message
   maps to the same room (idempotent).

4. **Wiring** — in `main.ts`, implement `openConversationForUser`: get the user's
   client/session, call `client.openConversation(threemaId)`, then ensure the portal +
   post a notice. Reuse `loginId`/`ownerMatrixUserId` resolution from the session manager.

**Edge cases.** Invalid ID format → friendly error. Identity not found in the directory
(`directory.identity` throws) → "no such Threema ID". Contact already exists → reuse the
existing portal (idempotent). Revoked/blocked identity → surface the upstream error.

**Acceptance.** `!threema open <ID>` for a never-contacted ID creates a Matrix portal,
a message typed there is delivered on Threema, and a reply from that contact lands in
the same room.

---

## 2. Bug: `UserBridgeSession.stop()` is a no-op → reconnect stacks Threema connections

**Symptom.** `UserBridgeSession.stop()`
(`apps/bridge/src/session/BridgeSessionManager.ts:248`) only sets
`#status = "stopped"`; it does **not** tear down the headless backend or its Threema
connection. The connection-error path in `main.ts:234` (`onConnectionError` → after 5s
`reconnectSession` → `stopSession`→`stop()` → `startSession`→`start()` →
`loadExistingIdentity`) therefore spins up a *new* `Backend.createFromKeyStorage` (new
runtime module, new mediator connection) without disposing the previous one. Each
reconnect adds another live connection with the same device ID → the Threema mediator
reports `code=4112 Duplicate connection`, which the bridge treats as another connection
error → flap loop. There is currently no disconnect API to call.

(Observed once right after a `systemctl restart` on 2026-06-02; that instance was the
benign restart overlap — the old container still held the device slot — and self-healed
because the errored connection turned off auto-connect. The latent stacking bug remains
and will bite on any genuine mid-run reconnect.)

**Fix.** Give the headless runtime a real teardown and call it on stop:
- Add a `dispose()`/`close()` to the object returned by
  `loadExistingIdentityWithHeadlessBackend` (`HeadlessBackendRuntimeLoader.ts`
  `createVirtualRuntimeSource`) that closes the Threema connection (disconnect via the
  backend connection manager / disable auto-connect) and frees handles.
- Plumb it through `LoadedThreemaIdentity` → `ThreemaDesktopAdapter` →
  `UserBridgeSession`, and have `UserBridgeSession.stop()` await it.
- Make reconnect overlap-safe: only start the new session after the old one is fully
  disposed; guard against concurrent reconnects.

**Note.** Must be validated against a live Threema session — a real connection can't be
reproduced locally.

---

## Candidates (not committed)

- **Mirror own outgoing messages to Matrix (double-puppeting).** Today outgoing/reflected
  messages are intentionally skipped (`HeadlessBackendRuntimeLoader.ts` — `fetchMessageMedia`
  returns `null` for `direction === 1`) to avoid echo loops. If we want the user's own
  Threema-app messages to also appear in the Matrix portal (like mautrix double-puppeting),
  this needs an echo-safe design (track message IDs the bridge itself sent, only mirror
  phone-originated ones).
