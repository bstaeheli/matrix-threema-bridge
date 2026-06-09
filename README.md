# Matrix Threema Bridge

[![Matrix](https://img.shields.io/matrix/matrix-threema-bridge%3Amatrix.org?label=Chat%20on%20Matrix&style=social)](https://matrix.to/#/#matrix-threema-bridge:matrix.org)

A headless, multi-user Matrix Application Service bridge for Threema, built on top of the official
[`threema-desktop`](https://github.com/threema-ch/threema-desktop) codebase.

The bridge reuses the existing Threema Desktop backend — pairing, protocol, cryptography, local
storage, and synchronization logic — and layers a Matrix Application Service on top. No
reverse-engineering, no custom Threema protocol implementation.

Built with Node.js 22 + TypeScript,
[`matrix-appservice-bridge`](https://github.com/matrix-org/matrix-appservice-bridge), and the
official Threema Desktop backend (git submodule under `vendor/threema-desktop`).

## Features

Implemented and verified end-to-end:

- **Multi-user** — each Matrix user links their own Threema identity as a secondary device;
  sessions are isolated per user (process-per-login model).
- **Management commands** — `pair`, `status`, `stop-pairing`, `unpair`, `repair-rooms`, `help`.
- **1:1 and group chats**, both directions — text and media (image, video, audio, file) with captions.
- **Reactions and read receipts**, both directions.
- **Backfill** of messages missed while the bridge was offline.
- **Persistent storage** — PostgreSQL (production) or SQLite (development).
- **Resilient sessions** — auto-restart on connection errors; clean shutdown.
- Production Docker image and CI pipeline.

Not yet implemented: avatar sync, full group membership sync, quoted replies, message edits/deletes,
typing notifications, Matrix end-to-bridge encryption, Matrix-side double puppeting.
The roadmap lives in the
[milestones](https://codeberg.org/bstaeheli/matrix-threema-bridge/milestones) and
[issues](https://codeberg.org/bstaeheli/matrix-threema-bridge/issues) on Codeberg.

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

## Community

Questions, feedback, or just curious? Join the discussion room on Matrix:
[#matrix-threema-bridge:matrix.org](https://matrix.to/#/#matrix-threema-bridge:matrix.org)

Issues and pull requests are very welcome!

This project was inspired by [Threematrix](https://github.com/bitbetterde/Threematrix), an earlier
Threema–Matrix bridge built on the Threema Gateway API, and by the
[mautrix bridges](https://github.com/mautrix).

## Documentation

- [Architecture](./ARCHITECTURE.md)
- [Roadmap (milestones & issues)](https://codeberg.org/bstaeheli/matrix-threema-bridge/milestones)
- [Deployment](./docs/DEPLOYMENT.md)
- [Releasing](./docs/RELEASING.md)
- [License](./LICENSE.md)
