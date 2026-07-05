# Ansible deployment (matrix-docker-ansible-deploy)

> ⚠️ **Deprecated.** The recommended way to deploy this bridge on MDAD is the
> [MDAD fork with the bridge integrated as a first-class role](https://codeberg.org/bstaeheli/matrix-docker-ansible-deploy)
> (`matrix-bridge-threema`): tokens, database, Synapse registration and double
> puppeting are wired automatically, and a single `just install-all` deploys
> everything — see [docs/DEPLOYMENT-MDAD.md](../../docs/DEPLOYMENT-MDAD.md).
> This standalone role remains functional but no longer receives feature work.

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

**The full step-by-step deployment guide — obtaining the image, secrets,
`vars.yml`, deploying, verifying, pairing, and troubleshooting — is
[`docs/DEPLOYMENT-MDAD.md`](../../docs/DEPLOYMENT-MDAD.md).** This README only
documents the role itself.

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
| `matrix_threema_bridge_registration_group` | `matrix_user_groupname` (matrix group) | Group that owns `registration.yaml` (`0640`); must be a group Synapse can read as — see [DEPLOYMENT-MDAD.md → registration.yaml permissions](../../docs/DEPLOYMENT-MDAD.md#registrationyaml-permissions-synapse-read-access) |
