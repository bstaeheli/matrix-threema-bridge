import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PostgresBridgeDatabase } from "../src/storage/PostgresBridgeDatabase.js";
import { SqlBridgeEventStore } from "../src/storage/SqlBridgeEventStore.js";
import { SqlContactChangeStore, type ContactChange } from "../src/storage/SqlContactChangeStore.js";
import { SqlPortalStore } from "../src/storage/SqlPortalStore.js";
import { SqlRemoteUserStore } from "../src/storage/SqlRemoteUserStore.js";
import { SqlUserLoginStore } from "../src/storage/SqlUserLoginStore.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";
import type { DatabaseDialect } from "../src/storage/schema.js";
import type { SqlExecutor } from "../src/storage/sql.js";
import { DuplicateUserLoginError, UserLoginNotFoundError, createLoginId } from "../src/storage/user-logins.js";

interface PersistentTestDatabase extends SqlExecutor {
  migrate(): Promise<void>;
  close(): void | Promise<void>;
}

void test("persists bridge mapping stores across SQLite database reopen", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "matrix-threema-bridge-storage-"));
  const databasePath = path.join(tempDir, "bridge.sqlite");
  const profileRoot = path.join(tempDir, "profiles");

  try {
    await exercisePersistentMappingStores({
      profileRoot,
      dialect: "sqlite",
      openDatabase: () => SqliteBridgeDatabase.open(databasePath)
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

void test(
  "persists bridge mapping stores across PostgreSQL reconnect",
  { skip: process.env.BRIDGE_DB_URI === undefined ? "BRIDGE_DB_URI is not configured" : false },
  async () => {
    const connectionString = process.env.BRIDGE_DB_URI;
    assert.ok(connectionString);
    const schema = `bridge_test_${randomUUID().replaceAll("-", "")}`;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "matrix-threema-bridge-pg-storage-"));

    try {
      await exercisePersistentMappingStores({
        profileRoot: path.join(tempDir, "profiles"),
        dialect: "postgres",
        openDatabase: () => PostgresBridgeDatabase.connect({ connectionString, schema })
      });
      await exerciseContactChanges(() => PostgresBridgeDatabase.connect({ connectionString, schema }));
    } finally {
      const cleanupDatabase = await PostgresBridgeDatabase.connect({ connectionString });
      await cleanupDatabase.run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await cleanupDatabase.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  }
);

void test("SQLite database keeps the changes by contacts that are not in Matrix yet", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "matrix-threema-bridge-changes-"));
  try {
    await exerciseContactChanges(() => SqliteBridgeDatabase.open(path.join(tempDir, "bridge.sqlite")));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

/** A new database, and one of v0.7.4 (schema version 5) with data. */
async function exerciseContactChanges(openDatabase: () => Promise<PersistentTestDatabase>): Promise<void> {
  const base = { ownerMatrixUserId: "@alice:localhost", loginId: "login-1", threemaMessageId: "18446744073709551615" };
  const newer: ContactChange = {
    ...base,
    changeId: "a",
    threemaConversationId: "group-ECHOECHO-0011223344556677",
    senderIdentity: "ECHOECHO",
    kind: "apply",
    emoji: "👩‍🚀",
    createdAt: new Date("2026-12-30T10:00:00.001Z")
  };
  const older: ContactChange = {
    ...newer,
    changeId: "b",
    kind: "delete",
    emoji: undefined,
    createdAt: new Date("2026-12-30T10:00:00.000Z")
  };
  let database = await openDatabase();
  await database.migrate();
  for (const from of ["a new database", "version 5"]) {
    if (from === "version 5") {
      await database.run("DROP TABLE contact_changes");
      await database.run("DELETE FROM schema_migrations WHERE version = 6");
      await new SqlPortalStore({ executor: database }).createPortal({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "login-1",
        threemaConversationId: "contact-ECHOECHO",
        matrixRoomId: "!before-v6:localhost",
        conversationType: "direct"
      });
      await database.migrate();
      const portal = await new SqlPortalStore({ executor: database }).getPortalByMatrixRoomId("!before-v6:localhost");
      assert.equal(portal?.loginId, "login-1", "the data is still there");
    }
    const store = new SqlContactChangeStore({ executor: database });
    await store.add(newer);
    await store.add(older);
    await store.add({ ...older, changeId: "c", loginId: "login-2" });
    await database.close();

    database = await openDatabase();
    await database.migrate();
    const reopened = new SqlContactChangeStore({ executor: database });
    assert.deepEqual(await reopened.list("@alice:localhost", "login-1"), [older, newer], from);
    await reopened.delete("b");
    assert.deepEqual(await reopened.list("@alice:localhost", "login-1"), [newer]);
    assert.deepEqual(await reopened.list("@bob:localhost", "login-1"), []);
  }
  await database.close();
}

void test("SQL user login store preserves explicit duplicate and missing-login errors", async () => {
  const database = await SqliteBridgeDatabase.open(":memory:");
  await database.migrate();
  const store = new SqlUserLoginStore({ executor: database, profileRoot: "profiles" });
  const loginId = createLoginId("@alice:localhost");

  await store.createUserLogin({ ownerMatrixUserId: "@alice:localhost" });

  await assert.rejects(
    store.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId }),
    DuplicateUserLoginError
  );
  await assert.rejects(store.updateUserLoginStatus("missing", "paired"), UserLoginNotFoundError);
  database.close();
});

async function exercisePersistentMappingStores(options: {
  readonly profileRoot: string;
  readonly dialect: DatabaseDialect;
  readonly openDatabase: () => Promise<PersistentTestDatabase>;
}): Promise<void> {
  let currentTime = new Date("2026-05-30T10:00:00.000Z");
  const firstDatabase = await options.openDatabase();
  await firstDatabase.migrate();

  const firstLogins = new SqlUserLoginStore({
    executor: firstDatabase,
    profileRoot: options.profileRoot,
    now: () => currentTime
  });
  const firstRemoteUsers = new SqlRemoteUserStore({
    executor: firstDatabase,
    homeserverDomain: "localhost",
    now: () => currentTime
  });
  const firstPortals = new SqlPortalStore({ executor: firstDatabase, now: () => currentTime });
  const firstEvents = new SqlBridgeEventStore({
    executor: firstDatabase,
    dialect: options.dialect,
    now: () => currentTime
  });

  const alice = await firstLogins.createUserLogin({ ownerMatrixUserId: "@alice:localhost" });
  currentTime = new Date("2026-05-30T10:01:00.000Z");
  const pairedAlice = await firstLogins.updateUserLoginStatus(alice.loginId, "paired");
  const remoteUser = await firstRemoteUsers.upsertRemoteUser({
    ownerMatrixUserId: pairedAlice.ownerMatrixUserId,
    loginId: pairedAlice.loginId,
    threemaIdentity: "ECHOECHO",
    displayName: "Echo Test"
  });
  const portal = await firstPortals.createPortal({
    ownerMatrixUserId: pairedAlice.ownerMatrixUserId,
    loginId: pairedAlice.loginId,
    threemaConversationId: "contact:ECHOECHO",
    matrixRoomId: "!echo:localhost",
    conversationType: "direct"
  });
  await firstEvents.recordEvent({
    ownerMatrixUserId: pairedAlice.ownerMatrixUserId,
    loginId: pairedAlice.loginId,
    direction: "threema-to-matrix",
    threemaMessageId: "threema-1",
    matrixEventId: "$matrix-1"
  });
  await firstDatabase.close();

  const secondDatabase = await options.openDatabase();
  await secondDatabase.migrate();
  const secondLogins = new SqlUserLoginStore({ executor: secondDatabase, profileRoot: options.profileRoot });
  const secondRemoteUsers = new SqlRemoteUserStore({ executor: secondDatabase, homeserverDomain: "localhost" });
  const secondPortals = new SqlPortalStore({ executor: secondDatabase });
  const secondEvents = new SqlBridgeEventStore({ executor: secondDatabase, dialect: options.dialect });

  assert.equal((await secondLogins.getDefaultLogin("@alice:localhost"))?.status, "paired");
  assert.equal(
    (await secondLogins.getUserLogin(alice.loginId))?.profileDir,
    path.join(options.profileRoot, alice.loginId)
  );
  assert.equal(
    (await secondRemoteUsers.getRemoteUser("@alice:localhost", alice.loginId, "ECHOECHO"))?.matrixUserId,
    remoteUser.matrixUserId
  );
  assert.equal(
    (await secondPortals.getPortalByConversation("@alice:localhost", alice.loginId, "contact:ECHOECHO"))?.matrixRoomId,
    portal.matrixRoomId
  );
  assert.equal(
    (await secondPortals.getPortalByMatrixRoomId("!echo:localhost"))?.threemaConversationId,
    "contact:ECHOECHO"
  );
  assert.deepEqual(
    (await secondEvents.listEvents()).map((event) => ({
      direction: event.direction,
      matrixEventId: event.matrixEventId,
      threemaMessageId: event.threemaMessageId
    })),
    [{ direction: "threema-to-matrix", matrixEventId: "$matrix-1", threemaMessageId: "threema-1" }]
  );

  // What tells a message from Matrix from one that the owner wrote in the Threema app, after the bridge was killed.
  const sentAt = new Date("2026-05-30T10:05:00.000Z");
  const later = new Date(sentAt.getTime() + 1);
  const outgoing = { ownerMatrixUserId: "@alice:localhost", loginId: alice.loginId };
  for (const [matrixEventId, timestamp] of [
    ["$sending", sentAt],
    ["$next", later]
  ] as const) {
    await secondEvents.recordEvent({ ...outgoing, direction: "matrix-to-threema", matrixEventId, timestamp });
  }
  const unfinished = () => secondEvents.listUnfinishedSends("@alice:localhost", alice.loginId, sentAt, later);
  assert.deepEqual(await unfinished(), ["$next", "$sending"]);
  await secondEvents.attachThreemaMessageId("@alice:localhost", alice.loginId, "$next", "threema-2");
  assert.deepEqual(await unfinished(), ["$sending"]);
  await secondDatabase.close();
}
