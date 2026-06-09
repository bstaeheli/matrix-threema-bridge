# Project Guidelines

## Project Mission

Build a headless, multi-user Matrix-Threema bridge that reuses the official Threema Desktop backend
for Threema-specific behavior. Do not reimplement Threema pairing, cryptography, transport,
secondary-device behavior, local Threema storage, or synchronization.

Read these documents before implementation work:

- `README.md`
- `ARCHITECTURE.md`

The roadmap is tracked as issues and milestones on
[Codeberg](https://codeberg.org/bstaeheli/matrix-threema-bridge/issues).

## Architecture Rules

- Implement the bridge as a headless TypeScript/Node.js app target, preferably `apps/bridge`.
- Do not run Electron headlessly.
- Do not automate the Threema Desktop UI with Playwright, Puppeteer, screenshots, or DOM control.
- Keep bridge code isolated from upstream Threema Desktop code.
- Prefer new files over changes to existing upstream files.
- If upstream Threema files must change, keep changes limited to small exports, adapter hooks, or build wiring.
- Keep all direct Threema Desktop internal API usage behind a bridge-owned adapter such as
  `ThreemaDesktopAdapter`.

## Multi-User and Puppeting Model

- Multi-user support is a core requirement, not a later feature.
- Model one Threema secondary-device session as one user login owned by one Matrix user.
- Route outgoing Matrix messages only through the owning Matrix user's Threema session.
- Never route one user's Matrix events through another user's Threema identity or profile.
- Use Matrix Application Service ghost users for Threema contacts.
- Matrix-side double puppeting is not implemented. It remains an optional future feature
  (tracked as a Codeberg issue); keep it possible, but the bridge must keep working without it.

## Storage and Database Rules

- Do not use per-user folders as the bridge metadata model.
- Per-login filesystem profile directories are only for opaque Threema Desktop profile/key-storage state.
- Store bridge metadata in a database abstraction.
- PostgreSQL must be supported as a first-class backend.
- SQLite may be supported for development and small single-user setups.
- Do not put SQLite-specific behavior in domain logic.
- Isolate database dialect differences in migrations, query builders, or database adapters.
- Include `owner_matrix_user_id` and `login_id` in user-specific mapping records.
- Use mautrix-inspired concepts:
  - `user_logins` for Matrix-owned Threema sessions.
  - `portals` for Matrix room to Threema conversation mappings.
  - `remote_users` for Threema contact ghost mappings.
  - `events` for Matrix/Threema message mappings.

## Schema Migrations (production-critical)

The bridge runs against live, persistent multi-user databases. Schema changes must never
reach a deployed database without a migration. This is a hard requirement, not a guideline.

- **Every schema change ships as a versioned, forward-only migration.** Adding/altering a
  table, column, index, or constraint requires a new migration step with a monotonically
  increasing version. Never edit an already-released migration.
- **`CREATE TABLE IF NOT EXISTS` is NOT a migration.** It is a no-op on an existing table, so
  a new column silently never lands on deployed databases. Do not add columns by editing the
  `IF NOT EXISTS` DDL in `apps/bridge/src/storage/schema.ts` and assuming it will apply.
- **Migrations run automatically on startup.** `migrate()` detects the database's current schema
  version (via the `schema_migrations` table), applies only the outstanding steps in order, and
  records the new version. A fresh database and an existing one must converge to the same schema
  with no manual SQL.
- **One migration runner, both dialects.** Migrations go through the `SqlExecutor` seam and
  must apply identically to PostgreSQL (first-class) and SQLite. Keep dialect differences out
  of domain logic. Wrap multi-statement migrations in a transaction where the dialect supports
  it, and make each step idempotent/safe to re-run.
- **No destructive change without an explicit, reviewed path.** Dropping or renaming a column
  or table, or narrowing a type, requires a deliberate migration that preserves or intentionally
  discards data — call it out in the change description. Never rely on data loss as the upgrade
  mechanism.
- **Test every migration.** A migration needs a test that starts from the prior schema, applies
  the step, and asserts the resulting schema/data — plus the fresh-install path. Both must be
  green before the change is considered done.

### How to add a migration

The versioned runner exists: `apps/bridge/src/storage/migrations.ts` (`MigrationRunner` + the
`MIGRATIONS` list), wired into `PostgresBridgeDatabase.migrate()` and `SqliteBridgeDatabase.migrate()`
through the `SqlExecutor` seam, with applied versions tracked in the `schema_migrations` table. To
evolve the schema:

1. **Append** a new entry to the `MIGRATIONS` array in `migrations.ts` with the next integer
   `version`, a short kebab-case `name`, and an `up(executor, dialect)` that issues its DDL/DML
   through the `executor`. Never edit migration #1 (`baseline-schema`) or any other released step.
2. Keep the SQL **dialect-neutral** (`?` placeholders, no SQLite- or Postgres-only syntax). If a step
   genuinely needs dialect-specific SQL, branch on the `dialect` argument inside `up` — never in
   domain logic.
3. Do **not** add columns by editing `schema.ts`'s `IF NOT EXISTS` DDL; that only affects fresh
   installs and silently skips existing databases. `schema.ts` is the baseline (v1) only.
4. For a destructive change (drop/rename/narrow), write the deliberate data-preserving (or
   intentionally discarding) step and call it out in the commit/PR description.
5. **Add tests** in `apps/bridge/test/migrations.test.ts`: prior-schema → apply → assert, plus the
   fresh-install path. Run `pnpm build:bridge` and `pnpm test:bridge` (both must be green).

The runner applies outstanding steps in order on startup inside per-step transactions, so a correctly
appended migration reaches every deployed database automatically on the next restart. Architecture
details: `ARCHITECTURE.md` → "Schema migrations".

## Current Capabilities

The MVP is complete and the project is past it. The "do not implement before the text MVP"
constraints are lifted. Implemented and verified end-to-end:

- Multi-user account provisioning and per-user Threema secondary-device pairing.
- Restart-safe per-user Threema sessions (auto-restore, reconnect, graceful shutdown).
- Matrix management commands: `pair`, `help`, `status`, `stop-pairing`, `unpair`, `repair-rooms`.
- 1:1 **and** group chats, both directions.
- **Media** messages both directions: images, video, audio, files (with captions).
- Reactions and read receipts, both directions.
- Backfill of messages missed while the bridge was offline.
- Configurable ghost display-name template.
- Persistent user, login, portal, ghost, and event mappings (PostgreSQL + SQLite).
- Production Docker image and a Forgejo CI pipeline.

Not yet implemented (see the [Codeberg issues and
milestones](https://codeberg.org/bstaeheli/matrix-threema-bridge/milestones) for the prioritized
roadmap): avatar sync, full group membership sync, quoted replies, message edits/deletes, typing
notifications, Matrix end-to-bridge encryption, Matrix-side double puppeting.

> Historical note: the project was bootstrapped through Go/No-Go gates G1–G9 (headless start,
> headless identity load, real pairing, restart persistence, multi-user isolation, AppService
> routing, real Threema↔Matrix text). All nine passed; the gate process is retired.

## Security Rules

- Never log Matrix access tokens.
- Never log Threema keys, database keys, key-storage passwords, or pairing secrets.
- Keep each Threema profile isolated per login.
- Validate Matrix event ownership before sending anything to Threema.
- Avoid broad catch-and-ignore error handling.
- Surface user-actionable failures in the management room.

## Development Environment

The bridge uses a VS Code devcontainer that bundles Synapse and PostgreSQL as sibling services.

- **Devcontainer config**: `.devcontainer/bridge-dev/` — select "Matrix-Threema Bridge Dev" in VS Code.
- **Upstream devcontainer** (`.devcontainer/`): do not modify it. It is used by Threema Desktop
  maintainers and must stay merge-compatible.
- **First-time setup**: run `dev/scripts/setup-dev.sh` from the host before opening the container.
- **PostgreSQL**: reachable at `postgres:5432` from inside the container, `localhost:5432` from host.
  User `bridge`, password `bridge_dev`, database `matrix_threema_bridge`.
- **Synapse**: reachable at `http://synapse:8008` from inside the container, `http://localhost:8008`
  from host. Admin user `@admin:localhost` / `dev-admin-password`.
- **Threema environment**: always `sandbox` during development (`TURBO_BUILD_ENVIRONMENT=sandbox`).
  Never use `live` against a test setup.
- **Real Threema pairing** requires a physical device with the Threema app. This cannot be emulated.
- **AppService registration**: after the first bridge start, run `dev/scripts/register-bridge.sh`
  to register the AppService with the local Synapse instance.
- **Database inspection**: use `docker compose exec postgres psql -U bridge -d matrix_threema_bridge`
  from the host. No psql installation in the devcontainer is required.
- **Config**: copy `dev/config/bridge.dev.yaml.example` to `dev/config/bridge.dev.yaml` and adjust.
  Never commit `bridge.dev.yaml` (it contains secrets).

## Licensing

Threema Desktop is AGPLv3. This project is AGPL-compatible. Preserve upstream license notices;
do not introduce incompatible dependencies.

