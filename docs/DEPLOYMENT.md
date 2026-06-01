# Deploying Matrix-Threema Bridge

This guide covers deploying the bridge with [matrix-docker-ansible-deploy](https://github.com/spantaleev/matrix-docker-ansible-deploy).

## Prerequisites

- A working matrix-docker-ansible-deploy setup (with Synapse + Traefik)
- PostgreSQL database (provided by the playbook's integrated Postgres)
- Docker image built and available

## Step 1: Obtain the Docker Image

### Option A — Pull a pre-built image from the Forgejo registry (recommended)

The CI pipeline (`.forgejo/workflows/docker.yml`) builds and pushes images on
every release tag and on `main`. See [RELEASING.md](RELEASING.md) for the tag
scheme. On the target server:

```bash
docker login codeberg.org            # username: bstaeheli, password: access token
docker pull codeberg.org/bstaeheli/matrix-threema-bridge:latest
# or pin a specific release:
docker pull codeberg.org/bstaeheli/matrix-threema-bridge:X.Y.Z
```

### Option B — Build locally

```bash
git clone --recursive https://codeberg.org/bstaeheli/matrix-threema-bridge.git
cd matrix-threema-bridge
docker build --build-arg BRIDGE_VERSION="$(git describe --tags --always)" \
  -t localhost/matrix-threema-bridge:latest .
```

## Step 2: Configure the Ansible Playbook

Add the following to your `inventory/host_vars/matrix.example.com/vars.yml`.

### 2a. Variables and Secrets

```yaml
# ──────────────────────────────────────────────────────────────────────────────
# Matrix-Threema Bridge
# ──────────────────────────────────────────────────────────────────────────────

# Tokens (generate with: openssl rand -hex 32)
matrix_threema_bridge_as_token: "CHANGE_ME_openssl_rand_hex_32"
matrix_threema_bridge_hs_token: "CHANGE_ME_openssl_rand_hex_32"

# Threema key storage password (encrypts Threema profile data at rest)
matrix_threema_bridge_key_storage_password: "CHANGE_ME_strong_password"

# Database credentials (playbook-managed Postgres creates this automatically)
matrix_threema_bridge_db_name: "matrix_threema_bridge"
matrix_threema_bridge_db_user: "matrix_threema_bridge"
matrix_threema_bridge_db_password: "CHANGE_ME_strong_password"

# Image reference
matrix_threema_bridge_image: "localhost/matrix-threema-bridge:latest"
# Or from a registry:
# matrix_threema_bridge_image: "codeberg.org/bstaeheli/matrix-threema-bridge:latest"
```

### 2b. Database Setup (Postgres)

The playbook's integrated Postgres can create the database automatically:

```yaml
# Add to your existing postgres_managed_databases list:
postgres_managed_databases: |
  {{
    ([{
      'name': matrix_threema_bridge_db_name,
      'username': matrix_threema_bridge_db_user,
      'password': matrix_threema_bridge_db_password,
    }])
    +
    (postgres_managed_databases_auto | default([]))
  }}
```

> **Note**: Recent matrix-docker-ansible-deploy versions moved the Postgres role
> to the MASH organization and renamed the variables from `devture_postgres_*`
> to `postgres_*`. If your playbook still uses the old role, use
> `devture_postgres_managed_databases` / `devture_postgres_managed_databases_auto`
> instead.

### 2c. Directories and Config Files (aux role)

```yaml
# Create required directories
aux_directory_definitions_custom:
  - dest: "{{ matrix_base_data_path }}/threema-bridge/config"
  - dest: "{{ matrix_base_data_path }}/threema-bridge/profiles"
    owner: "1000"
    group: "1000"

# Create config and registration files
aux_file_definitions_custom:
  # Bridge config
  - dest: "{{ matrix_base_data_path }}/threema-bridge/config/config.yaml"
    content: |
      homeserver:
        domain: "{{ matrix_domain }}"
        address: "http://matrix-synapse:8008"
      appservice:
        address: "http://matrix-threema-bridge:9000"
        hostname: "0.0.0.0"
        port: 9000
        registration: /data/config/registration.yaml
        as_token: "{{ matrix_threema_bridge_as_token }}"
        hs_token: "{{ matrix_threema_bridge_hs_token }}"
        sender_localpart: threemabot
        id: matrix-threema-bridge
      database:
        type: postgres
        uri: "postgresql://{{ matrix_threema_bridge_db_user }}:{{ matrix_threema_bridge_db_password }}@matrix-postgres:5432/{{ matrix_threema_bridge_db_name }}"
      bridge:
        # The {{...}} below is Go-template syntax for the bridge, NOT Jinja.
        # Wrap it in {% raw %}...{% endraw %} so Ansible does not try to
        # evaluate it (which would fail with a templating error). The
        # {{ matrix_domain }} references elsewhere ARE Jinja and stay as-is.
        username_template: "threema_{% raw %}{{.Identity}}{% endraw %}"
        displayname_template: "{% raw %}{{.Name}}{% endraw %} (Threema)"
        command_prefix: "!threema"
        allowed_users:
          - "@*:{{ matrix_domain }}"
        management_room_text:
          welcome: "Hello! I'm the Threema bridge bot. Send !threema help to get started."
      threema:
        environment: live
      profiles_dir: /data/profiles
      logging:
        level: info
        format: json

  # AppService registration (shared with Synapse)
  - dest: "{{ matrix_base_data_path }}/threema-bridge/config/registration.yaml"
    content: |
      id: matrix-threema-bridge
      url: "http://matrix-threema-bridge:9000"
      as_token: "{{ matrix_threema_bridge_as_token }}"
      hs_token: "{{ matrix_threema_bridge_hs_token }}"
      sender_localpart: threemabot
      rate_limited: false
      namespaces:
        users:
          - regex: "@threema_.*:{{ matrix_domain }}"
            exclusive: true
          - regex: "@threemabot:{{ matrix_domain }}"
            exclusive: true
        aliases: []
```

### 2d. Register AppService with Synapse

```yaml
# Tell Synapse about the bridge registration file
matrix_synapse_app_service_config_files:
  - "/matrix-appservices/matrix-threema-bridge.yaml"

# Mount the registration into Synapse's container.
# Recent matrix-docker-ansible-deploy versions expect a list of dicts here
# (type/src/dst/options); older versions used a "host:container:ro" string.
matrix_synapse_container_additional_volumes:
  - type: bind
    src: "{{ matrix_base_data_path }}/threema-bridge/config/registration.yaml"
    dst: "/matrix-appservices/matrix-threema-bridge.yaml"
    options: ro
```

### 2e. Container Definition (systemd service)

Create a systemd service file for the bridge container. Add this to your playbook
at `inventory/host_vars/matrix.example.com/` or use a custom task:

```yaml
# Custom systemd unit (place in an after-setup task or custom role)
# File: /etc/systemd/system/matrix-threema-bridge.service

aux_file_definitions_custom:
  # ... (previous file definitions from 2c) ...

  # Systemd service for the bridge container
  - dest: "/etc/systemd/system/matrix-threema-bridge.service"
    mode: "0644"
    content: |
      [Unit]
      Description=Matrix-Threema Bridge
      After=docker.service matrix-synapse.service matrix-postgres.service
      Requires=docker.service

      [Service]
      Type=simple
      Environment="HOME=/root"
      ExecStartPre=-/usr/bin/docker stop matrix-threema-bridge
      ExecStartPre=-/usr/bin/docker rm matrix-threema-bridge
      ExecStart=/usr/bin/docker run \
        --rm \
        --name=matrix-threema-bridge \
        --log-driver=journald \
        --log-opt=tag=matrix-threema-bridge \
        --network=matrix-homeserver \
        --network=matrix-postgres \
        --env=BRIDGE_CONFIG=/data/config/config.yaml \
        --env=THREEMA_KEY_STORAGE_PASSWORD={{ matrix_threema_bridge_key_storage_password }} \
        --mount type=bind,src={{ matrix_base_data_path }}/threema-bridge/config,dst=/data/config \
        --mount type=bind,src={{ matrix_base_data_path }}/threema-bridge/profiles,dst=/data/profiles \
        {{ matrix_threema_bridge_image }}
      ExecStop=-/usr/bin/docker stop -t 10 matrix-threema-bridge
      Restart=always
      RestartSec=10

      [Install]
      WantedBy=multi-user.target

# Enable and start the service after deploy (aux_command_definitions).
# These run via the `command` module (no shell), so each shell command must be
# its own entry; "&&" would be passed as a literal argument and fail.
aux_command_definitions_custom:
  - command: "systemctl daemon-reload"
    become: true
  - command: "systemctl enable --now matrix-threema-bridge.service"
    become: true
```

> **Important**: The bridge container must share a Docker network with both Synapse
> and Postgres. Older matrix-docker-ansible-deploy used a single `matrix` network;
> recent versions segment traffic into per-service networks (e.g.
> `matrix-homeserver` for Synapse and `matrix-postgres` for the database), so the
> bridge attaches to both via two `--network` flags (Docker 20.10+). Verify the
> actual names with `docker network ls` and which networks Synapse is on with
> `docker inspect matrix-synapse --format '{{json .NetworkSettings.Networks}}'`.
> If your Docker is too old for multiple `--network` flags, attach the second
> network after start instead: add
> `ExecStartPost=-/usr/bin/docker network connect matrix-postgres matrix-threema-bridge`.

## Step 3: Deploy

```bash
# Run the full playbook (first time)
just setup-all

# Or for subsequent deploys (faster)
just install-all
```

## Step 4: Verify

```bash
# Check the bridge is running
ssh matrix.example.com "docker ps | grep threema"

# Check logs
ssh matrix.example.com "journalctl -fu matrix-threema-bridge"

# Verify Synapse sees the bridge
ssh matrix.example.com "docker exec matrix-synapse python -c \"
import yaml
with open('/data/homeserver.yaml') as f:
    cfg = yaml.safe_load(f)
print(cfg.get('app_service_config_files', []))
\""
```

## Step 5: Pair Your Threema Account

1. Start a DM with `@threemabot:example.com` in your Matrix client
2. Send `!threema pair` to initiate Threema pairing
3. Open your Threema app → Settings → Linked Devices → scan QR code
4. Wait for confirmation message

## Usage

After pairing, the bridge will:
- Create portal rooms for each Threema 1:1 and group conversation
- Bridge incoming text and media messages (images, files, video, audio) to Matrix
- Bridge your Matrix replies back to Threema
- Backfill missed messages on bridge restart

## Updating the Bridge

Pull the new image tag and restart (the CI pipeline already built it — see
[RELEASING.md](RELEASING.md)):

```bash
# On the server
docker pull codeberg.org/bstaeheli/matrix-threema-bridge:X.Y.Z   # or :latest
sudo systemctl restart matrix-threema-bridge
```

To confirm the running version: `curl http://matrix-threema-bridge:9000/health`
returns `{"ok":true,"version":"X.Y.Z"}`, or send `!threema status` in the
management room.

## Architecture Notes

```
┌────────────────────────────────────────────────────────────┐
│  Docker network: matrix                                     │
│                                                             │
│  ┌──────────────┐     ┌─────────────────────────────────┐  │
│  │ matrix-synapse│◄────│ matrix-threema-bridge (:9000)   │  │
│  │    (:8008)    │────►│  ┌─────────────────────────┐    │  │
│  └──────────────┘     │  │ Threema headless backend │    │  │
│         │              │  └─────────────────────────┘    │  │
│         ▼              └─────────────────────────────────┘  │
│  ┌──────────────┐                    │                      │
│  │matrix-postgres│◄───────────────────┘                      │
│  │   (:5432)    │                                           │
│  └──────────────┘                                           │
└────────────────────────────────────────────────────────────┘
                           │
                           ▼  (Threema CSP/D2M protocol)
                    ┌──────────────┐
                    │ Threema.ch   │
                    │  servers     │
                    └──────────────┘
```

Key points:
- The bridge connects to Synapse via the internal Docker network (`http://matrix-synapse:8008`)
- The bridge connects to Postgres via the same network (`matrix-postgres:5432`)
- Synapse calls back to the bridge at `http://matrix-threema-bridge:9000`
- The bridge connects outbound to Threema servers (CSP + blob mirror)
- Profile data (Threema keys) is stored in `/matrix/threema-bridge/profiles/`
- No inbound ports need to be exposed to the internet

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Bridge won't start | Config or registration YAML missing | Check files in `/matrix/threema-bridge/config/` |
| "Cannot connect to homeserver" | Wrong Docker network | Ensure the service attaches to Synapse's network (e.g. `--network=matrix-homeserver`) |
| "network matrix not found" | Segmented networks (newer MDAD) | Use `--network=matrix-homeserver --network=matrix-postgres`; verify names with `docker network ls` |
| "Registration not found" | Synapse doesn't see the registration | Check volume mount and restart Synapse |
| "Key storage password wrong" | Wrong `THREEMA_KEY_STORAGE_PASSWORD` | Fix env var and restart bridge |
| Threema session lost after restart | Profile dir not persisted | Ensure `/matrix/threema-bridge/profiles/` is bound |
| Ghost users can't join rooms | AppService token mismatch | Ensure `as_token`/`hs_token` match in both config and registration |
| Images not delivered | Blob mirror unreachable | Check outbound HTTPS connectivity from bridge container |

### Useful Commands

```bash
# Bridge logs
journalctl -fu matrix-threema-bridge

# Restart bridge
systemctl restart matrix-threema-bridge

# Check database
docker exec matrix-postgres psql -U matrix_threema_bridge -d matrix_threema_bridge \
  -c "SELECT * FROM user_logins;"

# Check Threema connection state (look for CSP auth: COMPLETE)
journalctl -u matrix-threema-bridge | grep "auth state"
```
