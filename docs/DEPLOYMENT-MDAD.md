# Deploying with matrix-docker-ansible-deploy (MDAD)

> Not using MDAD? See **[DEPLOYMENT.md](DEPLOYMENT.md)** for the standalone Docker
> Compose path that works with any homeserver.

This guide covers deploying the bridge with [matrix-docker-ansible-deploy](https://github.com/spantaleev/matrix-docker-ansible-deploy)
(MDAD) using the bundled Ansible role under [`deploy/ansible/`](../deploy/ansible/).

The role follows MDAD's own bridge conventions (like `mautrix-signal`) and keeps
upstream MDAD untouched. It handles everything container-side — config,
registration, the systemd unit, Docker networking (Synapse + Postgres networks),
and file ownership — so you only set a few deployment-specific values in your
`vars.yml`.

## Prerequisites

- A working matrix-docker-ansible-deploy setup (Synapse + integrated Postgres)
- The bridge's Docker image available to the server

## Step 1: Obtain the Docker Image

Pull a pre-built image as described in the standalone guide —
[DEPLOYMENT.md, Step 1](DEPLOYMENT.md#step-1-obtain-the-docker-image). MDAD-specific
notes:

- Pull **on the target server, logged in as root** — the systemd unit runs as root, so
  future pulls keep working.
- Building locally instead? In a recursive clone, run
  `docker build -t localhost/matrix-threema-bridge:latest .` and point
  `matrix_threema_bridge_container_image` (Step 3) at that tag.

## Step 2: Make the role available to your MDAD checkout

In your MDAD checkout, add this repo's role directory to `roles_path` in
`ansible.cfg` (adjust the path to where you cloned this repo):

```ini
[defaults]
roles_path = roles/galaxy:roles/custom:/path/to/matrix-threema-bridge/deploy/ansible/roles
```

Or symlink it into `roles/custom/`:

```bash
ln -s /path/to/matrix-threema-bridge/deploy/ansible/roles/matrix-threema-bridge \
      roles/custom/matrix-threema-bridge
```

## Step 3: Configure `vars.yml`

Generate four secrets (`openssl rand -hex 32` each) and add the following to
`inventory/host_vars/matrix.<your-domain>/vars.yml`. Encrypt the secrets with
`ansible-vault`.

```yaml
# ── Matrix-Threema Bridge ───────────────────────────────────────────────────
matrix_threema_bridge_enabled: true
matrix_threema_bridge_container_image: "codeberg.org/bstaeheli/matrix-threema-bridge:latest"

matrix_threema_bridge_as_token: "<as_token>"
matrix_threema_bridge_hs_token: "<hs_token>"
matrix_threema_bridge_key_storage_password: "<key storage password>"
matrix_threema_bridge_database_password: "<database password>"

# Let the playbook-managed Postgres create the database.
# NOTE: this is evaluated by MDAD's Postgres role during `just install-all`,
# when this bridge role (and its defaults) is not loaded — so use literal
# name/username strings here rather than matrix_threema_bridge_database_* vars.
# They must match the role defaults (both default to "matrix_threema_bridge").
postgres_managed_databases: |
  {{
    ([{
      'name': 'matrix_threema_bridge',
      'username': 'matrix_threema_bridge',
      'password': matrix_threema_bridge_database_password,
    }])
    +
    (postgres_managed_databases_auto | default([]))
  }}

# Tell Synapse about the registration and mount it into its container
matrix_synapse_app_service_config_files:
  - "/matrix-appservices/matrix-threema-bridge.yaml"
matrix_synapse_container_additional_volumes:
  - type: bind
    src: "{{ matrix_base_data_path }}/threema-bridge/config/registration.yaml"
    dst: "/matrix-appservices/matrix-threema-bridge.yaml"
    options: ro
```

Notes:

- If you already define `postgres_managed_databases`,
  `matrix_synapse_app_service_config_files`, or
  `matrix_synapse_container_additional_volumes` for another service, **extend**
  the existing lists instead of redefining them.
- `matrix_domain`, `matrix_base_data_path`, `matrix_user_uid`,
  `matrix_addons_homeserver_container_network`, and the `postgres_*` variables
  come from your existing MDAD config — the role reads them automatically.
- All other settings have sensible defaults; see
  [`deploy/ansible/roles/matrix-threema-bridge/defaults/main.yml`](../deploy/ansible/roles/matrix-threema-bridge/defaults/main.yml).
  Common overrides: `matrix_threema_bridge_threema_environment` (`live`/`sandbox`),
  `matrix_threema_bridge_allowed_users`,
  `matrix_threema_bridge_registration_group` (see below).

### `registration.yaml` permissions (Synapse read access)

`registration.yaml` contains the AppService **`as_token` and `hs_token`** — full
impersonation credentials for the bridge. The role therefore writes it **not
world-readable**: mode `0640`, owned by the bridge user (uid `1000`) and
**group-owned by the matrix group** so Synapse can still read it through the
read-only bind mount you configured in Step 3.

Which group owns the file is controlled by
`matrix_threema_bridge_registration_group`. It defaults to MDAD's
`matrix_user_groupname` (the `matrix` group). On a standard MDAD host this works
out of the box: Synapse runs as `matrix:matrix`, so it reads the file via the
group bit, and no other host user can read the tokens.

**When to override it:** only if your Synapse container runs under a *different*
group than the bridge's default. A wrong group means Synapse cannot read the
registration and will fail to load the AppService (see the "Registration not
found / unreadable" row under [Troubleshooting](#troubleshooting)). Find the
group Synapse runs as, then set the variable to that group's name or numeric gid:

```bash
# uid:gid the running Synapse container uses (e.g. "991:991"):
ssh matrix.<your-domain> "docker inspect matrix-synapse --format '{{.Config.User}}'"
```

```yaml
# vars.yml — only needed if the above is NOT the default matrix group:
matrix_threema_bridge_registration_group: "matrix"   # group name or numeric gid
```

> **Standalone (non-MDAD) note:** when `matrix_user_groupname` is undefined the
> default falls back to the bridge's own gid (`1000`). If a separate Synapse then
> runs under another group, you **must** set
> `matrix_threema_bridge_registration_group` to that group — otherwise Synapse
> loses read access to the registration.

### Optional: Enable double puppeting (#26)

Double puppeting mirrors your own Threema-app reactions/reads into Matrix under your real account
and auto-joins you into portals/spaces (instead of only inviting). It is off by default and every
piece of it is best-effort — leaving it disabled, or misconfiguring it, changes nothing about the
bridge's normal operation. See [FEATURES.md](FEATURES.md) and
[ARCHITECTURE.md](ARCHITECTURE.md#matrix-side-double-puppeting) for what it does and does not cover.

This bridge needs a
[`matrix-appservice-double-puppet`](https://github.com/Sorunome/matrix-appservice-double-puppet)
appservice registration. MDAD already ships that as a shared component
(`matrix-appservice-double-puppet`), and — like the mautrix bridges — **this role auto-wires
itself to it**. You do not copy any token by hand.

**The automatic path (recommended).** Enable MDAD's shared double-puppet service once (you very
likely already run it for your mautrix bridges):

```yaml
matrix_appservice_double_puppet_enabled: true
```

That's it. With the shared service on, this bridge's `matrix_threema_bridge_double_puppet_enabled`
and `..._as_token` **default** to MDAD's `matrix_appservice_double_puppet_enabled` and
`matrix_appservice_double_puppet_registration_as_token` — so double puppeting turns on and consumes
the token automatically. Leave the shared service off and the bridge stays in single-puppet mode
with no extra config.

> **Why the extra line, when mautrix needs nothing?** mautrix bridges live in MDAD's own
> `group_vars`, so enabling one auto-enables the shared double-puppet service. This is a *custom*
> role outside that aggregation, so MDAD won't turn the service on for it — you flip
> `matrix_appservice_double_puppet_enabled` once. After that, the token wiring is identical to
> mautrix (no manual copy).

**Manual override (external appservice).** If your double-puppet appservice is *not* MDAD's shared
one (e.g. a separately-run instance), point the token at it explicitly — your override wins over the
auto-default:

```yaml
matrix_threema_bridge_double_puppet_enabled: true
matrix_threema_bridge_double_puppet_as_token: "<that appservice's as_token>"  # NOT this bridge's own as_token
```

`validate_config.yml` fails the playbook run if `matrix_threema_bridge_double_puppet_enabled` is
`true` but the token is empty. If the double-puppet appservice is later removed or its registration
breaks, the bridge logs one warning at boot (`checkLoginFlow`) and silently falls back to
single-puppet behavior — it does not crash or block message delivery.

## Step 4: Deploy

The Synapse side (registration mount + DB creation) is applied by MDAD; the
bridge container itself by the bundled playbook. Run both from your MDAD
checkout, against the same inventory:

```bash
just install-all      # MDAD: Synapse picks up the registration, Postgres creates the DB
ansible-playbook -i inventory/hosts \
  /path/to/matrix-threema-bridge/deploy/ansible/threema-bridge.yml \
  --tags=setup-all,start
```

## Step 5: Verify

```bash
# Service is running and there are no permission errors
ssh matrix.<your-domain> "systemctl status matrix-threema-bridge --no-pager"
ssh matrix.<your-domain> "journalctl -u matrix-threema-bridge -n 50 --no-pager"

# The container is attached to BOTH the homeserver and Postgres networks
ssh matrix.<your-domain> "docker inspect matrix-threema-bridge \
  --format '{{json .NetworkSettings.Networks}}'"

# Health check (from the homeserver network)
ssh matrix.<your-domain> "docker run --rm --network=matrix-homeserver curlimages/curl \
  -s http://matrix-threema-bridge:9000/health"
# → {"ok":true}   (unauthenticated liveness probe; intentionally no version)
```

## Step 6: Pair Your Threema Account

Once the service is running, pairing and day-to-day usage are the same for every
deployment — see the **[User Guide](USER_GUIDE.md)** for the pairing walkthrough and
the full `!threema` command reference.

## Updating the Bridge

Pull the new image tag, point `matrix_threema_bridge_container_image` at it, and
re-run the bridge playbook:

```bash
ssh matrix.<your-domain> "docker pull codeberg.org/bstaeheli/matrix-threema-bridge:X.Y.Z"
# update matrix_threema_bridge_container_image in vars.yml, then:
ansible-playbook -i inventory/hosts \
  /path/to/matrix-threema-bridge/deploy/ansible/threema-bridge.yml --tags=setup-all,start
```

To confirm the running version: send `!threema status` in the management room.
(The `/health` endpoint is an unauthenticated liveness probe and intentionally
does not expose the version.)

## Architecture Notes

```
┌─────────────────────────────────────────────────────────────┐
│  Docker networks: matrix-homeserver + matrix-postgres       │
│                                                             │
│  ┌───────────────┐     ┌─────────────────────────────────┐  │
│  │ matrix-synapse│◄────│ matrix-threema-bridge (:9000)   │  │
│  │    (:8008)    │────►│  ┌──────────────────────────┐   │  │
│  └───────────────┘     │  │ Threema headless backend │   │  │
│         │              │  └──────────────────────────┘   │  │
│         ▼              └─────────────────────────────────┘  │
│  ┌──────────────┐                    │                      │
│  │matrix-postgres│◄──────────────────┘                      │
│  │   (:5432)    │                                           │
│  └──────────────┘                                           │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼  (Threema CSP/D2M protocol)
                    ┌──────────────┐
                    │ Threema.ch   │
                    │  servers     │
                    └──────────────┘
```

Key points:
- The bridge is created on Synapse's network and additionally attached to the
  Postgres network (the role resolves both names from MDAD variables, so it
  works whether your MDAD uses a single `matrix` network or segmented per-service
  networks).
- Synapse reaches the bridge at `http://matrix-threema-bridge:9000`; the bridge
  reaches Synapse at `http://matrix-synapse:8008` and Postgres at
  `matrix-postgres:5432`.
- The bridge connects outbound to Threema servers (CSP + blob mirror).
- Profile data (Threema keys) is stored under
  `/matrix/threema-bridge/profiles/`, owned by uid 1000 (the container's `node`
  user).
- No inbound internet ports need to be exposed.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `network matrix not found` | Older docs / hardcoded network name | The role attaches by variable; verify `matrix_addons_homeserver_container_network` / `postgres_container_network` resolve (`docker network ls`) |
| `EACCES: permission denied … config.yaml` | Config not readable by the container user | The role owns config as uid 1000; ensure `matrix_threema_bridge_uid` matches the image user (1000) |
| "Cannot connect to homeserver" | Wrong/missing homeserver network | Confirm the container is on Synapse's network (`docker inspect … NetworkSettings.Networks`) |
| "Registration not found" | Synapse doesn't see the registration | Check the `matrix_synapse_*` vars from Step 3 and restart Synapse (`just install-all`) |
| Registration not found / unreadable, despite the mount | Synapse runs under a group that can't read the `0640` `registration.yaml` | Set `matrix_threema_bridge_registration_group` to Synapse's group (see [registration.yaml permissions](#registrationyaml-permissions-synapse-read-access)) and re-run the bridge playbook |
| "Key storage password wrong" | Wrong `matrix_threema_bridge_key_storage_password` | Fix the value and re-run the bridge playbook |
| Threema session lost after restart | Profile dir not persisted | Ensure `/matrix/threema-bridge/profiles/` exists and is owned by uid 1000 |
| Ghost users can't join rooms | Token mismatch | `as_token`/`hs_token` must match in config and registration (both come from the same vars) |
| Images not delivered | Blob mirror unreachable | Check outbound HTTPS connectivity from the bridge container |

### Useful Commands

```bash
journalctl -fu matrix-threema-bridge                  # follow logs
ansible-playbook -i inventory/hosts \
  .../deploy/ansible/threema-bridge.yml --tags=start  # restart via the role
docker exec matrix-postgres psql -U matrix_threema_bridge \
  -d matrix_threema_bridge -c "SELECT * FROM user_logins;"
journalctl -u matrix-threema-bridge | grep "auth state"   # Threema CSP auth state
```

## Standalone Docker Compose (testing only)

For local testing without Ansible, [`docker-compose.production.yml`](../docker-compose.production.yml)
runs the bridge plus a dedicated Postgres. It is meant for development/testing,
not for integration with an MDAD host — use the role above for that. See the
comments in that file for usage.
