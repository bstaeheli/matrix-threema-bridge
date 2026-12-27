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

Point your MDAD checkout at the fork:

```bash
git remote set-url origin https://github.com/bstaeheli/matrix-docker-ansible-deploy.git
git pull
```

Then your entire `vars.yml` configuration for the bridge is:

```yaml
matrix_threema_bridge_enabled: true

# Generate with: openssl rand -hex 32. Do NOT change it later — it encrypts the
# bridge's Threema identity keys.
matrix_threema_bridge_key_storage_password: "<key storage password>"
```

Deploy with a single `just install-all` (no separate playbook run). See the
fork's own documentation:
[docs/configuring-playbook-bridge-threema.md](https://github.com/bstaeheli/matrix-docker-ansible-deploy/blob/master/docs/configuring-playbook-bridge-threema.md)
for the full variable reference, verification steps, and troubleshooting.

> From bridge v0.7.0 on, the image is published at `ghcr.io/bstaeheli/matrix-threema-bridge`, and
> the fork's role pulls it from there by default. If your checkout still points at Codeberg,
> switch its `origin` as shown above. See the
> [upgrade note](DEPLOYMENT.md#upgrading-to-v070-or-later-new-image-location).

### Double puppeting

Double puppeting mirrors your own Threema-app reactions/reads into Matrix under your real account
and auto-joins you into portals/spaces (instead of only inviting). It is off by default and every
piece of it is best-effort — leaving it disabled, or misconfiguring it, changes nothing about the
bridge's normal operation. See [FEATURES.md](FEATURES.md) and
[ARCHITECTURE.md](ARCHITECTURE.md#matrix-side-double-puppeting) for what it does and does not cover.

On the fork, double puppeting auto-enables whenever MDAD's shared
[`matrix-appservice-double-puppet`](https://github.com/Sorunome/matrix-appservice-double-puppet)
service is enabled — no bridge-specific configuration needed. Disable the shared service in your
MDAD `vars.yml` to turn it off for every bridge, including this one.

### Pair Your Threema Account

Once the service is running, pairing and day-to-day usage are the same for every
deployment — see the **[User Guide](USER_GUIDE.md)** for the pairing walkthrough and
the full `!threema` command reference.

## Standalone Docker Compose (testing only)

For local testing without Ansible, [`docker-compose.production.yml`](../docker-compose.production.yml)
runs the bridge plus a dedicated Postgres. It is meant for development/testing,
not for integration with an MDAD host — use the fork above for that. See the
comments in that file for usage.
