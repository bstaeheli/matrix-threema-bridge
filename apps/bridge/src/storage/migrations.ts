import { schemaStatementsFor, type DatabaseDialect } from "./schema.js";
import { toIsoTimestamp, type SqlExecutor } from "./sql.js";

/**
 * A single forward-only schema migration.
 *
 * Each migration carries a monotonically increasing {@link version}, a human-readable
 * {@link name}, and an {@link up} routine that issues its statements through the
 * dialect-neutral {@link SqlExecutor} seam. Migrations are never edited once released;
 * schema evolution always appends a new step with a higher version (see the
 * "Schema Migrations" section in `AGENTS.md`).
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  up(executor: SqlExecutor, dialect: DatabaseDialect): Promise<void>;
}

/**
 * Transactional execution boundary for a single migration step.
 *
 * Both backends apply migrations over a single connection, so wrapping the step's
 * statements plus the version-record INSERT in one transaction guarantees we never
 * leave a half-applied step with (or without) a recorded version:
 *
 * - SQLite (`node:sqlite` `DatabaseSync`) runs `BEGIN`/`COMMIT`/`ROLLBACK` on its one handle.
 * - PostgreSQL now runs on a `pg.Pool` (ARC-05 resolved): because successive pool queries may
 *   land on different connections, `PostgresBridgeDatabase.migrate()` checks out a single
 *   client and injects a {@link MigrationTransaction} plus an executor that both run on *that*
 *   pinned connection, so the step's statements and its `BEGIN`/`COMMIT`/`ROLLBACK` stay
 *   together. The default {@link executorTransaction} below is therefore only safe for a
 *   single-connection backend (SQLite); pooled backends must inject a pinned transaction.
 */
export interface MigrationTransaction {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Default transaction boundary that issues plain SQL through the executor. Works for both
 * dialects given the single-connection model described on {@link MigrationTransaction}.
 */
export function executorTransaction(executor: SqlExecutor): MigrationTransaction {
  return {
    begin: async () => {
      await executor.run("BEGIN");
    },
    commit: async () => {
      await executor.run("COMMIT");
    },
    rollback: async () => {
      await executor.run("ROLLBACK");
    }
  };
}

const SCHEMA_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`;

/**
 * The ordered, forward-only list of production migrations.
 *
 * Migration #1 is the baseline schema. It is intentionally the exact set of
 * `CREATE TABLE/INDEX IF NOT EXISTS` statements that the pre-migration code applied via
 * `schemaStatementsFor()`. Keeping every v1 statement `IF NOT EXISTS` makes *baseline
 * adoption* non-destructive: a database created by the old "loop all DDL" code already has
 * these tables but an empty `schema_migrations`. Re-running v1 against it is a no-op (the
 * tables already exist), after which we record version 1 to adopt that existing database
 * into the versioned scheme. A fresh database runs the same statements to create everything
 * and likewise records version 1, so both paths converge to an identical, version-1 schema.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "baseline-schema",
    async up(executor, dialect) {
      for (const statement of schemaStatementsFor(dialect)) {
        await executor.run(statement);
      }
    }
  },
  {
    version: 2,
    name: "events-idempotency-indexes",
    async up(executor) {
      // Dedup already-populated databases first so the partial unique indexes below can be
      // created without violating uniqueness. The surviving row per logical key is the one
      // with the smallest event_id.
      await executor.run(
        `DELETE FROM events
         WHERE threema_message_id IS NOT NULL
           AND event_id NOT IN (
             SELECT MIN(event_id) FROM events
             WHERE threema_message_id IS NOT NULL
             GROUP BY owner_matrix_user_id, login_id, threema_message_id, direction
           )`
      );
      await executor.run(
        `DELETE FROM events
         WHERE matrix_event_id IS NOT NULL
           AND event_id NOT IN (
             SELECT MIN(event_id) FROM events
             WHERE matrix_event_id IS NOT NULL
             GROUP BY owner_matrix_user_id, login_id, matrix_event_id, direction
           )`
      );
      await executor.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS events_threema_dedup_idx
         ON events (owner_matrix_user_id, login_id, threema_message_id, direction)
         WHERE threema_message_id IS NOT NULL`
      );
      await executor.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS events_matrix_dedup_idx
         ON events (owner_matrix_user_id, login_id, matrix_event_id, direction)
         WHERE matrix_event_id IS NOT NULL`
      );
    }
  },
  {
    version: 3,
    name: "reactions-table",
    async up(executor) {
      // Maps Threema message reactions to their Matrix counterpart for both directions, and
      // dedups across observer re-fires / restart. Unique per (owner, login, target message,
      // reactor identity, emoji): the same person cannot apply the same emoji twice.
      await executor.run(
        `CREATE TABLE IF NOT EXISTS reactions (
          id TEXT PRIMARY KEY,
          owner_matrix_user_id TEXT NOT NULL,
          login_id TEXT NOT NULL,
          target_threema_message_id TEXT NOT NULL,
          sender_identity TEXT NOT NULL,
          emoji TEXT NOT NULL,
          direction TEXT NOT NULL,
          matrix_reaction_event_id TEXT,
          timestamp TEXT NOT NULL
        )`
      );
      await executor.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS reactions_content_idx
         ON reactions (owner_matrix_user_id, login_id, target_threema_message_id, sender_identity, emoji)`
      );
      await executor.run(
        `CREATE INDEX IF NOT EXISTS reactions_matrix_event_idx
         ON reactions (owner_matrix_user_id, login_id, matrix_reaction_event_id)
         WHERE matrix_reaction_event_id IS NOT NULL`
      );
    }
  },
  {
    version: 4,
    name: "add-login-space-and-identity",
    async up(executor) {
      // Personal Matrix space per login (#27): persist the login's own Threema ID (resolved at
      // session load, used to name the space "Threema (XXXXXXXX)") and the space's Matrix room ID
      // (so the space is reused/repaired across restarts). Separate ALTER statements — SQLite only
      // adds one column per ALTER TABLE.
      await executor.run(`ALTER TABLE user_logins ADD COLUMN own_threema_identity TEXT`);
      await executor.run(`ALTER TABLE user_logins ADD COLUMN space_room_id TEXT`);
    }
  },
  {
    version: 5,
    name: "add-login-management-room",
    async up(executor) {
      // Bridge-provisioned management room per login (#43): persist the Matrix room ID of the
      // unencrypted management/admin room the bridge creates for each owner, so it is reused and
      // re-filed into the personal space across restarts instead of being recreated.
      await executor.run(`ALTER TABLE user_logins ADD COLUMN management_room_id TEXT`);
    }
  },
  {
    version: 6,
    name: "contact-changes-table",
    async up(executor) {
      // Reactions, edits and deletions by contacts that are not in Matrix yet (#169), so that they survive a
      // restart. The new text of an edit is not stored.
      await executor.run(
        `CREATE TABLE IF NOT EXISTS contact_changes (
          change_id TEXT PRIMARY KEY,
          owner_matrix_user_id TEXT NOT NULL,
          login_id TEXT NOT NULL,
          threema_conversation_id TEXT NOT NULL,
          threema_message_id TEXT NOT NULL,
          sender_identity TEXT NOT NULL,
          kind TEXT NOT NULL,
          emoji TEXT,
          created_at TEXT NOT NULL
        )`
      );
      await executor.run(
        `CREATE INDEX IF NOT EXISTS contact_changes_login_idx
         ON contact_changes (owner_matrix_user_id, login_id, created_at)`
      );
    }
  }
];

/**
 * Forward-only migration runner shared by every database backend.
 *
 * On {@link run} it ensures the `schema_migrations` bookkeeping table exists, reads the
 * current version, then applies every outstanding migration in ascending order — each one
 * wrapped in its own transaction together with its version-record INSERT.
 */
export class MigrationRunner {
  readonly #executor: SqlExecutor;
  readonly #dialect: DatabaseDialect;
  readonly #migrations: readonly Migration[];
  readonly #transaction: MigrationTransaction;
  readonly #now: () => Date;

  public constructor(options: {
    readonly executor: SqlExecutor;
    readonly dialect: DatabaseDialect;
    /** Override the migration list for testing. Defaults to the production {@link MIGRATIONS}. */
    readonly migrations?: readonly Migration[];
    /** Override the transaction boundary. Defaults to {@link executorTransaction}. */
    readonly transaction?: MigrationTransaction;
    readonly now?: () => Date;
  }) {
    this.#executor = options.executor;
    this.#dialect = options.dialect;
    this.#migrations = options.migrations ?? MIGRATIONS;
    this.#transaction = options.transaction ?? executorTransaction(options.executor);
    this.#now = options.now ?? (() => new Date());

    assertStrictlyIncreasingVersions(this.#migrations);
  }

  public async run(): Promise<void> {
    await this.#executor.run(SCHEMA_MIGRATIONS_TABLE);

    const currentVersion = await this.#currentVersion();

    for (const migration of this.#migrations) {
      if (migration.version <= currentVersion) {
        continue;
      }
      await this.#applyStep(migration);
    }
  }

  async #currentVersion(): Promise<number> {
    const row = await this.#executor.get<{ readonly version: number | bigint | null }>(
      "SELECT MAX(version) AS version FROM schema_migrations"
    );
    const value = row?.version;
    if (value === null || value === undefined) {
      return 0;
    }
    return Number(value);
  }

  async #applyStep(migration: Migration): Promise<void> {
    await this.#transaction.begin();
    try {
      await migration.up(this.#executor, this.#dialect);
      await this.#executor.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
        migration.version,
        toIsoTimestamp(this.#now())
      ]);
      await this.#transaction.commit();
    } catch (error) {
      await this.#transaction.rollback();
      throw new MigrationError(migration, { cause: error });
    }
  }
}

export class MigrationError extends Error {
  public readonly version: number;
  public readonly migrationName: string;

  public constructor(migration: Migration, options?: { readonly cause?: unknown }) {
    super(`Migration ${migration.version} (${migration.name}) failed`, options);
    this.name = "MigrationError";
    this.version = migration.version;
    this.migrationName = migration.name;
  }
}

function assertStrictlyIncreasingVersions(migrations: readonly Migration[]): void {
  let previous = 0;
  for (const migration of migrations) {
    if (migration.version <= previous) {
      throw new Error(`Migrations must have strictly increasing versions; got ${migration.version} after ${previous}`);
    }
    previous = migration.version;
  }
}
