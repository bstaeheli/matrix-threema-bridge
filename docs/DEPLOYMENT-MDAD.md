# Deploying with matrix-docker-ansible-deploy (MDAD)

> Not using MDAD? See **[DEPLOYMENT.md](DEPLOYMENT.md)** for the standalone Docker
> Compose path that works with any homeserver.

## The MDAD fork (first-class bridge role)

This bridge is deployed on MDAD via a
[**fork with the bridge integrated as a first-class role**](https://github.com/bstaeheli/matrix-docker-ansible-deploy)
(`matrix-bridge-threema`). It behaves exactly like the built-in mautrix bridges:
appservice tokens and the database password are derived from your existing
`matrix_homeserver_generic_secret_key`, the Postgres database is created
automatically, the registration is mounted into Synapse automatically, and
double puppeting auto-wires to MDAD's `matrix-appservice-double-puppet` service.

Point your MDAD checkout at the fork, then update the playbook and its pinned Ansible roles:

```bash
git remote set-url origin https://github.com/bstaeheli/matrix-docker-ansible-deploy.git
just update   # without just: git pull, then install the roles from requirements.yml
```

Use the same commands if your checkout still points at the fork's old location on Codeberg: the
Codeberg fork no longer exists.

If your `vars.yml` still contains variables that start with `matrix_threema_bridge_`, rename them
after updating. The playbook stops and shows the command if you forget. See
[Renaming the variables of an existing installation](https://github.com/bstaeheli/matrix-docker-ansible-deploy/blob/master/docs/configuring-playbook-bridge-threema.md#renaming-the-variables-of-an-existing-installation).

Then your entire `vars.yml` configuration for the bridge is:

```yaml
matrix_bridge_threema_enabled: true

# Generate with: openssl rand -hex 32. Do NOT change it later — it encrypts the
# bridge's Threema identity keys.
matrix_bridge_threema_key_storage_password: "<key storage password>"
```

Deploy with a single `just install-all` (no separate playbook run). See the
fork's own documentation:
[docs/configuring-playbook-bridge-threema.md](https://github.com/bstaeheli/matrix-docker-ansible-deploy/blob/master/docs/configuring-playbook-bridge-threema.md)
for installation and usage, and the role's
[`defaults/main.yml`](https://github.com/bstaeheli/matrix-docker-ansible-deploy/blob/master/roles/custom/matrix-bridge-threema/defaults/main.yml)
for all variables.

> From bridge v0.7.0 on, the image is published at `ghcr.io/bstaeheli/matrix-threema-bridge`, and
> the fork's role pulls it from there by default. An override of
> `matrix_bridge_threema_container_image_registry_prefix` in your `vars.yml` is no longer needed.
> See the [upgrade note](DEPLOYMENT.md#upgrading-to-v070-or-later-new-image-location).

### Double puppeting

Double puppeting mirrors your own Threema-app messages/reactions/reads into Matrix under your real account
and auto-joins you into portals/spaces (instead of only inviting). It is off by default and every
piece of it is best-effort — leaving it disabled, or misconfiguring it, changes nothing about the
bridge's normal operation. See [FEATURES.md](FEATURES.md) and
[ARCHITECTURE.md](ARCHITECTURE.md#matrix-side-double-puppeting) for what it does and does not cover.

On the fork, double puppeting auto-enables whenever MDAD's shared
[`matrix-appservice-double-puppet`](https://github.com/bstaeheli/matrix-docker-ansible-deploy/blob/master/docs/configuring-playbook-appservice-double-puppet.md)
service is enabled — no bridge-specific configuration needed. Its registration already contains
`rate_limited: false`, which the bridge needs; do not override it. Disable the shared service in your
MDAD `vars.yml` to turn it off for every bridge, including this one.

### Pair Your Threema Account

Once the service is running, pairing and day-to-day usage are the same for every
deployment — see the **[User Guide](USER_GUIDE.md)** for the pairing walkthrough and
the full `!threema` command reference.

## Standalone Docker Compose

The [standalone Docker Compose setup](DEPLOYMENT.md) is for homeservers that are not managed by
MDAD. Do not use it on an MDAD host; use the fork above for that.
