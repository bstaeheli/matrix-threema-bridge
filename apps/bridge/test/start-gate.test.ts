import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { AppServiceRegistration } from "matrix-appservice-bridge";
import { runMatrixAppServiceBridge } from "../src/matrix/MatrixAppServiceBridgeServer.js";
import type { MatrixAppServiceMessageEvent, MatrixAppServiceRuntime } from "../src/matrix/MatrixAppServiceRuntime.js";
import { TransactionGate } from "../src/matrix/TransactionGate.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";
import { UserFacingError } from "../src/userMessage.js";
import { ChildWorkerClient, type ChildHandle } from "../src/worker/ChildWorkerClient.js";

/** The real listener of the bridge library, in front of a runtime that records its events. */
async function listen(
  t: TestContext,
  gate: TransactionGate,
  options: {
    readonly fail?: () => Error;
    readonly logger?: Record<"info" | "warn" | "error", (...args: unknown[]) => void>;
  } = {}
) {
  const homeserver = http.createServer((_req, res) => res.end(JSON.stringify({ user_id: "@bot:localhost" })));
  await once(homeserver.listen(0, "127.0.0.1"), "listening");
  const free = http.createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const { port } = free.address() as AddressInfo;
  await new Promise((resolve) => free.close(resolve));

  const registration = new AppServiceRegistration(`http://127.0.0.1:${port}`);
  registration.setAppServiceToken("as");
  registration.setHomeserverToken("hs");
  registration.setSenderLocalpart("bot");
  registration.setId("test");
  const handled: string[] = [];
  const runtime = {
    handleMatrixEvent: async (event: MatrixAppServiceMessageEvent) => {
      handled.push(event.eventId);
      if (options.fail !== undefined) throw options.fail();
    },
    handleRoomEncryption: async ({ roomId }: { roomId: string }) => void handled.push(`turned on in ${roomId}`),
    handleEncryptedMessage: async ({ sender }: { sender: string }) => void handled.push(`encrypted by ${sender}`)
  } as unknown as MatrixAppServiceRuntime;
  const bridge = await runMatrixAppServiceBridge({
    registration,
    homeserverUrl: `http://127.0.0.1:${(homeserver.address() as AddressInfo).port}`,
    domain: "localhost",
    runtime,
    port,
    hostname: "127.0.0.1",
    transactionGate: gate,
    ...(options.logger !== undefined && { logger: options.logger })
  });
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= bridge.close());
  t.after(async () => {
    gate.close();
    await close();
    homeserver.close();
  });
  const request = async (path: string, init: RequestInit = {}) =>
    (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: "Bearer hs" }, ...init })).status;
  const deliverEvents = (transaction: string, events: readonly object[]) =>
    request(`/_matrix/app/v1/transactions/${transaction}`, {
      method: "PUT",
      headers: { authorization: "Bearer hs", "content-type": "application/json" },
      body: JSON.stringify({
        events: events.map((event) => ({ room_id: "!room:localhost", sender: "@alice:localhost", ...event }))
      })
    });
  const deliver = (transaction: string, eventIds = [`$${transaction}`]) =>
    deliverEvents(
      transaction,
      eventIds.map((event_id) => ({
        type: "m.room.message",
        event_id,
        content: event_id.startsWith("$edit")
          ? { msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace", event_id: "$1" } }
          : { msgtype: "m.text", body: "x" }
      }))
    );
  return { handled, deliver, deliverEvents, request, close };
}

void test("a transaction waits until the gate opens, while /health answers", async (t) => {
  const gate = new TransactionGate();
  const { handled, deliver, request } = await listen(t, gate);
  const answer = deliver("1");
  assert.equal(await request("/health"), 200);
  await delay(50);
  assert.deepEqual(handled, []);
  assert.equal(gate.open(), true);
  assert.equal(await answer, 200);
  assert.equal(await deliver("2"), 200);
  assert.deepEqual(handled, ["$1", "$2"]);
});

void test("the runtime learns of encrypted messages, and of encryption only from the state of the room", async (t) => {
  const gate = new TransactionGate();
  gate.open();
  const { handled, deliverEvents } = await listen(t, gate);
  const content = { algorithm: "m.megolm.v1.aes-sha2" };
  await deliverEvents("1", [
    { type: "m.room.encryption", event_id: "$no-state", content },
    { type: "m.room.encryption", event_id: "$state", state_key: "", content },
    { type: "m.room.encrypted", event_id: "$message", content }
  ]);
  await delay(50);
  assert.deepEqual(handled, ["turned on in !room:localhost", "encrypted by @alice:localhost"]);
});

void test("the events of a transaction that waited keep their order", async (t) => {
  const gate = new TransactionGate();
  const { handled, deliver } = await listen(t, gate);
  const eventIds = Array.from({ length: 100 }, (_, i) => (i % 5 === 4 ? `$edit${i}` : `$${i}`));
  const answer = deliver("1", eventIds);
  await delay(50);
  gate.open();
  assert.equal(await answer, 200);
  await delay(100);
  assert.deepEqual(handled, eventIds);
});

void test("a transaction that waited too long is refused, and handled when it comes again", async (t) => {
  const gate = new TransactionGate({ holdMs: 20 });
  const { handled, deliver } = await listen(t, gate);
  assert.equal(await deliver("1"), 503);
  assert.equal(await deliver("1"), 503);
  gate.open();
  assert.deepEqual(handled, []);
  assert.equal(await deliver("1"), 200);
  assert.equal(await deliver("1"), 200);
  assert.deepEqual(handled, ["$1"]);
});

void test("closing the gate refuses what waits, so that the listener can close", async (t) => {
  const gate = new TransactionGate();
  const { handled, deliver, close } = await listen(t, gate);
  const answer = deliver("1");
  await delay(50);
  gate.close();
  const closing = performance.now();
  await close();
  assert.ok(performance.now() - closing < 1_500, "no wait for the end of a kept connection");
  assert.equal(await answer, 503);
  assert.equal(gate.open(), false, "a start that ends after the stop does not open it");
  assert.deepEqual(handled, []);
});

async function pairedLogins(...names: string[]): Promise<InMemoryUserLoginStore> {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  for (const name of names) {
    await logins.createUserLogin({ ownerMatrixUserId: `@${name}:localhost`, loginId: name });
    await logins.updateUserLoginStatus(name, "paired");
  }
  return logins;
}

/** A worker process that becomes ready at once, or never. */
class FakeWorker extends EventEmitter implements ChildHandle {
  public readonly signals: string[] = [];
  public constructor(ready: boolean) {
    super();
    if (ready) setImmediate(() => this.emit("message", { kind: "event", type: "ready" }));
  }
  public send(): void {}
  public kill(signal = "SIGTERM"): void {
    this.signals.push(signal);
    setImmediate(() => this.emit("exit", null, signal));
  }
}

void test("a login that hangs ends after its limit, and the next one starts", async () => {
  const workers = new Map<string, FakeWorker>();
  const manager = new BridgeSessionManager({
    logins: await pairedLogins("hangs", "works"),
    clientFactory: ({ loginId, profileDir }) => {
      const client = new ChildWorkerClient({
        loginId,
        profileDir,
        startupTimeoutMs: 50,
        spawnChild: () => {
          const worker = new FakeWorker(loginId === "works");
          workers.set(loginId, worker);
          return worker;
        }
      });
      client.hasIdentity = async () => true;
      return client;
    }
  });
  const started = await manager.startStoredSessions();
  assert.deepEqual(
    started.map(({ loginId, sessionStatus }) => [loginId, sessionStatus]),
    [
      ["hangs", "error"],
      ["works", "running"]
    ]
  );
  assert.match(started[0]!.lastError!, /did not become ready within 50ms/);
  assert.deepEqual(workers.get("hangs")!.signals, ["SIGTERM"]);
});

for (const [when, stage] of [
  ["while a login loads", "load"],
  ["just before a login loads", "prepare"]
] as const) {
  void test(`after a stop ${when}, no further login starts`, async () => {
    const loads: string[] = [];
    const disconnects: string[] = [];
    const reached = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const pause = async (at: string) => {
      if (at !== stage) return;
      reached.resolve();
      await goOn.promise;
    };
    const manager = new BridgeSessionManager({
      logins: await pairedLogins("first", "second"),
      onSessionStarting: async () => {
        await pause("prepare");
        return () => async () => {};
      },
      clientFactory: ({ loginId }) =>
        ({
          hasIdentity: async () => true,
          loadExistingIdentity: async () => {
            loads.push(loginId);
            await pause("load");
            throw new Error("stopped");
          },
          disconnect: async () => void disconnects.push(loginId)
        }) as unknown as ThreemaBridgeClient
    });
    const starting = manager.startStoredSessions();
    await reached.promise;
    await manager.stopAllSessions();
    goOn.resolve();
    await starting;
    await settle();
    assert.deepEqual(loads, stage === "load" ? ["first"] : []);
    assert.deepEqual(disconnects, ["first"]);
  });
}

void test("an event that fails is logged, and is no unhandled rejection", async (t) => {
  const gate = new TransactionGate();
  gate.open();
  const logged: unknown[][] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  let error = new Error("worker is gone");
  const { deliver } = await listen(t, gate, {
    fail: () => error,
    logger: {
      info: (...args) => void logged.push(["info", ...args]),
      warn: (...args) => void logged.push(["warn", ...args]),
      error: (...args) => void logged.push(["error", ...args])
    }
  });
  assert.equal(await deliver("1"), 200);
  await delay(50);
  const context = { type: "m.room.message", roomId: "!room:localhost" };
  assert.deepEqual(logged.splice(0), [["error", { err: error, ...context }, "Could not handle an event from Matrix"]]);
  error = new UserFacingError("Your Threema session is not active.");
  assert.equal(await deliver("2"), 200);
  await delay(50);
  assert.deepEqual(logged.splice(0), [["warn", { reason: error.message, ...context }, "Refused an event from Matrix"]]);
  // A reaction to a message that was given up.
  error = Object.assign(new Error("Message was never sent, "), { name: "MessageNotSentError" });
  assert.equal(await deliver("3"), 200);
  await delay(50);
  assert.deepEqual(logged, [["info", { err: error, ...context }, "Could not handle an event from Matrix"]]);
  assert.deepEqual(unhandled, []);
});

void test("the homeserver can ping the bridge before the gate opens, but only with the hs_token", async (t) => {
  const { request } = await listen(t, new TransactionGate());
  assert.equal(await request("/_matrix/app/v1/ping", { method: "POST" }), 200);
  assert.equal(await request("/_matrix/app/v1/ping", { method: "POST", headers: { authorization: "Bearer x" } }), 403);
});
