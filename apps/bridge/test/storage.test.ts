import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DuplicateUserLoginError,
  InMemoryUserLoginStore,
  UserLoginNotFoundError
} from "../src/storage/InMemoryUserLoginStore.js";
import { createProfileResolver } from "../src/storage/profile-paths.js";
import { schemaStatementsFor } from "../src/storage/schema.js";
import { SqlBridgeStateStore } from "../src/storage/SqlBridgeStateStore.js";
import { SqliteBridgeDatabase } from "../src/storage/SqliteBridgeDatabase.js";
import { createLoginId } from "../src/storage/user-logins.js";

void test("creates stable URL-safe login IDs from Matrix user IDs", () => {
  const loginId = createLoginId("@alice:localhost");

  assert.equal(loginId, createLoginId("@alice:localhost"));
  assert.notEqual(loginId, createLoginId("@bob:localhost"));
  assert.equal(loginId.length, 22);
  assert.match(loginId, /^[A-Za-z0-9_-]+$/);
});

void test("resolves Threema profile directories from login IDs only", () => {
  const resolver = createProfileResolver(path.join("data", "profiles"));

  assert.equal(resolver.resolve("login-1"), path.resolve("data", "profiles", "login-1"));
});

void test("exposes metadata schema for all required multi-user mapping tables", () => {
  const statements = schemaStatementsFor("postgres").join("\n");

  for (const tableName of ["user_logins", "remote_users", "portals", "events", "bridge_state"]) {
    assert.match(statements, new RegExp(`CREATE TABLE IF NOT EXISTS ${tableName}`));
  }

  for (const tableName of ["remote_users", "portals", "events", "bridge_state"]) {
    assert.match(
      statements,
      new RegExp(`CREATE TABLE IF NOT EXISTS ${tableName} \\([\\s\\S]*owner_matrix_user_id TEXT NOT NULL`)
    );
    assert.match(statements, new RegExp(`CREATE TABLE IF NOT EXISTS ${tableName} \\([\\s\\S]*login_id TEXT NOT NULL`));
  }
});

void test("creates isolated user logins with deterministic profile directories", async () => {
  let currentTime = new Date("2026-05-29T00:00:00.000Z");
  const store = new InMemoryUserLoginStore({
    profileRoot: path.join("data", "profiles"),
    now: () => currentTime
  });

  const alice = await store.createUserLogin({ ownerMatrixUserId: "@alice:localhost" });
  const bob = await store.createUserLogin({ ownerMatrixUserId: "@bob:localhost" });

  assert.equal(alice.loginId, createLoginId("@alice:localhost"));
  assert.equal(alice.ownerMatrixUserId, "@alice:localhost");
  assert.equal(alice.status, "created");
  assert.equal(alice.profileDir, path.resolve("data", "profiles", alice.loginId));
  assert.notEqual(alice.profileDir, bob.profileDir);
  assert.deepEqual(await store.listUserLogins("@alice:localhost"), [alice]);
  assert.deepEqual(await store.getDefaultLogin("@bob:localhost"), bob);

  currentTime = new Date("2026-05-29T00:01:00.000Z");
  const updatedAlice = await store.updateUserLoginStatus(alice.loginId, "paired");

  assert.equal(updatedAlice.status, "paired");
  assert.equal(updatedAlice.createdAt.toISOString(), "2026-05-29T00:00:00.000Z");
  assert.equal(updatedAlice.updatedAt.toISOString(), "2026-05-29T00:01:00.000Z");
});

void test("SqlBridgeStateStore round-trips values over the bridge_state table", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "bridge-state-store-"));

  try {
    const database = await SqliteBridgeDatabase.open(path.join(tempDir, "state.sqlite"));
    await database.migrate();
    const store = new SqlBridgeStateStore({ executor: database });

    assert.equal(await store.get("@alice:localhost", "-", "double_puppet_access_token"), undefined);

    await store.set("@alice:localhost", "-", "double_puppet_access_token", "token-1");
    assert.equal(await store.get("@alice:localhost", "-", "double_puppet_access_token"), "token-1");

    // Upsert overwrites in place.
    await store.set("@alice:localhost", "-", "double_puppet_access_token", "token-2");
    assert.equal(await store.get("@alice:localhost", "-", "double_puppet_access_token"), "token-2");

    // Scoped per owner/key.
    assert.equal(await store.get("@bob:localhost", "-", "double_puppet_access_token"), undefined);
    assert.equal(await store.get("@alice:localhost", "-", "other_key"), undefined);

    // Listed for all owners, but only for the exact login ID and key.
    await store.set("@bob:localhost", "-", "double_puppet_access_token", "token-3");
    await store.set("@bob:localhost", "bob-login", "double_puppet_access_token", "other login");
    await store.set("@bob:localhost", "-", "other_key", "other key");
    assert.deepEqual(await store.list("-", "double_puppet_access_token"), [
      { ownerMatrixUserId: "@alice:localhost", value: "token-2" },
      { ownerMatrixUserId: "@bob:localhost", value: "token-3" }
    ]);

    await store.delete("@alice:localhost", "-", "double_puppet_access_token");
    assert.equal(await store.get("@alice:localhost", "-", "double_puppet_access_token"), undefined);

    database.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

void test("rejects duplicate and unknown user login updates explicitly", async () => {
  const store = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  const login = await store.createUserLogin({ ownerMatrixUserId: "@alice:localhost" });

  await assert.rejects(
    store.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: login.loginId }),
    DuplicateUserLoginError
  );
  await assert.rejects(store.updateUserLoginStatus("missing", "paired"), UserLoginNotFoundError);
});
