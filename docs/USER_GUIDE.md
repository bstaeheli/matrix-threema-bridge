# User Guide

For people whose Matrix homeserver already runs the Threema bridge and who want to link
their Threema account. If you operate the server yourself, set it up first with the
[Deployment guide](DEPLOYMENT.md).

## Pair your Threema account

1. Start a direct chat with the bridge bot, `@threemabot:<your-domain>`, in your Matrix
   client. (The localpart is `threemabot` by default; your admin may have changed it.)
   - Many clients (Element, FluffyChat) **encrypt new DMs by default**. The bridge has no
     end-to-end encryption yet, so if it lands in an encrypted room it will leave it and
     invite you to a fresh **unencrypted** management room instead — just accept that invite
     and continue there. (Don't enable encryption in the management room or portal rooms.)
2. Send `!threema pair`. The bot replies with a QR code.
3. In the Threema app on your phone, go to **Settings → Threema 2.0 for Desktop (Beta) → Add
   device** and scan the QR code. (On Android, open **Settings** from the main menu, ⋮.)
4. Wait for confirmation. The pairing itself creates no rooms for your chats: each one appears with the
   first new message, see [What to expect after pairing](#what-to-expect-after-pairing).

Pairing links the bridge as a **secondary device** on your Threema account, exactly like
Threema Desktop. Your phone remains the primary device.

The app's list of linked devices shows the bridge as "Matrix-Bridge" with the bridge version and the
name of your homeserver. If you remove it there, the bridge stops the session and tells you in the
management room. `!threema status` shows it too. Send `!threema pair` to link it again; your rooms and
messages stay.

`!threema unpair` removes the link only on the bridge. If the app still lists the bridge afterwards, remove it there
too, because a phone can link only two computers.

## What to expect after pairing

- The bridge creates the portal room of a 1:1 or group chat when a contact sends the first new message
  there. No command opens rooms for your other chats.
- Messages from before the pairing do not appear in Matrix, because the phone does not pass them on to
  linked devices.
- Messages bridge **both directions**: text and media (images, video, audio, files) with
  captions, plus reactions and read receipts.
- Messages your contacts sent while the bridge was offline are backfilled on restart.
- If the bridge ends before Threema has confirmed your message, for example in a power failure, it sends the message
  again after the next start. If you edited or deleted it in Matrix meanwhile, that counts. Messages that are more than
  24 hours old are not sent again: a notice in the chat links to them. Check in the Threema app whether they arrived,
  and send them again if not.
- If your homeserver is away for a while, messages from your contacts appear once it is back, and so do their
  reactions, edits and deletions. If it refuses
  a single message several times (for example a file that is too large), the bridge gives up and tells you
  in the management room who sent it and when. You can read it in the Threema app.
- Messages that you write in Threema yourself, on your phone or another device, while the bridge is stopped appear
  in Matrix after the next start, if [double puppeting](#what-you-do-on-your-own-phone) was already on. Your reactions
  from that time do not.

### What you do on your own phone

Messages, reactions and read receipts that you make in the Threema app on your own phone appear in
Matrix only if **double puppeting** is enabled. Without it, they are missing in the portal rooms, and
you have to accept the invitation to each new portal room yourself. Everything your contacts send, and
everything you send from Matrix, works either way.

With double puppeting, a message from your own phone also opens the portal room of a 1:1 chat, but not of a
group ([#121](https://github.com/bstaeheli/matrix-threema-bridge/issues/121)).

If the homeserver is unavailable, your messages appear once it is back, like those of your contacts, and so do your
reactions. If the bridge stops before the homeserver is back, the reactions that were still waiting are missing in
Matrix. If the bridge has to give up reactions, for example because more than 100 are waiting, the management room
shows how many. Your contacts have received them in any case.

`!threema status` shows whether it is on and works for you. If the homeserver does not
let the bridge act as you, you also get a notice in the management room. Only the
administrator of the bridge can enable it, for all users at once: see
[Double puppeting](DEPLOYMENT.md#optional-double-puppeting) for Docker Compose. With the Ansible
playbook, it is the [Appservice Double Puppet service](DEPLOYMENT-MDAD.md#double-puppeting).

See [FEATURES.md](FEATURES.md) for the full capability matrix and current limitations.

## Commands

Send these in the management room (your DM with `@threemabot`). The default prefix is
`!threema`. In the management room you can leave it out, for example `status`. In all other rooms, a
message is a command only with the prefix. In a portal room, a message without it goes to your contact, and
commands of other people are ignored.

| Command                | What it does                                                    |
| ---------------------- | --------------------------------------------------------------- |
| `!threema help`        | Show available commands.                                        |
| `!threema pair`        | Start linking your Threema account (shows the QR code).         |
| `!threema status`      | Show whether Threema is connected, what to do if not, and the bridge version. |
| `!threema stop-pairing`| Stop your running pairing. An existing link stays intact.       |
| `!threema unpair`      | Unlink your Threema account and stop bridging.                  |
| `!threema repair-rooms`| Bring the bridge bot back into your existing portal rooms. It does not create rooms. |
| `!threema reset-portal`| Send it in a portal room: ends the bridging of this room. The next message from Threema opens a new one; until then you cannot write to that chat from Matrix. |

## If something does not work

- **"Your Threema session is still starting"** or **"interrupted, the bridge is reconnecting"**: the bridge connects
  to Threema by itself at the moment. Nothing was sent. Send it again once `!threema status` says "Connected".
- **"Your Threema session is not active"**: the bridge is not connected to Threema for you, and nothing was sent.
  Send `!threema status`. It says what you have to do.
- **"The connection keeps failing"** in `!threema status`: the bridge reaches Threema, but each connection ends again
  soon. Until this ends, messages can be missing in both directions. If it takes longer than 5 minutes, the bridge
  tells you in the management room. If it does not end then, ask your administrator to restart the bridge.
- **`!threema status` says "Connected", but nothing arrives**: the bridge may not have noticed yet that the connection
  was cut, or the upload of a file hangs. Try `!threema status` again after a few minutes.
- **A message or file does not arrive, but later ones do**: if something cannot be sent, the bridge sends your other
  messages first and tries again after growing pauses, for about 20 minutes. So it can arrive after messages that you
  wrote later. If you delete it in Matrix meanwhile, it is not sent.
- **"The bridge could not send this message to Threema, and does not try it again"**: nothing was sent. If you still want
  to send it, please do it again.
- **"Threema never confirmed this message"**: it may have arrived all the same. Look in the Threema app before you send
  it again. You cannot edit it or react to it any more, but you can delete it.
- **"Threema session stopped" or "Threema session ended"**: the bridge does not try again by itself. The message
  says whether you have to link your account again with `!threema pair`, or whether your administrator has to act.
  Your rooms and messages stay.
- **"The file could not be loaded from your homeserver"**: the file was not sent to Threema. Send it again. If it
  keeps failing, ask your administrator: the homeserver does not give the file to the bridge.
- **"too long for Threema" or "too large for Threema"**: nothing was sent. Threema takes files up to 100 MiB, and
  texts or captions up to about 7000 characters. Umlauts and emojis count as several characters.
  In a caption, quotes and line breaks count twice, and the file name counts too.
- **"Threema was just interrupted"**: your message may have arrived all the same. Look in the Threema app before
  you send it again.
- **"Something went wrong in the bridge"**: try again. If that does not help, tell your administrator when it
  happened. The details are in the log of the bridge.

When the bridge is stopped, it waits up to 10 seconds for messages that Threema has not received yet. A large file can
take longer, so do not send one right before a stop or an update.

## Important to know

- **Only you can write to Threema in your portal rooms.** If you invite other people there, their messages and
  reactions stay in Matrix. The bridge says so once in each room.
- **Keep bridge rooms unencrypted.** The bridge has no end-to-end encryption yet, so it
  cannot read encrypted rooms, and encryption cannot be turned off again.
  - If you turn it on in a portal room, the bridge ends the link between this room and Threema, and a notice in
    the room and in the management room says so. The next message of this chat from Threema opens a new room without
    encryption. Until then, use the Threema app for this chat. The messages in the old room stay there, but nothing
    that you do there after the encryption reaches Threema: no messages, reactions, edits or deletions. The same
    applies to the old room after `reset-portal`.
  - Some homeservers encrypt all new rooms by themselves. Then you can only read in the new rooms of your chats, and
    commands do not work in a new management room. The bridge tells you so once. Only the administrator of the homeserver can change this
    ([Prerequisites](DEPLOYMENT.md#prerequisites)).
  - If you turn it on in the management room, the bridge invites you to a new one.
- **No Perfect Forward Secrecy.** Your contacts will see _"Perfect Forward Secrecy is
  disabled for this chat"_ — inherent to the linked-device model, not a bug. Details and
  advice in [Known limitations](FEATURES.md#known-limitations).
- This is an independent hobby project, without warranty and not affiliated with Threema
  GmbH — see the [disclaimer in the README](../README.md#disclaimer).
