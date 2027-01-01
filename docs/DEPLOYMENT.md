# Deploying the Matrix-Threema Bridge

## Choose your deployment path

- **Standalone Docker Compose** (this guide) — you already run your own Matrix homeserver
  (any AppService-capable implementation: Synapse, Conduit, Continuwuity, Tuwunel, …) and
  want to add the bridge as a couple of containers. No Ansible required.
- **[matrix-docker-ansible-deploy (MDAD)](DEPLOYMENT-MDAD.md)** — you run your server with
  MDAD and want the bundled Ansible role to wire everything up for you.

Pairing and day-to-day usage are the same either way — see the [User Guide](USER_GUIDE.md).

---

This guide covers the **standalone** path using the bundled
[`docker-compose.production.yml`](../docker-compose.production.yml), which runs the bridge
plus its own PostgreSQL.

## Prerequisites

- An existing Matrix homeserver that you can:
  - register an **AppService** with (drop in a registration file and reload), and
  - reach over HTTP from the bridge, and which can reach the bridge back.
- The homeserver must not encrypt new rooms by itself, because the bridge cannot read encrypted rooms. In Synapse,
  `encryption_enabled_by_default_for_room_type` must be `off` (the default), and the bridge cannot make an exception
  for its rooms. After a change, restart Synapse and the bridge. Rooms that are already encrypted stay encrypted.
- Docker and Docker Compose on the host.
- Outbound HTTPS from the host to the Threema servers (CSP + blob mirror). No inbound
  internet ports need to be exposed.

> The bridge speaks the standard Matrix Application Service API, so it works with any
> homeserver that supports AppServices. The registration *mechanism* differs per homeserver
> (Synapse uses `app_service_config_files` in `homeserver.yaml`; Conduit/Continuwuity/Tuwunel
> have their own appservice registration step) — consult your homeserver's docs for that one
> step; everything else below is the same.

## Step 1: Obtain the Docker image

### Option A — Pull a pre-built image (recommended)

The CI pipeline builds and pushes images on every release tag (see
[RELEASING.md](RELEASING.md) for the tag scheme):

```bash
docker pull ghcr.io/bstaeheli/matrix-threema-bridge:latest   # or a pinned :X.Y.Z
```

You don't need to clone the repository for this option.

### Option B — Build locally

Clone the repository:

```bash
git clone --recursive https://github.com/bstaeheli/matrix-threema-bridge.git
cd matrix-threema-bridge
```

Do Step 2 in the clone, because Compose needs the values in `.env` for the build too. Then uncomment
the `build:` block of the `bridge` service in
[`docker-compose.production.yml`](../docker-compose.production.yml) and build:

```bash
docker compose -f docker-compose.production.yml build \
  --build-arg BRIDGE_VERSION="$(git describe --tags --always)"
```

This tags the locally built image with the same name the compose file runs, so
`docker compose up` uses your build instead of pulling.

## Step 2: Configure

Create a directory for the deployment and download the compose file and the two templates into it
(new setups only: this overwrites an existing `.env` and `config.yaml`):

```bash
mkdir -p matrix-threema-bridge/config && cd matrix-threema-bridge
base=https://raw.githubusercontent.com/bstaeheli/matrix-threema-bridge/v0.7.5   # the release you run
curl -fsSL "$base/docker-compose.production.yml" -o docker-compose.production.yml
curl -fsSL "$base/.env.example" -o .env
curl -fsSL "$base/docker/config.production.yaml.example" -o config/config.yaml
```

For Option B, skip the download and work in the clone: create `config/`, then copy
`docker/config.production.yaml.example` to `config/config.yaml` and `.env.example` to `.env`.

```text
matrix-threema-bridge/            ← run all docker compose commands here
├── docker-compose.production.yml
├── .env
└── config/
    ├── config.yaml
    └── registration.yaml         ← written by the bridge on first start (Step 4)
```

Generate the secrets (`openssl rand -hex 32` each) and set them:

- `appservice.as_token` and `appservice.hs_token` in `config/config.yaml`. The bridge does not start
  with the placeholder `GENERATE_ME`.
- `THREEMA_KEY_STORAGE_PASSWORD` in `.env` — encrypts the Threema key storage; never
  change it after users have paired.
- `POSTGRES_PASSWORD` in `.env` — **must be identical** to the password inside
  `database.uri` in `config/config.yaml` (replace its `CHANGE_ME`).

Then adjust in `config/config.yaml`, at minimum:

| Field                  | Set to                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| `homeserver.domain`    | Your `server_name` (the part after `:` in `@user:example.com`).          |
| `homeserver.address`   | URL where the **bridge reaches your homeserver** (see networking below). |
| `appservice.address`   | URL where **your homeserver reaches the bridge**, e.g. `http://matrix-threema-bridge:9000`. |
| `database.uri`         | Postgres connection string. Host `postgres` is the bundled Postgres — only swap in your `POSTGRES_PASSWORD`. |
| `threema.environment`  | `live` for real Threema (`sandbox` only for testing).                    |
| `bridge.allowed_users` | Glob(s) for who may use the bridge, e.g. `@*:example.com`.               |

Finally, give `config/` to the user of the container (uid 1000, or see
[Running as a different user](#running-as-a-different-user)). Otherwise the bridge cannot write
`registration.yaml` and restarts in a loop. `config.yaml` and `.env` contain secrets, so restrict their
mode too (from then on, edit `config.yaml` with `sudo`):

```bash
sudo chown -R 1000:1000 config
sudo chmod 600 config/config.yaml
chmod 600 .env
```

## Step 3: Networking — connect the bridge and your homeserver

The bridge and your homeserver must reach each other. Pick whichever matches your setup:

- **Homeserver runs in Docker (most common).** Attach the bridge to your homeserver's
  Docker network so they can talk by container name. The compose file already contains a
  commented-out `homeserver` network for this — uncomment both occurrences and set the
  `name:` to your homeserver's network (find it with `docker network ls`):

  ```yaml
  services:
    bridge:
      networks:
        - default
        - homeserver
  # …
  networks:
    homeserver:
      external: true
      name: matrix-homeserver # ← your homeserver's network
  ```

  Then use container names in the config — e.g. `homeserver.address: http://synapse:8008`
  and `appservice.address: http://matrix-threema-bridge:9000`.
- **Homeserver runs on the same host, not in Docker.** The compose file publishes the bridge's port on
  `127.0.0.1`, so use `appservice.address: http://127.0.0.1:9000`. For `homeserver.address` use a
  host-reachable URL, e.g. `http://<host-ip>:8008`, because inside the bridge container `127.0.0.1`
  is the container itself.
- **Homeserver runs on another host, or in a container without a shared network.** Set
  `BRIDGE_BIND_ADDRESS` in `.env` to the address of this host that the homeserver can reach: its private
  address, or the gateway address of the homeserver's Docker network. Then use
  `appservice.address: http://<that address>:9000` and a `homeserver.address` that the bridge can reach.
  Avoid `0.0.0.0`, and restrict access with a firewall. Ports published by Docker commonly bypass front
  ends such as `ufw`, so check the result from another machine.

## Step 4: Start the bridge (registration is auto-generated)

```bash
docker compose -f docker-compose.production.yml up -d
```

On first start the container's [`entrypoint.sh`](../docker/entrypoint.sh) runs the bridge's
own `--generate-registration` and writes **`config/registration.yaml`** — the AppService
registration file. You don't generate it by hand. Check that it is there, because `up -d` reports
success even if the bridge could not write it:

```bash
sudo ls -l config/registration.yaml
```

If it is missing after a few seconds, see [Troubleshooting](#troubleshooting).

## Step 5: Register the AppService with your homeserver

Make the generated `config/registration.yaml` known to your homeserver and reload it. For
**Synapse**:

1. Give Synapse its own copy, owned by the user that runs Synapse (uid 991 by default in the official
   image). It cannot read the original if it runs as another user than the bridge:

   ```bash
   sudo install -m 600 -o 991 config/registration.yaml /path/to/registration.yaml
   ```

2. Add it to `homeserver.yaml`:

   ```yaml
   app_service_config_files:
     - /path/to/registration.yaml
   ```

3. Restart Synapse.

For **Conduit / Continuwuity / Tuwunel** and other homeservers, follow their own appservice
registration procedure with the same `registration.yaml`.

Then, with any homeserver, restart the bridge. It sets up its bot only when it starts, so without this the
bot has no name and picture, or does not answer at all (Conduit):

```bash
docker compose -f docker-compose.production.yml restart bridge
```

The bridge fills `registration.yaml` from your `config.yaml`, but only when it creates the file. If you
later change `homeserver.domain`, `bridge.features.read_receipts` or, under `appservice`, `address`,
`as_token`, `hs_token`, `id` or `sender_localpart`, delete `config/registration.yaml`, restart the
bridge, register the new file with your homeserver again (for Synapse: replace the copy) and restart the
bridge once more.

> `registration.yaml` contains full impersonation credentials for the bridge — keep it
> readable only by the bridge and your homeserver, never world-readable. From v0.7.2 on the bridge
> creates it with mode 600, and it never changes the mode of an existing file. If your homeserver reads
> this file directly instead of a copy, use mode 640 and a group that the homeserver is in.

## Step 6: Verify

```bash
# Bridge is up (unauthenticated liveness probe; intentionally no version):
# (with BRIDGE_BIND_ADDRESS, use that address instead of 127.0.0.1)
curl -s http://127.0.0.1:9000/health      # → OK

# Follow logs:
docker compose -f docker-compose.production.yml logs -f bridge
```

To confirm the running version once paired, send `!threema status` in the management room.

## Step 7: Pair your Threema account

Pairing and usage are covered in the **[User Guide](USER_GUIDE.md)**: DM `@threemabot`,
send `!threema pair`, and scan the QR code from Threema → Settings → Threema 2.0 for Desktop
(Beta) → Add device.

## Optional: double puppeting

Without double puppeting, messages, reactions and read receipts that users make in the Threema app on
their own phone do not appear in Matrix. With it, the bridge sends them under the user's own Matrix
account and joins the user to new portal rooms. It is off by default and applies to all users of the
bridge. [FEATURES.md](FEATURES.md#bridged-content) lists what is not covered.

The bridge marks these messages. If a user forwards one to another Matrix room, some clients copy the
marker too, so the members of that room can see the room ID of the original chat and that the message
came from Threema.

It needs a second AppService registration on your homeserver. If you already have one for other
bridges (for example mautrix), check the two requirements below step 1, use its `as_token` and continue with
step 3.

1. Create `doublepuppet.yaml`. Generate the three random values with `openssl rand -hex 32`:

   ```yaml
   id: doublepuppet
   url: null # the homeserver sends nothing to this AppService
   as_token: "<random value 1>"
   hs_token: "<random value 2>"
   sender_localpart: "<random value 3>"
   rate_limited: false # required, see below
   namespaces:
     users:
       - regex: '@.*:example\.com' # your server_name
         exclusive: false
   ```

   - `rate_limited: false` is required. Without it, the message limit of the homeserver applies: if a user
     sends many messages and reactions in a short time, they appear late, and some can be missing.
   - The namespace must include every user of the bridge.

2. Register it in the same way as in [Step 5](#step-5-register-the-appservice-with-your-homeserver),
   in addition to the `registration.yaml` of the bridge, and restart the homeserver.
3. Add this to `config/config.yaml` and restart the bridge:

   ```yaml
   double_puppet:
     enabled: true
     as_token: "<random value 1>" # the as_token from doublepuppet.yaml, not the one of the bridge
   ```

`!threema status` then shows "Double puppeting: enabled". If the homeserver does not let the bridge act as
the user, the status says so, the user gets a notice with the likely cause in the management room, and the
bridge works as before, without double puppeting. After you fixed the registration and restarted the
homeserver, it works with the next message. The bridge needs a restart only if you change its configuration.

Up to v0.7.2, the bridge logged in as each user instead, which added a session without a name to their
account. Newer versions log out the last of these sessions of each user at startup. Older ones can remain in
the session list; users can remove them there.

Homeservers that use the Matrix Authentication Service (MAS) do not support that login. The current method is
expected to work with them, but this is not tested.

> With this `as_token`, one can act as any user of your homeserver. Protect both files like
> `registration.yaml`.

## Updating the bridge

```bash
docker compose -f docker-compose.production.yml pull bridge   # or rebuild (Step 1, Option B)
docker compose -f docker-compose.production.yml up -d bridge
```

Pin a specific `:X.Y.Z` tag in production rather than `:latest` so updates are deliberate.

### Upgrading to v0.7.0 or later: new image location

From v0.7.0 on, images are published to the GitHub container registry, as
`ghcr.io/bstaeheli/matrix-threema-bridge`. Images up to v0.6.0 were on Codeberg and are no longer
available, so use v0.7.0 or later.

Change the `image:` line of the `bridge` service in your compose file before you pull. Volumes,
config and registration are unaffected by the move.

### Upgrading to v0.7.2 or later: port 9000 on loopback only

`docker-compose.production.yml` now publishes port 9000 on `127.0.0.1` instead of all interfaces. This
affects you once you take over the new compose file, and only if your homeserver reaches the bridge
through an address of the host (`appservice.address: http://<host-ip>:9000`). Nothing changes if both
share a Docker network. Before you restart, do one of these:

- Set `BRIDGE_BIND_ADDRESS=<host-ip>` in `.env`. Nothing else changes.
- If the homeserver runs on the same host, not in Docker: change the address to `http://127.0.0.1:9000`
  in `config.yaml` (`appservice.address`) **and** in every copy of `registration.yaml` (`url`), because
  the bridge does not update an existing file. Then restart the homeserver and the bridge.

### Upgrading to v0.7.2 or later: tokens and registration file

- The bridge no longer starts if `appservice.as_token` or `hs_token` is still the placeholder
  `GENERATE_ME`. Anyone can know that token, so replace it: set new tokens, then delete
  `config/registration.yaml`, start the bridge and register the new file (Step 5).
- A new `registration.yaml` gets mode 600. An existing file keeps its mode, so nothing changes until you
  delete it to have it created again. If your homeserver runs as another user and reads the file directly,
  it then needs its own copy or suitable rights (Step 5), otherwise it may not start. If your existing
  file is world-readable, restrict it now, but check first that your homeserver can still read it.

### Running as a different user

The container runs as uid and gid 1000 by default. From v0.7.1 on it can run as any other uid, for
example one that no login user has: set `user: "991:991"` on the `bridge` service (or
`docker run --user=991:991`). That user must own everything under `/data`:

| Path             | Contents                                                       | Access needed                                      |
| ---------------- | -------------------------------------------------------------- | -------------------------------------------------- |
| `/data/profiles` | Threema key storage, message databases, files                  | read and write, recursively                        |
| `/data/config`   | `config.yaml`, `registration.yaml`                             | read; write only while `registration.yaml` is missing |

This also applies to a new `bridge-profiles` volume, because Docker creates it with uid 1000. To
switch, stop the bridge, change the owner, then set `user:` and start it again. The `.keep` file is
for a volume that is still empty: Docker would otherwise reset its owner on the next start.

```bash
docker compose -f docker-compose.production.yml stop bridge
docker compose -f docker-compose.production.yml run --rm --no-deps --user 0 --entrypoint sh bridge \
  -c 'touch /data/profiles/.keep && chown -R 991:991 /data/profiles /data/config'
docker compose -f docker-compose.production.yml up -d bridge
```

This changes only the owner. File contents and modes stay as they are, and no user has to pair
again. If the bridge has no access to a profile, it logs `No access to the Threema profile`, does
not start that session and refuses to pair over it or to unpair it. The profile itself is left
unchanged. Images before v0.7.1 only work as uid 1000: to go back to one, first change the owner
back to 1000:1000 in the same way and remove `user:`. If your homeserver reads `registration.yaml`
from the same directory, make sure that it still can.

With a read-only root filesystem (`read_only: true`), also mount a tmpfs on `/tmp`.

## Persistence

- Threema profiles (key storage, per-user SQLite, blobs) live in the `bridge-profiles`
  Docker volume. **Back this up** — losing it means re-pairing every user.
- PostgreSQL data lives in the `bridge-postgres` volume. Back this up too.

Docker prefixes the volume names with the project name, by default the name of the directory with the
compose file, e.g. `matrix-threema-bridge_bridge-profiles`. `docker volume ls` lists them, and
`docker volume inspect <name>` shows where they are on the host. If you rename the directory, Compose
starts with new, empty volumes. **`docker compose down -v` deletes both volumes**; without `-v` they stay.

### Using directories instead of volumes

To keep the data next to the compose file, stop the containers and create the directories:

```bash
docker compose -f docker-compose.production.yml down   # without -v
docker ps --filter name=matrix-threema-bridge          # must list no containers
sudo mkdir profiles postgres
sudo chown 1000:1000 profiles   # or the uid from `user:`; Postgres sets the owner of its directory
```

If the bridge has run before, copy the existing data. `-a` keeps the owners and modes:

```bash
project=matrix-threema-bridge   # your prefix from `docker volume ls`
for name in profiles postgres; do
  src=$(docker volume inspect -f '{{.Mountpoint}}' "${project}_bridge-$name") && [ -n "$src" ] &&
    [ -d "$name" ] && old=$(sudo ls -A "$name") && [ -z "$old" ] &&
    sudo cp -a "$src/." "$name/" && echo "copied: $name" || { echo "FAILED: $name"; break; }
done
```

Continue only if it shows `copied:` for both. **If the bridge has already run from these directories,
they hold your live data: do not delete them and do not copy again.** Otherwise fix the cause, delete
the two new directories (never the volumes), create them again and repeat the copy.

Then change the volume lines of the two services in the compose file and start again with `up -d`:

```yaml
- ./profiles:/data/profiles # bridge, was bridge-profiles:/data/profiles
- ./postgres:/var/lib/postgresql/data # postgres, was bridge-postgres:/var/lib/postgresql/data
```

Keep the old volumes until you have checked that everything works. To go back, run `down`, restore the
two volume lines and run `up -d`. Everything since the copy is then missing.

## Troubleshooting

| Symptom                                | Cause                                  | Fix                                                                                          |
| -------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------- |
| "Cannot connect to the homeserver at …" | `homeserver.address` unreachable from the bridge container | The message names the reason. With `127.0.0.1` or `localhost`, the bridge looks for the homeserver in its own container: use the container name on a shared Docker network, or an address of the host, see [Step 3](#step-3-networking--connect-the-bridge-and-your-homeserver). Up to v0.7.2, the log shows `Appservice Error: connect ECONNREFUSED` instead. |
| The bot does not answer, or "The homeserver cannot reach the bridge at …" | `appservice.address` wrong or unreachable, or the homeserver has another `hs_token` | The message names the reason (only if the homeserver supports the appservice ping, for example Synapse). The address must be reachable **from the homeserver**; on shared Docker networks use the container name, see [Step 3](#step-3-networking--connect-the-bridge-and-your-homeserver). For the `hs_token`, see the next row. |
| `config/registration.yaml` is missing  | `config/` not writable, or `config.yaml` missing or invalid | Check `docker logs matrix-threema-bridge`. `EACCES`: set the owner (end of Step 2). "Bridge config file not found": the file must be `config/config.yaml` next to the compose file. "Bridge config validation failed": fix the named field. Then `docker restart matrix-threema-bridge`. |
| "Registration not found" / not loaded  | Homeserver doesn't see the file or may not read it | Re-check Step 5, including the owner of the copy, and reload/restart your homeserver. |
| "The homeserver does not accept the bridge's as_token", "The homeserver has another bot user …", "registration.yaml does not fit …", or ghost users can't join rooms | The homeserver has no copy of `registration.yaml`, or an old one | The bridge uses the tokens in `registration.yaml`, not the ones in `config.yaml`, and the copy on the homeserver must be the same. After a change in `config.yaml`, delete `config/registration.yaml`, restart the bridge, register the new file as in [Step 5](#step-5-register-the-appservice-with-your-homeserver) and restart the homeserver, then the bridge. |
| The bot declines the invitation | The user is not in `bridge.allowed_users` | The log says "Declined an invitation from …", once for each user. Add the user, or a pattern such as `"@*:example.com"`, and restart the bridge. A warning at the start says if the list is missing, empty or misspelled. |
| "Cannot connect to the database (database.uri)" | Database not running, wrong address, user or password | The message names the reason. In `database.uri`, special characters in the password must be URL-encoded, for example `#` as `%23`. The password must be the `POSTGRES_PASSWORD` with which the database was created. |
| "Port … (appservice.port) is already in use" | Another program or a second bridge uses the port | Stop it, or change `appservice.port` and `appservice.address`, and register the new `registration.yaml` ([Step 5](#step-5-register-the-appservice-with-your-homeserver)). |
| Threema session lost after restart     | Profiles not persisted                 | Ensure the `bridge-profiles` volume is intact (see Persistence).                             |
| "No access to the Threema profile" | `/data` belongs to another uid | See [Running as a different user](#running-as-a-different-user). |
| "Could not reach the Threema server for pairing" | The bridge has no connection to the Threema servers | Often temporary: send `!threema pair` again. If it stays, check that the bridge container may open outbound HTTPS and WebSocket connections (port 443), and its DNS. The bridge log has the details: "Threema pairing failed". |
| `!threema status` says "Stopped", or the log has "Failed to restore Threema session" | The stored session did not start | The log line has the reason. If it says that the key storage or the Threema data cannot be decrypted, `THREEMA_KEY_STORAGE_PASSWORD` was changed: restore the value the profiles were created with in `.env` and restart. |
| Images not delivered                   | Blob mirror unreachable                | Check outbound HTTPS from the bridge container.                                              |

## Disclaimer

This is an independent hobby project, without warranty and not affiliated with Threema
GmbH — see the [disclaimer in the README](../README.md#disclaimer) and the
[known limitations](FEATURES.md#known-limitations) (no Perfect Forward Secrecy in bridged
chats).
