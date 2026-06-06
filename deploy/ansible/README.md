# Ansible deployment (matrix-docker-ansible-deploy)

This directory ships an Ansible role and playbook to run the bridge alongside a
[matrix-docker-ansible-deploy](https://github.com/spantaleev/matrix-docker-ansible-deploy)
(MDAD) installation, following MDAD's own bridge conventions (e.g. `mautrix-signal`).

The role keeps upstream MDAD untouched and handles everything container-side:
config, registration, the systemd unit, correct Docker networking (Synapse +
Postgres networks), and file ownership (so the container's `node` user can read
its config). Only a few inherently deployment-specific bits live in your
`vars.yml` (secrets, DB creation, the Synapse side).

```
deploy/ansible/
├── threema-bridge.yml                  # playbook (hosts: matrix_servers)
└── roles/matrix-threema-bridge/        # the role
```

## 1. Make the role available to your MDAD checkout

In your MDAD checkout, add this repo's role directory to `roles_path` in
`ansible.cfg` (adjust the path to where you cloned this repo):

```ini
[defaults]
roles_path = roles/galaxy:roles/custom:/path/to/matrix-threema-bridge/deploy/ansible/roles
```

Alternatively, symlink the role into `roles/custom/`:

```bash
ln -s /path/to/matrix-threema-bridge/deploy/ansible/roles/matrix-threema-bridge \
      roles/custom/matrix-threema-bridge
```

## 2. Generate secrets

```bash
openssl rand -hex 32   # as_token
openssl rand -hex 32   # hs_token
openssl rand -hex 32   # key storage password
openssl rand -hex 32   # database password
```

## 3. Add variables to your host's `vars.yml`

`inventory/host_vars/matrix.<your-domain>/vars.yml` (encrypt secrets with
`ansible-vault`):

```yaml
matrix_threema_bridge_enabled: true
matrix_threema_bridge_container_image: "codeberg.org/bstaeheli/matrix-threema-bridge:0.1.0"

matrix_threema_bridge_as_token: "<as_token>"
matrix_threema_bridge_hs_token: "<hs_token>"
matrix_threema_bridge_key_storage_password: "<key storage password>"
matrix_threema_bridge_database_password: "<database password>"

# Let the playbook-managed Postgres create the database.
# NOTE: evaluated by MDAD's Postgres role during `just install-all`, when this
# role's defaults are not loaded — use literal name/username strings (they match
# the role defaults, both "matrix_threema_bridge"), not the role variables.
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

> If you already define `postgres_managed_databases`,
> `matrix_synapse_app_service_config_files`, or
> `matrix_synapse_container_additional_volumes` for another service, extend the
> existing lists instead of redefining them.

> `registration.yaml` holds the AS/HS tokens and is written `0640` (not
> world-readable), group-owned so Synapse can still read it via the bind mount.
> See [DEPLOYMENT.md → registration.yaml permissions](../../docs/DEPLOYMENT.md#registrationyaml-permissions-synapse-read-access)
> for when to override `matrix_threema_bridge_registration_group`.

## 4. Log in to the image registry on the server (private image)

```bash
ssh matrix.<your-domain> "docker login codeberg.org"   # then: docker pull <image>
```

## 5. Deploy

The Synapse side (registration mount + DB) is applied by MDAD; the bridge
itself by this playbook. Run from your MDAD checkout, against the same
inventory:

```bash
just install-all      # MDAD: Synapse picks up the registration, Postgres creates the DB
ansible-playbook -i inventory/hosts \
  /path/to/matrix-threema-bridge/deploy/ansible/threema-bridge.yml \
  --tags=setup-all,start
```

## 6. Verify

```bash
ssh matrix.<your-domain> "systemctl status matrix-threema-bridge --no-pager"
ssh matrix.<your-domain> "journalctl -u matrix-threema-bridge -n 50 --no-pager"
# Both Docker networks attached:
ssh matrix.<your-domain> "docker inspect matrix-threema-bridge \
  --format '{{json .NetworkSettings.Networks}}'"
# Health (from the homeserver network):
ssh matrix.<your-domain> "docker run --rm --network=matrix-homeserver curlimages/curl \
  -s http://matrix-threema-bridge:9000/health"
```

## 7. Pair Threema

Start a DM with `@threemabot:<your-domain>`, send `!threema pair`, then scan the QR
in Threema → Settings → Linked Devices.

## Variables

See `roles/matrix-threema-bridge/defaults/main.yml` for all variables and their
defaults. The most relevant overrides:

| Variable | Default | Purpose |
|---|---|---|
| `matrix_threema_bridge_enabled` | `true` | Toggle the bridge on/off |
| `matrix_threema_bridge_container_image` | `…:latest` | Pin a release tag |
| `matrix_threema_bridge_container_network` | `matrix_addons_homeserver_container_network` | Main (Synapse) network |
| `matrix_threema_bridge_container_additional_networks` | Postgres network (auto) | Extra networks attached after create |
| `matrix_threema_bridge_threema_environment` | `live` | `live` or `sandbox` |
| `matrix_threema_bridge_allowed_users` | `["@*:{{ matrix_domain }}"]` | Who may use the bridge (empty/unset = **deny all**, fail-closed) |
| `matrix_threema_bridge_registration_group` | `matrix_user_groupname` (matrix group) | Group that owns `registration.yaml` (`0640`); must be a group Synapse can read as |
