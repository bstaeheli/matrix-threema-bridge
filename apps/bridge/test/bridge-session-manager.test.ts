import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BridgeSessionManager, BridgeSessionOwnershipError } from "../src/session/BridgeSessionManager.js";
import { GracefulShutdown } from "../src/session/GracefulShutdown.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type {
  LoadedThreemaIdentity,
  LoadExistingIdentityOptions,
  SendMediaMessageOptions,
  SendTextMessageOptions,
  StartPairingOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";

class FakeSessionClient implements ThreemaBridgeClient {
  public loadCalls: LoadExistingIdentityOptions[] = [];
  public sentTexts: SendTextMessageOptions[] = [];
  public sentMedia: SendMediaMessageOptions[] = [];
  public disconnectCalls = 0;

  public constructor(private readonly identityExists: boolean) {}

  public hasIdentity(): Promise<boolean> {
    return Promise.resolve(this.identityExists);
  }

  public loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity> {
    this.loadCalls.push(options);
    return Promise.resolve({ profileDir: "profiles/fake" });
  }

  public startPairing(_options: StartPairingOptions) {
    return Promise.reject(new Error("not used"));
  }

  public sendTextMessage(options: SendTextMessageOptions) {
    this.sentTexts.push(options);
    return Promise.resolve({ threemaMessageId: `msg-${this.sentTexts.length}` });
  }

  public sendMediaMessage(options: SendMediaMessageOptions) {
    this.sentMedia.push(options);
    return Promise.resolve({ threemaMessageId: `media-${this.sentMedia.length}` });
  }

  public listBackfillCandidates() {
    return Promise.resolve({ candidates: [], complete: true });
  }

  public fetchBackfillMessage() {
    return Promise.resolve({ status: "failed" as const, reason: "not used" });
  }

  public disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    return Promise.resolve();
  }
}

void test("manages one runtime session per Matrix-owned login", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  const aliceLogin = await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const bobLogin = await logins.createUserLogin({ ownerMatrixUserId: "@bob:localhost", loginId: "bob-login" });
  const clients = new Map<string, FakeSessionClient>();
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: (login) => {
      const client = new FakeSessionClient(true);
      clients.set(login.loginId, client);
      return client;
    },
    keyStoragePasswordForLogin: (login) => Promise.resolve(`password:${login.loginId}`)
  });

  const aliceStatus = await manager.startSession("@alice:localhost", aliceLogin.loginId);
  const bobStatus = await manager.startSession("@bob:localhost", bobLogin.loginId);

  assert.equal(aliceStatus.sessionStatus, "running");
  assert.equal(bobStatus.sessionStatus, "running");
  assert.deepEqual(clients.get("alice-login")?.loadCalls, [{ keyStoragePassword: "password:alice-login" }]);
  assert.deepEqual(clients.get("bob-login")?.loadCalls, [{ keyStoragePassword: "password:bob-login" }]);
  assert.equal(await manager.getClient("@alice:localhost", "alice-login"), clients.get("alice-login"));
  await assert.rejects(manager.getClient("@alice:localhost", "bob-login"), BridgeSessionOwnershipError);
});

void test("concurrent logins stay isolated: reconnecting one does not disturb the other", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  await logins.createUserLogin({ ownerMatrixUserId: "@bob:localhost", loginId: "bob-login" });

  // Track the full history of clients built per login (reconnect builds a new one).
  const built = new Map<string, FakeSessionClient[]>();
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: (login) => {
      const client = new FakeSessionClient(true);
      const history = built.get(login.loginId) ?? [];
      history.push(client);
      built.set(login.loginId, history);
      return client;
    }
  });

  await manager.startSession("@alice:localhost", "alice-login");
  await manager.startSession("@bob:localhost", "bob-login");

  const aliceClients = built.get("alice-login")!;
  const bobClients = built.get("bob-login")!;

  // Outbound routing is isolated: sending as alice touches only alice's client.
  const aliceClient = await manager.getClient("@alice:localhost", "alice-login");
  await aliceClient.sendTextMessage({ conversationId: "contact-X", text: "hi from alice" });
  assert.equal(aliceClients[0]!.sentTexts.length, 1);
  assert.equal(bobClients[0]!.sentTexts.length, 0, "bob's client must not see alice's send");

  // Reconnecting alice rebuilds only alice's child and leaves bob untouched.
  await manager.reconnectSession("@alice:localhost", "alice-login");
  assert.equal(aliceClients.length, 2, "alice got a fresh client");
  assert.equal(aliceClients[0]!.disconnectCalls, 1, "old alice client was disconnected");
  assert.equal(bobClients.length, 1, "bob's client was not rebuilt");
  assert.equal(bobClients[0]!.disconnectCalls, 0, "bob's client was not disconnected");

  // Bob's session is still running and still resolves to its original client.
  assert.equal(await manager.getClient("@bob:localhost", "bob-login"), bobClients[0]);
  assert.equal((await manager.getStatus("@bob:localhost"))?.sessionStatus, "running");
});

void test("reports created, stopped, and error session states", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => new FakeSessionClient(false)
  });

  assert.equal((await manager.getStatus("@alice:localhost"))?.sessionStatus, "stopped");
  await assert.rejects(manager.startSession("@alice:localhost"), /Threema data of this session was not found/);
  assert.equal((await manager.getStatus("@alice:localhost"))?.sessionStatus, "error");
  assert.equal((await manager.stopSession("@alice:localhost"))?.sessionStatus, "stopped");

  const failingManager = new BridgeSessionManager({
    logins,
    clientFactory: () => ({
      hasIdentity() {
        return Promise.resolve(true);
      },
      loadExistingIdentity() {
        return Promise.reject(new Error("keystorage failed"));
      },
      startPairing() {
        return Promise.reject(new Error("not used"));
      },
      sendTextMessage() {
        return Promise.reject(new Error("not used"));
      },
      sendMediaMessage() {
        return Promise.reject(new Error("not used"));
      }
    })
  });

  await assert.rejects(failingManager.startSession("@alice:localhost"), /keystorage failed/);
  const status = await failingManager.getStatus("@alice:localhost");
  assert.equal(status?.sessionStatus, "error");
  assert.equal(status?.lastError, "keystorage failed");
});

void test("restores paired sessions at startup and stops runtime sessions on shutdown", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  const aliceLogin = await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const bobLogin = await logins.createUserLogin({ ownerMatrixUserId: "@bob:localhost", loginId: "bob-login" });
  await logins.updateUserLoginStatus(aliceLogin.loginId, "paired");
  await logins.updateUserLoginStatus(bobLogin.loginId, "created");
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => new FakeSessionClient(true)
  });

  assert.deepEqual(
    (await manager.startStoredSessions()).map((status) => ({
      loginId: status.loginId,
      sessionStatus: status.sessionStatus
    })),
    [{ loginId: "alice-login", sessionStatus: "running" }]
  );
  assert.deepEqual(
    (await manager.stopAllSessions()).map((status) => ({
      loginId: status.loginId,
      sessionStatus: status.sessionStatus
    })),
    [{ loginId: "alice-login", sessionStatus: "stopped" }]
  );
});

void test("stopSession disconnects the client and evicts the session so the next start is fresh", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const clients: FakeSessionClient[] = [];
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => {
      const client = new FakeSessionClient(true);
      clients.push(client);
      return client;
    }
  });

  await manager.startSession("@alice:localhost", "alice-login");
  const stopped = await manager.stopSession("@alice:localhost", "alice-login");

  assert.equal(stopped?.sessionStatus, "stopped");
  assert.equal(clients.length, 1);
  assert.equal(clients[0]?.disconnectCalls, 1);

  // After eviction a fresh start must build a new client (new backend), not reuse the old one.
  await manager.startSession("@alice:localhost", "alice-login");
  assert.equal(clients.length, 2);
  assert.equal(clients[1]?.loadCalls.length, 1);
});

void test("reconnectSession disconnects the old client and builds a new one", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const clients: FakeSessionClient[] = [];
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => {
      const client = new FakeSessionClient(true);
      clients.push(client);
      return client;
    }
  });

  await manager.startSession("@alice:localhost", "alice-login");
  const reconnected = await manager.reconnectSession("@alice:localhost", "alice-login");

  assert.equal(reconnected.sessionStatus, "running");
  assert.equal(clients.length, 2);
  assert.equal(clients[0]?.disconnectCalls, 1);
  assert.equal(clients[1]?.disconnectCalls, 0);
});

void test("stopAllSessions stays robust when a client disconnect throws", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" });
  const manager = new BridgeSessionManager({
    logins,
    clientFactory: () => ({
      hasIdentity() {
        return Promise.resolve(true);
      },
      loadExistingIdentity() {
        return Promise.resolve({ profileDir: "profiles/fake" });
      },
      startPairing() {
        return Promise.reject(new Error("not used"));
      },
      sendTextMessage() {
        return Promise.reject(new Error("not used"));
      },
      sendMediaMessage() {
        return Promise.reject(new Error("not used"));
      },
      listBackfillCandidates() {
        return Promise.resolve({ candidates: [], complete: true });
      },
      fetchBackfillMessage() {
        return Promise.resolve({ status: "failed" as const, reason: "not used" });
      },
      disconnect() {
        return Promise.reject(new Error("disconnect failed"));
      }
    })
  });

  await manager.startSession("@alice:localhost", "alice-login");
  const snapshots = await manager.stopAllSessions();

  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.sessionStatus, "stopped");
  assert.equal(snapshots[0]?.lastError, "disconnect failed");
  // The session map is cleared even when disconnect throws.
  assert.equal((await manager.getStatus("@alice:localhost"))?.sessionStatus, "stopped");
});

void test("runs graceful shutdown tasks in reverse order and reports failures", async () => {
  const shutdown = new GracefulShutdown();
  const calls: string[] = [];
  shutdown.addTask({
    name: "first",
    run: () => {
      calls.push("first");
    }
  });
  shutdown.addTask({
    name: "second",
    run: () => {
      calls.push("second");
      throw new Error("second failed");
    }
  });

  assert.deepEqual(await shutdown.run(), [
    { taskName: "second", ok: false, error: "second failed" },
    { taskName: "first", ok: true }
  ]);
  assert.deepEqual(calls, ["second", "first"]);
  assert.throws(() => shutdown.addTask({ name: "late", run: () => undefined }), /Cannot add shutdown tasks/);
});

void test("unpair without a linked account says so, also if the management room created a login", async (t) => {
  const profileRoot = await mkdtemp(path.join(tmpdir(), "bridge-profiles-"));
  t.after(() => rm(profileRoot, { recursive: true, force: true }));
  const logins = new InMemoryUserLoginStore({ profileRoot });
  const manager = new BridgeSessionManager({ logins, clientFactory: () => assert.fail("not used") });
  assert.equal(await manager.unpairUser("@alice:localhost"), false);
  await manager.getOrCreateDefaultLogin("@alice:localhost");
  assert.equal(await manager.unpairUser("@alice:localhost"), false);
});
