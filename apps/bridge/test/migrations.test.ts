import assert from "node:assert/strict";
import { test } from "node:test";
import { MigrationRunner, executorTransaction, type Migration } from "../src/storage/migrations.js";
import { schemaStatementsFor } from "../src/storage/schema.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";
import type { SqlExecutor, SqlRow } from "../src/storage/sql.js";

const BASELINE_TABLES = ["user_logins", "remote_users", "portals", "events", "bridge_state"] as const;
const BASELINE_INDEXES = ["user_logins_owner_idx", "portals_matrix_room_id_idx"] as const;
/** Indexes introduced by the v2 `events-idempotency-indexes` migration. */
const V2_INDEXES = ["events_threema_dedup_idx", "events_matrix_dedup_idx"] as const;
/** Table introduced by the v3 `reactions-table` migration. */
const V3_TABLES = ["reactions"] as const;
/** Columns added to user_logins by the v4 `add-login-space-and-identity` migration. */
const V4_USER_LOGIN_COLUMNS = ["own_threema_identity", "space_room_id"] as const;
/** Column added to user_logins by the v5 `add-login-management-room` migration. */
const V5_USER_LOGIN_COLUMNS = ["management_room_id"] as const;
/** The full set of production migration versions currently expected after migrate(). */
const ALL_VERSIONS = [1, 2, 3, 4, 5, 6] as const;

async function columnNames(database: SqlExecutor, table: string): Promise<Set<string>> {
  const rows = await database.all<{ readonly name: string }>(`PRAGMA table_info(${table})`);
  return new Set(rows.map((row) => row.name));
}

async function tableNames(database: SqlExecutor): Promise<Set<string>> {
  const rows = await database.all<{ readonly name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
  return new Set(rows.map((row) => row.name));
}

async function indexNames(database: SqlExecutor): Promise<Set<string>> {
  const rows = await database.all<{ readonly name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'");
  return new Set(rows.map((row) => row.name));
}

async function appliedVersions(database: SqlExecutor): Promise<number[]> {
  const rows = await database.all<{ readonly version: number | bigint }>(
    "SELECT version FROM schema_migrations ORDER BY version"
  );
  return rows.map((row) => Number(row.version));
}

void test("fresh install applies the baseline schema and records version 1", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();

    const tables = await tableNames(database);
    for (const tableName of [...BASELINE_TABLES, ...V3_TABLES]) {
      assert.ok(tables.has(tableName), `expected table ${tableName} to exist`);
    }
    assert.ok(tables.has("schema_migrations"), "expected schema_migrations bookkeeping table");

    const indexes = await indexNames(database);
    for (const indexName of [...BASELINE_INDEXES, ...V2_INDEXES]) {
      assert.ok(indexes.has(indexName), `expected index ${indexName} to exist`);
    }

    assert.deepEqual(await appliedVersions(database), [...ALL_VERSIONS]);
  } finally {
    database.close();
  }
});

void test("re-running migrate() is an idempotent no-op", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    const firstRow = await database.get<{ readonly applied_at: string }>(
      "SELECT applied_at FROM schema_migrations WHERE version = 1"
    );

    await database.migrate();
    await database.migrate();

    assert.deepEqual(await appliedVersions(database), [...ALL_VERSIONS], "versions must not change on re-run");
    const secondRow = await database.get<{ readonly applied_at: string }>(
      "SELECT applied_at FROM schema_migrations WHERE version = 1"
    );
    assert.equal(secondRow?.applied_at, firstRow?.applied_at, "the recorded v1 row must not be rewritten on re-run");
  } finally {
    database.close();
  }
});

void test("adopts a pre-existing database created by the old IF NOT EXISTS path", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    // Simulate the pre-migration "loop all DDL" code: create the baseline tables directly
    // with no schema_migrations bookkeeping, then insert some real data.
    for (const statement of schemaStatementsFor("sqlite")) {
      await database.run(statement);
    }
    await database.run(
      "INSERT INTO user_logins (login_id, owner_matrix_user_id, status, profile_dir, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      [
        "login-1",
        "@alice:localhost",
        "paired",
        "/profiles/login-1",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z"
      ]
    );

    const tablesBefore = await tableNames(database);
    assert.ok(!tablesBefore.has("schema_migrations"), "precondition: not yet versioned");

    await database.migrate();

    assert.deepEqual(
      await appliedVersions(database),
      [...ALL_VERSIONS],
      "adopts existing DB and applies outstanding steps"
    );
    const surviving = await database.get<{ readonly status: string }>(
      "SELECT status FROM user_logins WHERE login_id = ?",
      ["login-1"]
    );
    assert.equal(surviving?.status, "paired", "adoption must not drop existing data");
  } finally {
    database.close();
  }
});

void test("applies an outstanding step in order on an already-baselined database", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    // Baseline first via the production runner.
    await database.migrate();
    assert.deepEqual(await appliedVersions(database), [...ALL_VERSIONS]);

    // A throwaway test-only migration injected via the runner's API — the production
    // MIGRATIONS list is untouched. Use a version above all production versions.
    const throwawayVersion = ALL_VERSIONS[ALL_VERSIONS.length - 1] + 1;
    const testMigrations: readonly Migration[] = [
      ...ALL_VERSIONS.map((version) => ({ version, name: "noop", up: () => Promise.resolve(undefined) })),
      {
        version: throwawayVersion,
        name: "add-throwaway-table",
        async up(executor) {
          await executor.run("CREATE TABLE throwaway (id INTEGER PRIMARY KEY)");
        }
      }
    ];

    // No transaction override: exercises the default executorTransaction seam (the same
    // BEGIN/COMMIT/ROLLBACK-over-the-connection path Postgres uses).
    const runner = new MigrationRunner({
      executor: database,
      dialect: "sqlite",
      migrations: testMigrations
    });
    await runner.run();

    assert.deepEqual(
      await appliedVersions(database),
      [...ALL_VERSIONS, throwawayVersion],
      "applies only the outstanding step"
    );
    const tables = await tableNames(database);
    assert.ok(tables.has("throwaway"), "expected the v2 table to exist");
  } finally {
    database.close();
  }
});

void test("rolls back and reports a failing step without recording its version", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();

    const brokenVersion = ALL_VERSIONS[ALL_VERSIONS.length - 1] + 1;
    const failing: readonly Migration[] = [
      ...ALL_VERSIONS.map((version) => ({ version, name: "noop", up: () => Promise.resolve(undefined) })),
      {
        version: brokenVersion,
        name: "broken-step",
        async up(executor) {
          await executor.run("CREATE TABLE half_applied (id INTEGER PRIMARY KEY)");
          await executor.run("THIS IS NOT VALID SQL");
        }
      }
    ];

    const runner = new MigrationRunner({
      executor: database,
      dialect: "sqlite",
      migrations: failing
    });

    await assert.rejects(runner.run(), (error: Error) => {
      assert.equal(error.name, "MigrationError");
      assert.match(error.message, /broken-step/);
      return true;
    });

    assert.deepEqual(await appliedVersions(database), [...ALL_VERSIONS], "failed step must not be recorded");
    const tables = await tableNames(database);
    assert.ok(!tables.has("half_applied"), "failed step must be rolled back");
  } finally {
    database.close();
  }
});

void test("rejects migration lists whose versions are not strictly increasing", () => {
  const stub: SqlExecutor = {
    run: () => Promise.resolve({ changes: 0 }),
    get: <Row extends SqlRow>() => Promise.resolve(undefined as Row | undefined),
    all: () => Promise.resolve([])
  };
  assert.throws(
    () =>
      new MigrationRunner({
        executor: stub,
        dialect: "sqlite",
        migrations: [
          { version: 1, name: "a", up: () => Promise.resolve(undefined) },
          { version: 1, name: "b", up: () => Promise.resolve(undefined) }
        ]
      }),
    /strictly increasing/
  );
});

void test("executorTransaction issues plain BEGIN/COMMIT/ROLLBACK through the executor seam", async () => {
  const issued: string[] = [];
  const recording: SqlExecutor = {
    run: (sql) => {
      issued.push(sql);
      return Promise.resolve({ changes: 0 });
    },
    get: <Row extends SqlRow>() => Promise.resolve(undefined as Row | undefined),
    all: () => Promise.resolve([])
  };

  const transaction = executorTransaction(recording);
  await transaction.begin();
  await transaction.commit();
  await transaction.rollback();

  assert.deepEqual(issued, ["BEGIN", "COMMIT", "ROLLBACK"]);
});

async function insertEventRow(
  database: SqlExecutor,
  row: {
    eventId: string;
    owner: string;
    login: string;
    threemaMessageId?: string;
    matrixEventId?: string;
    direction: string;
    timestamp: string;
  }
): Promise<void> {
  await database.run(
    "INSERT INTO events (event_id, owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      row.eventId,
      row.owner,
      row.login,
      row.threemaMessageId ?? null,
      row.matrixEventId ?? null,
      row.direction,
      row.timestamp
    ]
  );
}

void test("v2 creates both partial dedup indexes", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    const indexes = await indexNames(database);
    for (const indexName of V2_INDEXES) {
      assert.ok(indexes.has(indexName), `expected index ${indexName} to exist after v2`);
    }
  } finally {
    database.close();
  }
});

void test("v4 adds the space + identity columns to user_logins", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    const columns = await columnNames(database, "user_logins");
    for (const column of V4_USER_LOGIN_COLUMNS) {
      assert.ok(columns.has(column), `expected user_logins.${column} to exist after v4`);
    }
  } finally {
    database.close();
  }
});

void test("v4 adopts a pre-v4 database and preserves existing login rows", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    // Pre-v4 shape: baseline user_logins (no space/identity columns), with a real row.
    for (const statement of schemaStatementsFor("sqlite")) {
      await database.run(statement);
    }
    await database.run(
      "INSERT INTO user_logins (login_id, owner_matrix_user_id, status, profile_dir, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      [
        "login-1",
        "@alice:localhost",
        "paired",
        "/profiles/login-1",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z"
      ]
    );

    await database.migrate();

    const columns = await columnNames(database, "user_logins");
    for (const column of V4_USER_LOGIN_COLUMNS) {
      assert.ok(columns.has(column), `expected user_logins.${column} after adopting + migrating to v4`);
    }
    const row = await database.get<{ readonly status: string; readonly space_room_id: string | null }>(
      "SELECT status, space_room_id FROM user_logins WHERE login_id = ?",
      ["login-1"]
    );
    assert.equal(row?.status, "paired", "existing row must survive the v4 migration");
    assert.equal(row?.space_room_id, null, "new column defaults to NULL for pre-existing rows");
  } finally {
    database.close();
  }
});

void test("v5 adds the management_room_id column to user_logins", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    const columns = await columnNames(database, "user_logins");
    for (const column of V5_USER_LOGIN_COLUMNS) {
      assert.ok(columns.has(column), `expected user_logins.${column} to exist after v5`);
    }
  } finally {
    database.close();
  }
});

void test("v2 removes pre-existing duplicate rows, keeping the MIN(event_id) survivor", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    // Pre-migration shape: baseline tables only, no dedup indexes yet.
    for (const statement of schemaStatementsFor("sqlite")) {
      await database.run(statement);
    }
    // Two rows that collide on the threema dedup key (same owner/login/threema_message_id/direction).
    await insertEventRow(database, {
      eventId: "evt-b",
      owner: "@alice:localhost",
      login: "login-1",
      threemaMessageId: "tmid-1",
      direction: "threema-to-matrix",
      timestamp: "2026-01-01T00:00:01.000Z"
    });
    await insertEventRow(database, {
      eventId: "evt-a",
      owner: "@alice:localhost",
      login: "login-1",
      threemaMessageId: "tmid-1",
      direction: "threema-to-matrix",
      timestamp: "2026-01-01T00:00:02.000Z"
    });
    // A non-colliding row that must survive untouched.
    await insertEventRow(database, {
      eventId: "evt-keep",
      owner: "@bob:localhost",
      login: "login-2",
      threemaMessageId: "tmid-1",
      direction: "threema-to-matrix",
      timestamp: "2026-01-01T00:00:03.000Z"
    });

    await database.migrate();

    const remaining = await database.all<{ readonly event_id: string }>(
      "SELECT event_id FROM events ORDER BY event_id"
    );
    assert.deepEqual(
      remaining.map((r) => r.event_id),
      ["evt-a", "evt-keep"],
      "only the MIN(event_id) survivor and the non-colliding row remain"
    );
  } finally {
    database.close();
  }
});

void test("after v2 a duplicate INSERT OR IGNORE is ignored without throwing", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    await insertEventRow(database, {
      eventId: "evt-1",
      owner: "@alice:localhost",
      login: "login-1",
      threemaMessageId: "tmid-1",
      direction: "threema-to-matrix",
      timestamp: "2026-01-01T00:00:01.000Z"
    });

    // Same logical key, different event_id: the partial unique index must reject it, and
    // INSERT OR IGNORE must swallow the conflict (0 changes, no throw).
    const result = await database.run(
      "INSERT OR IGNORE INTO events (event_id, owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["evt-2", "@alice:localhost", "login-1", "tmid-1", null, "threema-to-matrix", "2026-01-01T00:00:02.000Z"]
    );
    assert.equal(result.changes, 0, "duplicate insert is ignored");

    const count = await database.get<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM events");
    assert.equal(Number(count?.cnt), 1, "only the original row remains");
  } finally {
    database.close();
  }
});
