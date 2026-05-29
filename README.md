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

## Documentation

- [Architecture](./ARCHITECTURE.md)
- [Project Plan](./PROJECTPLAN.md)
- [License](./LICENSE.md)

