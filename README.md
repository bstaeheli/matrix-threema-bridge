# Matrix Threema Bridge

[![Chat on Matrix](https://raster.shields.io/matrix/matrix-threema-bridge%3Amatrix.org?label=Chat%20on%20Matrix&logo=matrix)](https://matrix.to/#/#matrix-threema-bridge:matrix.org)

A headless, multi-user Matrix Application Service bridge for Threema, built on top of the
official [`threema-desktop`](https://github.com/threema-ch/threema-desktop) codebase. It
reuses Threema Desktop's pairing, protocol, cryptography, and storage, and layers a Matrix
AppService on top — no reverse-engineering, no custom Threema protocol implementation.

Each Matrix user links their own Threema identity as a secondary device, and chats bridge
both directions: text, media, reactions, and read receipts, for 1:1s and groups. What you send, react
to or read on your own phone appears in Matrix only with
[double puppeting](./docs/DEPLOYMENT.md#optional-double-puppeting) enabled.

## Documentation

- **[Features](./docs/FEATURES.md)** — what's bridged today + the roadmap.
- **[User Guide](./docs/USER_GUIDE.md)** — for users: pair your Threema account, commands.
- **[Deployment](./docs/DEPLOYMENT.md)** — for operators: standalone Docker Compose (any
  homeserver), or [MDAD/Ansible](./docs/DEPLOYMENT-MDAD.md).
- **[Architecture](./docs/ARCHITECTURE.md)** · **[Development](./docs/DEVELOPMENT.md)** ·
  **[Releasing](./docs/RELEASING.md)** · **[Project guidelines](./AGENTS.md)** — for
  developers.
- **[Security policy](./SECURITY.md)** — how to report a vulnerability.
- **[License](./LICENSE.md)** (AGPL-3.0).

The roadmap lives in the
[milestones](https://github.com/bstaeheli/matrix-threema-bridge/milestones) and
[issues](https://github.com/bstaeheli/matrix-threema-bridge/issues) on GitHub.

## Community

Questions, feedback, or just curious? Join the discussion room on Matrix:
[#matrix-threema-bridge:matrix.org](https://matrix.to/#/#matrix-threema-bridge:matrix.org).
Issues and pull requests are very welcome!

This project was inspired by [Threematrix](https://github.com/bitbetterde/Threematrix), an
earlier Threema–Matrix bridge built on the Threema Gateway API, and by the
[mautrix bridges](https://github.com/mautrix).

## Disclaimer

This is an independent **hobby project** provided **without warranty of any kind**; use it
at your own risk. It is **not affiliated with, supported, or endorsed by Threema GmbH**.

Bridged chats have **no Perfect Forward Secrecy** (inherent to the linked-device model, as
with Threema Desktop) — see [Known limitations](./docs/FEATURES.md#known-limitations).
