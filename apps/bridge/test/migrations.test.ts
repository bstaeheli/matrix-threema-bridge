import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MigrationRunner,
  executorTransaction,
  type Migration
} from "../src/storage/migrations.js";
import { schemaStatementsFor } from "../src/storage/schema.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";
import type { SqlExecutor, SqlRow } from "../src/storage/sql.js";

const BASELINE_TABLES = ["user_logins", "remote_users", "portals", "events", "bridge_state"] as const;
const BASELINE_INDEXES = ["user_logins_owner_idx", "portals_matrix_room_id_idx"] as const;

async function tableNames(database: SqlExecutor): Promise<Set<string>> {
  const rows = await database.all<{ readonly name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  );
  return new Set(rows.map((row) => row.name));
}

async function indexNames(database: SqlExecutor): Promise<Set<string>> {
  const rows = await database.all<{ readonly name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index'"
  );
  return new Set(rows.map((row) => row.name));
}

async function appliedVersions(database: SqlExecutor): Promise<number[]> {
  const rows = await database.all<{ readonly version: number | bigint }>(
    "SELECT version FROM schema_migrations ORDER BY version"
  );
  return rows.map((row) => Number(row.version));
}

test("fresh install applies the baseline schema and records version 1", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();

    const tables = await tableNames(database);
    for (const tableName of BASELINE_TABLES) {
      assert.ok(tables.has(tableName), `expected table ${tableName} to exist`);
    }
    assert.ok(tables.has("schema_migrations"), "expected schema_migrations bookkeeping table");

    const indexes = await indexNames(database);
    for (const indexName of BASELINE_INDEXES) {
      assert.ok(indexes.has(indexName), `expected index ${indexName} to exist`);
    }

    assert.deepEqual(await appliedVersions(database), [1]);
  } finally {
    database.close();
  }
});

test("re-running migrate() is an idempotent no-op", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();
    const firstRow = await database.get<{ readonly applied_at: string }>(
      "SELECT applied_at FROM schema_migrations WHERE version = 1"
    );

    await database.migrate();
    await database.migrate();

    assert.deepEqual(await appliedVersions(database), [1], "version must not change on re-run");
    const secondRow = await database.get<{ readonly applied_at: string }>(
      "SELECT applied_at FROM schema_migrations WHERE version = 1"
    );
    assert.equal(
      secondRow?.applied_at,
      firstRow?.applied_at,
      "the recorded v1 row must not be rewritten on re-run"
    );
  } finally {
    database.close();
  }
});

test("adopts a pre-existing database created by the old IF NOT EXISTS path", async () => {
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
      ["login-1", "@alice:localhost", "paired", "/profiles/login-1", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]
    );

    const tablesBefore = await tableNames(database);
    assert.ok(!tablesBefore.has("schema_migrations"), "precondition: not yet versioned");

    await database.migrate();

    assert.deepEqual(await appliedVersions(database), [1], "adopts existing DB to version 1");
    const surviving = await database.get<{ readonly status: string }>(
      "SELECT status FROM user_logins WHERE login_id = ?",
      ["login-1"]
    );
    assert.equal(surviving?.status, "paired", "adoption must not drop existing data");
  } finally {
    database.close();
  }
});

test("applies an outstanding step in order on an already-baselined database", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    // Baseline first via the production runner.
    await database.migrate();
    assert.deepEqual(await appliedVersions(database), [1]);

    // A throwaway test-only migration injected via the runner's API — the production
    // MIGRATIONS list is untouched.
    const testMigrations: readonly Migration[] = [
      { version: 1, name: "baseline-schema", up: async () => undefined },
      {
        version: 2,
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

    assert.deepEqual(await appliedVersions(database), [1, 2], "applies only the outstanding step");
    const tables = await tableNames(database);
    assert.ok(tables.has("throwaway"), "expected the v2 table to exist");
  } finally {
    database.close();
  }
});

test("rolls back and reports a failing step without recording its version", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  try {
    await database.migrate();

    const failing: readonly Migration[] = [
      { version: 1, name: "baseline-schema", up: async () => undefined },
      {
        version: 2,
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

    assert.deepEqual(await appliedVersions(database), [1], "failed step must not be recorded");
    const tables = await tableNames(database);
    assert.ok(!tables.has("half_applied"), "failed step must be rolled back");
  } finally {
    database.close();
  }
});

test("rejects migration lists whose versions are not strictly increasing", () => {
  const stub: SqlExecutor = {
    run: async () => undefined,
    get: async <Row extends SqlRow>() => undefined as Row | undefined,
    all: async () => []
  };
  assert.throws(
    () =>
      new MigrationRunner({
        executor: stub,
        dialect: "sqlite",
        migrations: [
          { version: 1, name: "a", up: async () => undefined },
          { version: 1, name: "b", up: async () => undefined }
        ]
      }),
    /strictly increasing/
  );
});

test("executorTransaction issues plain BEGIN/COMMIT/ROLLBACK through the executor seam", async () => {
  const issued: string[] = [];
  const recording: SqlExecutor = {
    run: async (sql) => {
      issued.push(sql);
    },
    get: async <Row extends SqlRow>() => undefined as Row | undefined,
    all: async () => []
  };

  const transaction = executorTransaction(recording);
  await transaction.begin();
  await transaction.commit();
  await transaction.rollback();

  assert.deepEqual(issued, ["BEGIN", "COMMIT", "ROLLBACK"]);
});
