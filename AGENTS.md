# Project Guidelines

## Project Mission

Build a headless, multi-user Matrix-Threema bridge that reuses the official Threema Desktop backend
for Threema-specific behavior. Do not reimplement Threema pairing, cryptography, transport,
secondary-device behavior, local Threema storage, or synchronization.

Read these documents before implementation work:

- `README.md`
- `docs/ARCHITECTURE.md`
- `docs/DEVELOPMENT.md`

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
- Matrix-side double puppeting (#26) is implemented and opt-in (`double_puppet.enabled`, off by
  default) via `DoublePuppetService`. It mirrors the owner's own Threema-side reactions/reads/
  messages (create only; edits/deletes are a separate follow-up) and auto-joins the owner into
  portals/spaces. The bridge must keep working identically when it is disabled or the
  double-puppet appservice is absent/misconfigured — every double-puppet call is best-effort and
  degrades to single-puppet behavior on any failure. Never log double-puppet access tokens.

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
details: `docs/ARCHITECTURE.md` → "Schema migrations".

## Current Capabilities

The MVP is complete and the project is past it. The "do not implement before the text MVP"
constraints are lifted. The canonical list of implemented features and not-yet-implemented items
is in [`README.md`](README.md) ("Features"); the prioritized roadmap lives in the [Codeberg
issues and milestones](https://codeberg.org/bstaeheli/matrix-threema-bridge/milestones).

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
Setup, dev services/credentials, and commands: [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).
Hard rules:

- **Upstream devcontainer** (`.devcontainer/`): do not modify it. It is used by Threema Desktop
  maintainers and must stay merge-compatible. The bridge devcontainer is `.devcontainer/bridge-dev/`.
- **Threema environment**: prefer `sandbox` (`TURBO_BUILD_ENVIRONMENT=sandbox`) when sandbox app
  builds are available. Normal Threema apps only pair against `live`, so dev/test setups may use
  `threema.environment: live` only with dedicated test identities (separate Threema IDs). Never pair a
  personal or production identity to a dev/test setup.
- Never commit `dev/config/bridge.dev.yaml` (it contains secrets).

## Agent skills

### Issue tracker

Issues live on Codeberg (Forgejo), accessed via the Forgejo MCP server. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary, one label per triage role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Licensing

Threema Desktop is AGPLv3. This project is AGPL-compatible. Preserve upstream license notices;
do not introduce incompatible dependencies.

