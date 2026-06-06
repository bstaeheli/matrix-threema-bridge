import assert from "node:assert/strict";
import { test } from "node:test";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";

// ARC-05: the database backends expose an atomic transaction(fn) primitive. The PostgreSQL
// implementation pins one pool connection; the semantics (commit-on-success, rollback-on-throw,
// returns fn's value) are backend-agnostic and exercised here against SQLite so the test needs
// no live database. The Postgres pool path is covered by the BRIDGE_DB_URI-gated reconnect test.

async function openDatabaseWithTable(): Promise<SqliteBridgeDatabase> {
  const database = await SqliteBridgeDatabase.open(":memory:");
  await database.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  return database;
}

void test("transaction commits all statements on success and returns the callback value", async () => {
  const database = await openDatabaseWithTable();
  try {
    const inserted = await database.transaction(async (tx) => {
      await tx.run("INSERT INTO notes (id, body) VALUES (?, ?)", [1, "first"]);
      await tx.run("INSERT INTO notes (id, body) VALUES (?, ?)", [2, "second"]);
      return 2;
    });

    assert.equal(inserted, 2);
    assert.equal((await database.all("SELECT id FROM notes")).length, 2);
  } finally {
    database.close();
  }
});

void test("transaction rolls back every statement when the callback throws", async () => {
  const database = await openDatabaseWithTable();
  try {
    await database.run("INSERT INTO notes (id, body) VALUES (?, ?)", [1, "pre-existing"]);

    await assert.rejects(
      database.transaction(async (tx) => {
        await tx.run("INSERT INTO notes (id, body) VALUES (?, ?)", [2, "doomed"]);
        throw new Error("boom");
      }),
      /boom/
    );

    // The pre-existing row survives; the doomed insert is gone.
    assert.deepEqual(
      (await database.all<{ id: number }>("SELECT id FROM notes ORDER BY id")).map((row) => Number(row.id)),
      [1]
    );
  } finally {
    database.close();
  }
});

void test("transaction rolls back when a statement itself fails (constraint violation)", async () => {
  const database = await openDatabaseWithTable();
  try {
    await database.run("INSERT INTO notes (id, body) VALUES (?, ?)", [1, "original"]);

    await assert.rejects(
      database.transaction(async (tx) => {
        await tx.run("INSERT INTO notes (id, body) VALUES (?, ?)", [2, "ok-but-discarded"]);
        // Duplicate primary key -> the driver throws, the transaction must roll back.
        await tx.run("INSERT INTO notes (id, body) VALUES (?, ?)", [1, "conflict"]);
      })
    );

    assert.deepEqual(
      (await database.all<{ id: number }>("SELECT id FROM notes ORDER BY id")).map((row) => Number(row.id)),
      [1]
    );
  } finally {
    database.close();
  }
});
