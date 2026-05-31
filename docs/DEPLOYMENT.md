# Deploying Matrix-Threema Bridge

This guide covers deploying the bridge with [matrix-docker-ansible-deploy](https://github.com/spantaleev/matrix-docker-ansible-deploy).

## Prerequisites

- A working matrix-docker-ansible-deploy setup
- PostgreSQL database (provided by the playbook)
- Docker image built and available (see below)

## Step 1: Build and Push the Docker Image

On your build machine:

```bash
git clone --recursive https://github.com/YOUR_ORG/matrix-threema-bridge.git
cd matrix-threema-bridge
docker build -t your-registry.example.com/matrix-threema-bridge:latest .
docker push your-registry.example.com/matrix-threema-bridge:latest
```

Or build directly on the target server and tag locally:

```bash
docker build -t localhost/matrix-threema-bridge:latest .
```

## Step 2: Configure the Ansible Playbook

Add the following to your `inventory/host_vars/matrix.example.com/vars.yml`:

```yaml
# ──────────────────────────────────────────────────────────────────────────────
# Matrix-Threema Bridge (auxiliary container via aux role)
# ──────────────────────────────────────────────────────────────────────────────

# Database setup
matrix_threema_bridge_db_name: "matrix_threema_bridge"
matrix_threema_bridge_db_user: "matrix_threema_bridge"
matrix_threema_bridge_db_password: "GENERATE_A_STRONG_PASSWORD"

aux_postgres_databases:
  - name: "{{ matrix_threema_bridge_db_name }}"
    username: "{{ matrix_threema_bridge_db_user }}"
    password: "{{ matrix_threema_bridge_db_password }}"

# Shared tokens (generate with: openssl rand -hex 32)
matrix_threema_bridge_as_token: "GENERATE_WITH_openssl_rand_hex_32"
matrix_threema_bridge_hs_token: "GENERATE_WITH_openssl_rand_hex_32"

# Threema key storage password (encrypts Threema profile data at rest)
matrix_threema_bridge_key_storage_password: "GENERATE_A_STRONG_PASSWORD"

# Container definition
aux_container_definitions:
  - id: matrix-threema-bridge
    image: "your-registry.example.com/matrix-threema-bridge:latest"
    # Or if built locally:
    # image: "localhost/matrix-threema-bridge:latest"
    restart: unless-stopped
    environment:
      BRIDGE_CONFIG: "/data/config/config.yaml"
      THREEMA_KEY_STORAGE_PASSWORD: "{{ matrix_threema_bridge_key_storage_password }}"
    volumes:
      - "{{ matrix_base_data_path }}/threema-bridge/config:/data/config"
      - "{{ matrix_base_data_path }}/threema-bridge/profiles:/data/profiles"
    networks:
      - traefik
    labels:
      traefik.enable: "false"

# AppService registration (Synapse needs to know about the bridge)
matrix_synapse_configuration_extension_yaml: |
  app_service_config_files:
    - /matrix-appservices/matrix-threema-bridge.yaml

# Generate the registration file
aux_file_definitions:
  - dest: "{{ matrix_base_data_path }}/synapse/config/matrix-appservices/matrix-threema-bridge.yaml"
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
        username_template: "threema_{{.Identity}}"
        displayname_template: "{{.Name}} (Threema)"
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
```

> **Note**: The `aux_container_definitions` and `aux_file_definitions` approach works with
> newer versions of the playbook. Check [the aux role docs](https://github.com/spantaleev/matrix-docker-ansible-deploy/blob/master/docs/configuring-playbook-auxiliary.md)
> for details.

## Step 3: Create Directories on the Server

```bash
# SSH to your server
sudo mkdir -p /matrix/threema-bridge/config
sudo mkdir -p /matrix/threema-bridge/profiles
sudo chown -R 1000:1000 /matrix/threema-bridge
```

## Step 4: Deploy

```bash
# Run the playbook
just install-all
# or
ansible-playbook -i inventory/hosts setup.yml --tags=setup-all,start
```

## Step 5: Pair Your Threema Account

1. Start a DM with `@threemabot:example.com` in your Matrix client
2. Send `!threema pair` to initiate Threema pairing
3. Scan the QR code with your Threema app (Settings → Linked Devices)
4. Wait for confirmation

## Usage

After pairing, the bridge will:
- Create portal rooms for each Threema 1:1 conversation
- Bridge incoming text and media messages to Matrix
- Bridge your Matrix replies back to Threema
- Backfill missed messages on restart

## Updating

```bash
# Rebuild the image
docker build -t your-registry.example.com/matrix-threema-bridge:latest .
docker push your-registry.example.com/matrix-threema-bridge:latest

# Re-deploy
just install-all
```

## Troubleshooting

Check bridge logs:
```bash
docker logs matrix-threema-bridge -f --tail=100
```

Check if the bridge is connected:
```bash
docker exec matrix-threema-bridge wget -qO- http://localhost:9000/health || echo "Bridge not healthy"
```

Common issues:
- **"Cannot connect to homeserver"**: Ensure the bridge container is on the same Docker network as Synapse
- **"Registration not found"**: Ensure the registration YAML is in Synapse's `app_service_config_files` and restart Synapse
- **"Key storage password wrong"**: Check `THREEMA_KEY_STORAGE_PASSWORD` environment variable
