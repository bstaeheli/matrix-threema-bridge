# Features

What the bridge can do today, verified end-to-end. The live roadmap lives in the
[milestones](https://codeberg.org/bstaeheli/matrix-threema-bridge/milestones) and
[issues](https://codeberg.org/bstaeheli/matrix-threema-bridge/issues) on Codeberg.

## Bridged content

| Capability                                  | Matrix → Threema | Threema → Matrix |
| ------------------------------------------- | :--------------: | :--------------: |
| Text messages                               |        ✅        |        ✅        |
| Images, video, audio, files (with captions) |        ✅        |        ✅        |
| Reactions                                   |        ✅        |       ✅²        |
| Read receipts                               |        ✅        |       ✅²        |
| 1:1 chats                                   |        ✅        |        ✅        |
| Group chats                                 |        ✅        |        ✅        |
| Backfill of messages missed while offline¹  |        —         |        ✅        |

¹ Matrix → Threema needs no bridge-side backfill: the homeserver queues AppService
transactions while the bridge is offline and redelivers them once it is back, so Matrix
messages sent during downtime reach Threema through the normal send path.

² Sent by your contacts. Your **own** reactions and reads done in the Threema app are not
yet mirrored into Matrix: representing them would require acting as your Matrix user, i.e.
[Matrix-side double puppeting](https://codeberg.org/bstaeheli/matrix-threema-bridge/issues/7),
which is not implemented yet.

## Platform

- **Multi-user** — each Matrix user links their own Threema identity as a secondary
  device; sessions are isolated per user (process-per-login model).
- **Management commands** — `pair`, `status`, `stop-pairing`, `unpair`, `repair-rooms`,
  `help` (see the [User Guide](USER_GUIDE.md)).
- **Persistent storage** — PostgreSQL (production) or SQLite (development).
- **Resilient sessions** — auto-restart on connection errors; clean shutdown.
- **Production Docker image** and CI pipeline.

## Not yet implemented

Avatar sync · full group membership sync · quoted replies · message edits/deletes ·
typing notifications · Matrix end-to-bridge encryption · Matrix-side double puppeting.

## Known limitations

- **No Perfect Forward Secrecy in bridged chats.** The bridge is built on the official
  [`threema-desktop`](https://github.com/threema-ch/threema-desktop) backend and links as a
  secondary device. As with Threema Desktop itself, your Threema contacts will see the
  notice *"Perfect Forward Secrecy is disabled for this chat."* This is an inherent property
  of the multi-device / desktop model, not a defect in this bridge. If PFS matters for a
  conversation, use the Threema mobile app directly.
- **Bridge rooms must stay unencrypted.** Matrix end-to-bridge encryption is not implemented
  yet, so the bot cannot read encrypted rooms. Because clients often encrypt new DMs by
  default, the bridge provisions its own **unencrypted** management room and invites you to
  it; if the bot is ever dropped into an encrypted room it leaves rather than sitting there
  silently. Keep the management room and all portal rooms unencrypted.
