# Features

What the bridge can do today, verified end-to-end. The live roadmap lives in the
[milestones](https://github.com/bstaeheli/matrix-threema-bridge/milestones) and
[issues](https://github.com/bstaeheli/matrix-threema-bridge/issues) on GitHub.

## Bridged content

| Capability                                  | Matrix → Threema | Threema → Matrix |
| ------------------------------------------- | :--------------: | :--------------: |
| Text messages                               |        ✅        |        ✅        |
| Images, video, audio, files (with captions) |        ✅        |        ✅        |
| Replies (quotes)                            |        ✅        |        ✅        |
| Edits and deletions of messages             |        ✅        |       ✅⁴        |
| Reactions                                   |        ✅        |       ✅³        |
| Read receipts                               |        ✅        |       ✅³        |
| 1:1 chats                                   |        ✅        |        ✅        |
| Group chats                                 |        ✅        |        ✅        |
| Contact names and pictures                  |        —         |       ✅⁵        |
| Group names, pictures and members           |        —         |       ✅⁵        |
| Backfill of messages missed while offline¹  |        —         |        ✅        |
| Own reactions/reads made on the Threema app |        —         |       ✅²        |
| Own messages sent on the Threema app⁴       |        —         |       ✅²        |

¹ Matrix → Threema needs no bridge-side backfill: the homeserver queues AppService
transactions while the bridge is offline and redelivers them once it is back, so Matrix
messages sent during downtime reach Threema through the normal send path. While the bridge
starts, it accepts them once all stored Threema sessions are loaded, but after 60 seconds at the latest.

² Requires opt-in [double puppeting](https://github.com/bstaeheli/matrix-threema-bridge/issues/26)
(`double_puppet.enabled` in config, off by default) and a dedicated homeserver appservice
(`matrix-appservice-double-puppet`) — see [ARCHITECTURE.md](ARCHITECTURE.md#matrix-side-double-puppeting).
With it enabled, a reaction, read, or message done on your Threema phone is mirrored into Matrix
under your own account, and you are auto-joined into portals/spaces instead of only invited.

³ Sent by your contacts. Your own reactions and reads made in the Threema app are only mirrored
into Matrix with double puppeting enabled — see note ². Read receipts of your contacts are bridged in
1:1 chats only.

⁴ Text and media (images/video/audio/files), 1:1 and groups — mirrored as **create** only.
Editing or deleting a message you sent from the Threema app is not yet mirrored (separate
follow-up); edits/deletes of messages sent *through* the bridge already work in both directions.

⁵ Updated with the next message from the contact, or from another member of the group. Two changes are missed:
a contact who removes their picture keeps the old one in Matrix, and a member who leaves the group stays
in the room if the bridge restarts before the next message in that group.

## Platform

- **Multi-user** — each Matrix user links their own Threema identity as a secondary
  device; sessions are isolated per user (process-per-login model).
- **Management commands** — `pair`, `status`, `stop-pairing`, `unpair`, `repair-rooms`,
  `reset-portal`, `help` (see the [User Guide](USER_GUIDE.md)).
- **Persistent storage** — PostgreSQL (production) or SQLite (development).
- **Resilient sessions** — auto-restart on connection errors; clean shutdown.
- **Production Docker image** and CI pipeline.

## Not yet implemented

- Typing notifications ([#6](https://github.com/bstaeheli/matrix-threema-bridge/issues/6))
- Matrix end-to-bridge encryption ([#8](https://github.com/bstaeheli/matrix-threema-bridge/issues/8))
- Starting a new 1:1 chat from Matrix ([#9](https://github.com/bstaeheli/matrix-threema-bridge/issues/9))
- Edits and deletions that you make in the Threema app, see note ⁴
  ([#87](https://github.com/bstaeheli/matrix-threema-bridge/issues/87))
- From Matrix to Threema: locations ([#74](https://github.com/bstaeheli/matrix-threema-bridge/issues/74)),
  `/me` messages ([#75](https://github.com/bstaeheli/matrix-threema-bridge/issues/75)), notices
  ([#76](https://github.com/bstaeheli/matrix-threema-bridge/issues/76)) and stickers
  ([#77](https://github.com/bstaeheli/matrix-threema-bridge/issues/77))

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
  silently. If encryption is turned on in a portal room, the bridge ends that portal and tells you.
  Keep the management room and all portal rooms unencrypted.
- **Files of deleted messages stay on your homeserver.** If a contact deletes a message with a file, the
  bridge removes the message and its link to the file from the chat, but not the file itself: Synapse only
  lets server admins delete media.
