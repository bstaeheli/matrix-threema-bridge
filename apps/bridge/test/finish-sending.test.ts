import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";
import { type ChildHandle, ChildWorkerClient } from "../src/worker/ChildWorkerClient.js";
import type { ParentToChildMessage } from "../src/worker/ipc-protocol.js";

const CONNECTED = 3;
const DISCONNECTED = 4;

void describe("a stop waits for what Threema does not have yet", () => {
  // Bundled source text, not a module (see headless-runtime-backlog.test.ts).
  const source = readFileSync(
    new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
    "utf8"
  );

  function setup() {
    const code = /^ {4}function createSendingTracker\(.*?^ {4}}$/ms.exec(source)?.[0];
    assert.ok(code);
    const logged: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const create = new Function("hlog", `${code}\nreturn createSendingTracker;`)((...args: unknown[]) =>
      logged.push(args[1])
    ) as (manager: unknown) => (limitMs?: number) => Promise<void>;
    const states = new EventEmitter();
    let current = CONNECTED;
    const state = {
      subscribe: (subscriber: (value: number) => void) => {
        states.on("state", subscriber);
        subscriber(current);
        return () => states.off("state", subscriber);
      }
    };
    const taskManager = { schedule: (task: Promise<unknown>) => task };
    const finishSending = create({ _services: { taskManager }, state });
    const setState = (value: number) => {
      current = value;
      states.emit("state", value);
    };
    const finish = (limitMs?: number) => {
      const result = { done: false };
      void finishSending(limitMs).then(() => (result.done = true));
      return result;
    };
    return { taskManager, setState, finish, finishSending, logged, states };
  }

  void test("and not longer than that", async () => {
    const { taskManager, finish, finishSending, logged, states } = setup();
    await finishSending();
    const [sent, refused] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const results = [taskManager.schedule(sent.promise), taskManager.schedule(refused.promise)];
    const waiting = finish();
    sent.resolve();
    await settle();
    assert.equal(waiting.done, false);
    refused.reject(new Error("refused"));
    await settle();
    assert.equal(waiting.done, true);
    await assert.rejects(results[1]!, /refused/, "the caller still gets the error");
    assert.equal(states.listenerCount("state"), 0);
    assert.deepEqual(logged, []);
  });

  void test("but not without a connection, and not for ever", async () => {
    const { taskManager, setState, finish, finishSending, logged } = setup();
    void taskManager.schedule(new Promise(() => {}));
    const waiting = finish();
    await settle();
    assert.equal(waiting.done, false);
    setState(DISCONNECTED);
    await settle();
    assert.equal(waiting.done, true);
    await finishSending();
    setState(CONNECTED);
    await finishSending(10);
    assert.equal(logged.length, 3);
    assert.match(String(logged[0]), /stopping with 1 task/);
  });
});

void test("a worker that hangs does not hold up the stop", async () => {
  const child = Object.assign(new EventEmitter(), {
    sent: [] as string[],
    send: (message: ParentToChildMessage) => void child.sent.push(message.type),
    kill: () => void child.emit("exit", 0, null)
  });
  const client = new ChildWorkerClient({
    loginId: "alice",
    profileDir: "/unused",
    finishSendingTimeoutMs: 10,
    disconnectTimeoutMs: 10,
    spawnChild: () => child as unknown as ChildHandle
  });
  await client.finishSending(); // no worker
  const loading = client.loadExistingIdentity({ keyStoragePassword: "test" });
  await client.finishSending(); // not loaded
  child.emit("message", { kind: "event", type: "ready" });
  await loading;
  await client.finishSending();
  await client.disconnect();
  assert.deepEqual(child.sent, ["finishSending", "disconnect"]);
});

void test("all sessions stop at the same time, and wait for both directions at the same time", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/unused" });
  for (const loginId of ["alice", "bob"]) {
    await logins.createUserLogin({ ownerMatrixUserId: `@${loginId}:localhost`, loginId });
    await logins.updateUserLoginStatus(loginId, "paired");
  }
  const steps: string[] = [];
  const pending = new Map<string, () => void>();
  const wait = async (name: string) => {
    steps.push(name);
    await new Promise<void>((resolve) => pending.set(name, resolve));
  };
  const manager = new BridgeSessionManager({
    logins,
    onSessionStarting:
      async ({ loginId }) =>
      () =>
      () =>
        wait(`passes ${loginId}`),
    clientFactory: ({ loginId }) =>
      ({
        hasIdentity: async () => true,
        loadExistingIdentity: async () => ({ profileDir: "" }),
        finishSending: () => wait(`sending ${loginId}`),
        disconnect: () => wait(`disconnect ${loginId}`)
      }) as unknown as ThreemaBridgeClient
  });
  await manager.startStoredSessions();
  void manager.stopSession("@alice:localhost", "alice");
  await settle();
  assert.deepEqual(steps.splice(0), ["passes alice"], "a reconnect or unpair does not wait for the queue");
  pending.get("passes alice")?.();
  await settle();
  pending.get("disconnect alice")?.();
  assert.deepEqual(steps.splice(0), ["disconnect alice"]);
  await settle();
  await manager.startSession("@alice:localhost", "alice");

  const stopped = manager.stopAllSessions();
  await settle();
  assert.deepEqual(steps.splice(0).sort(), ["passes alice", "passes bob", "sending alice", "sending bob"]);
  pending.get("passes alice")?.();
  pending.get("passes bob")?.();
  pending.get("sending bob")?.();
  await settle();
  assert.deepEqual(steps.splice(0), ["disconnect bob"]);
  pending.get("sending alice")?.();
  await settle();
  assert.deepEqual(steps, ["disconnect alice"]);
  pending.get("disconnect alice")?.();
  pending.get("disconnect bob")?.();
  assert.deepEqual(
    (await stopped).map(({ sessionStatus }) => sessionStatus),
    ["stopped", "stopped"]
  );
});
