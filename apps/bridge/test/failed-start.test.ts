import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { ReconnectSupervisor, type ReconnectTarget } from "../src/session/ReconnectSupervisor.js";
import { sendSessionDownNotice } from "../src/session/sessionNotice.js";
import { endRefusedSession, reportFailedStart, type SessionRefusal } from "../src/session/sessionRefusal.js";
import { unpairLogin } from "../src/session/unpairLogin.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";
import { ChildWorkerClient, type ChildHandle } from "../src/worker/ChildWorkerClient.js";

type Start = "ready" | "slow" | "hang" | "crash" | "killed" | "spawn error" | { readonly fatal: string };
/** How long the start of a "slow" worker takes. */
const SLOW_MS = 300;

/** A worker process that does what `start` says and ends `exitMs` after SIGTERM. */
class FakeWorker extends EventEmitter implements ChildHandle {
  public alive = true;
  public constructor(
    start: Start,
    readonly exitMs: number
  ) {
    super();
    setImmediate(() => {
      if (start === "ready") this.emit("message", { kind: "event", type: "ready" });
      else if (start === "slow") setTimeout(() => this.emit("message", { kind: "event", type: "ready" }), SLOW_MS);
      else if (start === "crash") this.#exit(1, null);
      else if (start === "killed") this.#exit(137, null);
      else if (start === "spawn error") {
        this.alive = false;
        this.emit("error", new Error("spawn EAGAIN"));
      } else if (start !== "hang") {
        this.emit("message", { kind: "event", type: "fatal", error: { message: start.fatal } });
        this.emit("message", { kind: "event", type: "connectionError", error: { message: "something that follows" } });
        this.kill();
      }
    });
  }
  public send(): void {}
  public kill(): void {
    setTimeout(() => this.#exit(null, "SIGTERM"), this.exitMs);
  }
  #exit(code: number | null, signal: string | null): void {
    if (!this.alive) return;
    this.alive = false;
    this.emit("exit", code, signal);
  }
}

/** The session classes as main.ts connects them. `starts` has what the workers of each login do, the last one repeats. */
async function setup(
  t: TestContext,
  starts: Record<string, Start[]>,
  {
    maxAttempts = 3,
    exitMs = 0,
    startupTimeoutMs = 60,
    startLimitMs = 10_000,
    lost = [] as string[],
    prepareMs = () => 0
  } = {}
) {
  const profileRoot = await mkdtemp(path.join(tmpdir(), "failed-start-"));
  const logins = new InMemoryUserLoginStore({ profileRoot });
  const logged: string[] = [];
  const logger = pino({ level: "info" }, { write: (line: string) => void logged.push(line) });
  const events: string[] = [];
  const notices: string[] = [];
  const workers: Record<string, FakeWorker[]> = {};
  let overlaps = 0;

  for (const name of Object.keys(starts)) {
    const { profileDir } = await logins.createUserLogin({ ownerMatrixUserId: `@${name}:localhost`, loginId: name });
    await logins.updateUserLoginStatus(name, "paired");
    workers[name] = [];
    if (lost.includes(name)) continue;
    await mkdir(path.join(profileDir, "data"), { recursive: true });
    await writeFile(path.join(profileDir, "data", "keystorage.pb3"), "x");
  }

  const noticeOptions = (target: ReconnectTarget) => ({
    target,
    sessionManager: manager,
    managementRooms: { ensureManagementRoom: () => Promise.resolve("!mgmt:localhost") },
    messenger: {
      sendNotice: (_room: string, body: string) => {
        notices.push(`${target.loginId}: ${body}`);
        return Promise.resolve();
      }
    },
    logger
  });
  const onSessionRefused = (target: ReconnectTarget, refusal: SessionRefusal): void => {
    void endRefusedSession({
      ...noticeOptions(target),
      refusal,
      reconnectSupervisor: supervisor,
      commandPrefix: "!threema"
    });
  };
  const manager: BridgeSessionManager = new BridgeSessionManager({
    logins,
    logger,
    startLimitMs,
    onSessionStarting: async () => {
      events.push("prepare");
      await sleep(prepareMs());
      return () => {
        events.push("attach");
        return async () => {};
      };
    },
    clientFactory: ({ ownerMatrixUserId, loginId, profileDir }) =>
      new ChildWorkerClient({
        loginId,
        profileDir,
        startupTimeoutMs,
        logger,
        disconnectTimeoutMs: 20,
        finishSendingTimeoutMs: 20,
        killGraceMs: 50,
        spawnChild: () => {
          const mine = workers[loginId]!;
          if (mine.some((worker) => worker.alive)) overlaps++;
          const plan = starts[loginId]!;
          const worker = new FakeWorker(plan[Math.min(mine.length, plan.length - 1)]!, exitMs);
          mine.push(worker);
          events.push(`fork ${loginId}`);
          return worker;
        },
        onConnectionError: (error) => {
          const target = { ownerMatrixUserId, loginId };
          reportConnectionError(target, error);
        }
      }),
    onStartFailed: (target, error) =>
      reportFailedStart(target, error, { onSessionRefused, reconnectSupervisor: supervisor })
  });
  const reportConnectionError = (target: ReconnectTarget, error: Error): void => {
    events.push(`connection error ${target.loginId}`);
    if ("refusal" in error) onSessionRefused(target, error.refusal as SessionRefusal);
    else {
      manager.failSession(target.loginId, error.message);
      supervisor.notifyConnectionLost(target);
    }
  };
  const supervisor: ReconnectSupervisor = new ReconnectSupervisor({
    baseDelayMs: 5,
    maxDelayMs: 20,
    maxAttempts,
    logger,
    reconnect: async ({ ownerMatrixUserId, loginId }) => {
      await manager.reconnectSession(ownerMatrixUserId, loginId);
    },
    onGiveUp: (target) => void sendSessionDownNotice(noticeOptions(target), "gave up")
  });
  t.after(async () => {
    supervisor.cancelAll();
    await manager.stopAllSessions();
    await rm(profileRoot, { recursive: true });
  });
  const status = async (name: string) => await manager.getStatus(`@${name}:localhost`);
  const until = async (condition: () => boolean | Promise<boolean>) => {
    for (let i = 0; !(await condition()); i++) {
      assert.ok(i < 1_000, "timeout");
      await sleep(5);
    }
  };
  return { logins, manager, supervisor, workers, notices, events, logged, status, until, overlaps: () => overlaps };
}

for (const failure of ["crash", "killed", "hang", "spawn error", { fatal: "no space left on device" }] as const) {
  void test(`a stored session is started again after: ${JSON.stringify(failure)}`, async (t) => {
    const s = await setup(t, { alice: [failure, failure, "ready"] }, { exitMs: 20 });
    const [started] = await s.manager.startStoredSessions();
    assert.equal(started?.sessionStatus, "error");
    await s.until(async () => (await s.status("alice"))?.sessionStatus === "running");
    await sleep(100); // nothing that comes late from the failed workers stops the new one
    assert.equal(s.workers.alice!.length, 3);
    assert.equal((await s.status("alice"))?.sessionStatus, "running");
    assert.equal(s.overlaps(), 0, "never two workers with the same profile");
    assert.ok(!s.events.includes("connection error alice"), "a failed start is not a lost connection");
    assert.deepEqual(s.notices, []);
    assert.match(s.logged.join(""), /Failed to restore Threema session/);
  });
}

void test("a session that never starts is given up with one notice", async (t) => {
  const s = await setup(t, { alice: ["crash"] });
  await s.manager.startStoredSessions();
  await s.until(() => s.notices.length > 0);
  await sleep(100);
  assert.deepEqual(s.notices, ["alice: gave up"]);
  assert.equal(s.workers.alice!.length, 1 + 3);
  assert.equal((await s.status("alice"))?.loginStatus, "paired");
});

for (const [name, fatal, notice, loginStatus] of [
  ["a removed device", "Threema refused the session: client-was-dropped", /removed in the Threema app/, "error"],
  ["a wrong password", "Key storage cannot be decrypted, wrong password?", /password.*administrator/, "paired"],
  ["a damaged profile", "Key storage contents are malformed or invalid", /damaged.*!threema pair/, "paired"]
] as const) {
  void test(`${name} is reported once and not tried again`, async (t) => {
    const s = await setup(t, { alice: [{ fatal }] });
    await s.manager.startStoredSessions();
    await sleep(150);
    assert.equal(s.workers.alice!.length, 1);
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0]!, notice);
    assert.equal((await s.status("alice"))?.loginStatus, loginStatus);
  });
}

void test("a lost profile is reported once and not tried again", async (t) => {
  const s = await setup(t, { alice: ["ready"] }, { lost: ["alice"] });
  await s.manager.startStoredSessions();
  await sleep(150);
  assert.equal(s.workers.alice!.length, 0);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0]!, /not found.*!threema pair/);
  assert.match((await s.status("alice"))?.lastError ?? "", /not found/);
  assert.equal((await s.status("alice"))?.loginStatus, "paired", "a storage that comes back is used at the next start");
});

void test("a refusal at a later attempt ends the attempts", async (t) => {
  const s = await setup(t, { alice: ["crash", { fatal: "Threema refused the session: client-was-dropped" }] });
  await s.manager.startStoredSessions();
  await s.until(() => s.notices.length > 0);
  await sleep(100);
  assert.equal(s.workers.alice!.length, 2);
  assert.equal(s.notices.length, 1);
});

void test("a worker process that could not be started is not waited for, nor logged as one that does not end", async (t) => {
  const s = await setup(t, { alice: ["spawn error"] }, { maxAttempts: 0 });
  await s.manager.startStoredSessions();
  await sleep(150); // SIGKILL would come after 50 ms, the end of the wait after 100 ms
  assert.doesNotMatch(s.logged.join(""), /SIGKILL/);
  assert.equal((await s.status("alice"))?.endReason, undefined);
});

void test("no new worker starts as long as the old one exists, and the user learns why", async (t) => {
  const s = await setup(t, { alice: ["hang", "ready"], bob: ["ready"] }, { exitMs: 700 });
  await s.manager.startStoredSessions();
  await s.until(async () => (await s.status("alice"))?.endReason !== undefined);
  assert.match((await s.status("alice"))!.endReason!, /^The process of your previous Threema session has not ended/);
  const client = await s.manager.getClient("@alice:localhost", "alice");
  await assert.rejects(client.startPairing({ keyStoragePassword: "x" }), /has not ended yet.*try this again/);
  assert.equal(s.workers.alice!.length, 1);
  assert.equal((await s.status("bob"))?.sessionStatus, "running");

  await s.until(async () => (await s.status("alice"))?.sessionStatus === "running");
  assert.equal((await s.status("alice"))?.endReason, undefined);
  assert.equal(s.overlaps(), 0);
  assert.equal(s.workers.alice!.length, 2);
  assert.deepEqual(s.notices, [], "not given up, however long it takes");
  assert.match(s.logged.join(""), /does not end/);
});

/** Starts the stored sessions, and tells what they do when the bridge accepts events from Matrix. */
async function startUntilAccepting(s: Awaited<ReturnType<typeof setup>>, names: readonly string[]) {
  const accepting = Promise.withResolvers<number>();
  const startedAt = performance.now();
  let calls = 0;
  const all = s.manager.startStoredSessions(() => {
    calls++;
    accepting.resolve(performance.now() - startedAt);
  });
  const afterMs = await accepting.promise;
  const states = await Promise.all(names.map(async (name) => (await s.status(name))?.sessionStatus));
  return { afterMs, states, all, calls: () => calls };
}

const stillLoading = (s: Awaited<ReturnType<typeof setup>>) =>
  s.logged
    .map((line) => JSON.parse(line) as { level: number; loginId?: string; msg: string })
    .filter(({ msg }) => msg.startsWith("A Threema session is still loading"))
    .map(({ level, loginId }) => [level, loginId]);

for (const hanging of [["hangs"], ["hangs", "hangs2", "hangs3", "hangs4"]]) {
  void test(`the bridge accepts events after the limit while ${hanging.length} session(s) hang`, async (t) => {
    const names = [...hanging, "works", "works2"];
    const starts = Object.fromEntries(
      names.map((name): [string, Start[]] => [name, [name.startsWith("w") ? "ready" : "hang"]])
    );
    const s = await setup(t, starts, { startupTimeoutMs: 1_500, startLimitMs: 600, maxAttempts: 0 });
    const { afterMs, states, all, calls } = await startUntilAccepting(s, names);
    assert.ok(afterMs >= 590 && afterMs < 1_000, `after ${afterMs} ms`);
    assert.deepEqual(states, [...hanging.map(() => "starting"), "running", "running"]);
    assert.deepEqual(
      stillLoading(s),
      hanging.map((name) => [40, name])
    );

    const client = await s.manager.getClient("@hangs:localhost", "hangs");
    for (let i = 0; i < 2; i++) {
      await assert.rejects(client.sendTextMessage({ conversationId: "x", text: "x" }), /session is still starting/);
    }
    assert.deepEqual(
      (await all).map(({ sessionStatus }) => sessionStatus),
      [...hanging.map(() => "error"), "running", "running"]
    );
    assert.equal(calls(), 1);
  });
}

void test("a session that is only slow holds up the events until it runs, if that is before the limit", async (t) => {
  const s = await setup(t, { slow: ["slow"], works: ["ready"] }, { startupTimeoutMs: 5_000 });
  const { afterMs, states, all, calls } = await startUntilAccepting(s, ["slow", "works"]);
  assert.ok(afterMs >= 290 && afterMs < 2_000, `after ${afterMs} ms`);
  assert.deepEqual(states, ["running", "running"]);
  await all;
  assert.equal(calls(), 1);
  assert.deepEqual(stillLoading(s), []);
});

void test("a session that is slower than the limit runs later without another attempt", async (t) => {
  const s = await setup(t, { slow: ["slow"] }, { startupTimeoutMs: 5_000, startLimitMs: 100 });
  const { states, all } = await startUntilAccepting(s, ["slow"]);
  assert.deepEqual(states, ["starting"]);
  assert.equal((await all)[0]?.sessionStatus, "running");
  assert.equal(s.workers.slow!.length, 1);
});

void test("however many sessions hang, a slow one after them runs before the limit", async (t) => {
  const names = ["h1", "h2", "h3", "h4", "h5", "slow"];
  const starts = Object.fromEntries(
    names.map((name): [string, Start[]] => [name, [name === "slow" ? "slow" : "hang"]])
  );
  const s = await setup(t, starts, { startupTimeoutMs: 2_000, startLimitMs: 1_200, maxAttempts: 0 });
  const { states } = await startUntilAccepting(s, names);
  assert.equal(states.at(-1), "running");
});

void test("a session is starting also before it has a worker", async (t) => {
  const s = await setup(t, { alice: ["ready"] }, { startLimitMs: 50, prepareMs: () => 200 });
  const { states, all } = await startUntilAccepting(s, ["alice"]);
  assert.deepEqual([states, s.workers.alice!.length], [["starting"], 0]);
  const client = await s.manager.getClient("@alice:localhost", "alice");
  const send = async () => await client.sendTextMessage({ conversationId: "x", text: "x" });
  await assert.rejects(send(), /session is still starting/);
  assert.equal((await all)[0]?.sessionStatus, "running");
  await s.manager.stopSession("@alice:localhost");
  await assert.rejects(send(), /session is not active/);
});

void test("a session that its user removes while it is loading is not logged as a failure", async (t) => {
  const s = await setup(t, { alice: ["hang"] }, { startupTimeoutMs: 5_000, startLimitMs: 50 });
  const { all } = await startUntilAccepting(s, ["alice"]);
  assert.equal(await s.manager.unpairUser("@alice:localhost"), true);
  await all;
  assert.doesNotMatch(s.logged.join(""), /Failed to restore/);
});

void test("without stored sessions, the bridge accepts events at once", async (t) => {
  const { afterMs } = await startUntilAccepting(await setup(t, {}), []);
  assert.ok(afterMs < 1_000);
});

void test("a login that hangs does not hold up the next one", async (t) => {
  const s = await setup(t, { hangs: ["hang", "ready"], works: ["ready"] }, { startupTimeoutMs: 400, startLimitMs: 80 });
  const starting = s.manager.startStoredSessions();
  await s.until(async () => (await s.status("works"))?.sessionStatus === "running");
  assert.equal((await s.status("hangs"))?.sessionStatus, "starting");
  assert.deepEqual(
    (await starting).map(({ loginId, sessionStatus }) => [loginId, sessionStatus]),
    [
      ["hangs", "error"],
      ["works", "running"]
    ]
  );
  await s.until(async () => (await s.status("hangs"))?.sessionStatus === "running");
  assert.equal(s.workers.works!.length, 1);
});

void test("logins start one after the other as long as none is slow", async (t) => {
  const s = await setup(t, { first: ["crash"], second: ["ready"] }, { maxAttempts: 0 });
  await s.manager.startStoredSessions();
  assert.deepEqual(
    s.events.filter((event) => event.startsWith("fork")),
    ["fork first", "fork second"]
  );
});

for (const how of ["stopSession", "stopAllSessions", "unpairUser"] as const) {
  void test(`a start that ${how} ends is not tried again`, async (t) => {
    const s = await setup(t, { alice: ["hang"], bob: ["ready"] }, { startupTimeoutMs: 5_000 });
    const starting = s.manager.startStoredSessions();
    await s.until(() => s.workers.alice!.length === 1);
    await s.manager[how]("@alice:localhost");
    await starting;
    await sleep(100);
    assert.equal(s.workers.alice!.length, 1);
    assert.equal(s.workers.bob!.length, how === "stopAllSessions" ? 0 : 1);
    assert.doesNotMatch(s.logged.join(""), /Scheduling Threema session reconnect/);
  });
}

for (const how of ["completePairing", "stopSession", "unpairUser", "stopAllSessions"] as const) {
  void test(`a retry that has no worker yet is ended by ${how}`, async (t) => {
    let prepareMs = 0;
    const s = await setup(t, { alice: ["crash", "ready"] }, { prepareMs: () => prepareMs });
    await s.manager.startStoredSessions();
    prepareMs = 80;
    await s.until(() => s.events.filter((event) => event === "prepare").length === 2);
    prepareMs = 0;
    const target = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
    if (how === "completePairing") {
      await s.supervisor.startInstead(target, () => s.manager.completePairing(target.ownerMatrixUserId));
    } else {
      s.supervisor.cancel("alice");
      await s.manager[how](target.ownerMatrixUserId);
    }
    await sleep(150);
    const wanted = how === "completePairing" ? 1 : 0;
    assert.equal(s.workers.alice!.length, 1 + wanted, "the retry starts no worker");
    assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, wanted);
    assert.equal(s.overlaps(), 0);
    assert.deepEqual(s.notices, []);
    if (wanted) assert.equal((await s.status("alice"))?.sessionStatus, "running");
  });
}

void test("a worker that gets ready while it is being stopped is not used", async (t) => {
  const s = await setup(t, { alice: ["hang"] }, { startupTimeoutMs: 5_000, exitMs: 20 });
  const starting = s.manager.startStoredSessions();
  await s.until(() => s.workers.alice!.length === 1);
  const stopping = s.manager.stopSession("@alice:localhost");
  await sleep(5);
  s.workers.alice![0]!.emit("message", { kind: "event", type: "ready" });
  assert.equal((await starting)[0]?.sessionStatus, "error");
  await stopping;
  assert.ok(!s.events.includes("attach"));
  assert.equal((await s.status("alice"))?.sessionStatus, "stopped");
});

for (const [name, plan] of [
  ["runs", ["ready"]],
  ["has failed", ["crash", "ready"]]
] as const) {
  void test(`two restarts at the same time leave one worker: the session ${name}`, async (t) => {
    const s = await setup(t, { alice: [...plan] }, { exitMs: 20, prepareMs: () => 5 });
    await s.manager.startStoredSessions();
    s.supervisor.cancel("alice");
    const before = s.events.filter((event) => event === "attach").length;
    const restart = () => s.manager.reconnectSession("@alice:localhost", "alice");
    const first = restart();
    await sleep(3);
    // The last one stops a start that is still running, so the others may fail.
    await Promise.allSettled([first, restart(), s.manager.completePairing("@alice:localhost")]);
    assert.equal((await s.status("alice"))?.sessionStatus, "running");
    assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, 1);
    assert.equal(s.overlaps(), 0);
    assert.equal(s.events.filter((event) => event === "attach").length - before, 1);
    await s.manager.stopAllSessions();
    assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, 0, "the worker that is left is known");
  });
}

for (const how of ["stopSession", "unpairUser"] as const) {
  void test(`${how} that takes long does not forget the session that replaced the old one`, async (t) => {
    const profileRoot = await mkdtemp(path.join(tmpdir(), "failed-start-"));
    t.after(() => rm(profileRoot, { recursive: true }));
    const logins = new InMemoryUserLoginStore({ profileRoot });
    await logins.createUserLogin({ ownerMatrixUserId: "@alice:localhost", loginId: "alice" });
    const stopMs = [0, 30];
    let running = 0;
    const manager = new BridgeSessionManager({
      logins,
      clientFactory: () => {
        let loaded = false;
        return {
          hasIdentity: () => Promise.resolve(true),
          loadExistingIdentity: () => {
            loaded = true;
            running++;
            return Promise.resolve({ profileDir: "" });
          },
          disconnect: async () => {
            if (loaded) running--;
            loaded = false;
            await sleep(stopMs.shift() ?? 0);
          }
        } as unknown as ThreemaBridgeClient;
      }
    });
    await manager.startSession("@alice:localhost");
    const quick = manager.reconnectSession("@alice:localhost");
    await Promise.all([quick, manager[how]("@alice:localhost")]);
    assert.equal(running, how === "unpairUser" ? 0 : 1);
    assert.equal(
      (await manager.getStatus("@alice:localhost"))?.sessionStatus,
      how === "unpairUser" ? undefined : "running"
    );
    await manager.stopAllSessions();
    assert.equal(running, 0);
  });
}

void test("unpairing ends a retry that read the login just before its deletion", async (t) => {
  const s = await setup(t, { alice: ["crash", "ready"] });
  await s.manager.startStoredSessions();
  const remove = s.logins.deleteUserLogin.bind(s.logins);
  t.mock.method(s.logins, "deleteUserLogin", async (loginId: string) => {
    s.manager.reconnectSession("@alice:localhost", "alice").catch(() => {});
    await s.until(() => s.workers.alice!.length === 2);
    await remove(loginId);
  });
  const deps = { sessionManager: s.manager, reconnectSupervisor: s.supervisor };
  assert.equal(await unpairLogin("@alice:localhost", deps), true);
  await sleep(100);
  assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, 0);
  assert.equal(s.workers.alice!.length, 2);
  assert.deepEqual(s.notices, []);
});

void test("the session starts again if the login cannot be deleted, unless it was already down for good", async (t) => {
  const s = await setup(t, { alice: ["ready"] });
  await s.manager.startStoredSessions();
  const remove = t.mock.method(s.logins, "deleteUserLogin", () => Promise.reject(new Error("no database")));
  const deps = { sessionManager: s.manager, reconnectSupervisor: s.supervisor };
  await assert.rejects(unpairLogin("@alice:localhost", deps), /no database/);
  await sleep(50);
  assert.equal((await s.status("alice"))?.sessionStatus, "running");
  assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, 1);

  await s.manager.endSession("alice", "refused", false);
  await assert.rejects(unpairLogin("@alice:localhost", deps), /no database/);
  await sleep(50);
  assert.equal(s.workers.alice!.length, 2);
  remove.mock.restore();
  assert.equal(await unpairLogin("@alice:localhost", deps), true);
  assert.equal(s.workers.alice!.filter((worker) => worker.alive).length, 0);
});

for (const [name, start, unpairFails, forks, notices] of [
  ["works", "crash", undefined, 1, 0],
  ["fails, the login stays", "crash", "before the login is removed", 4, 1],
  ["fails, the login is gone", "crash", "after the login is removed", 1, 0],
  [
    "fails for a login that needs a new pairing",
    { fatal: "Threema refused the session: client-was-dropped" },
    "before the login is removed",
    1,
    1
  ]
] as const) {
  void test(`unpairing during the retries: it ${name}`, async (t) => {
    const s = await setup(t, { alice: [start] });
    await s.manager.startStoredSessions();
    if (unpairFails !== undefined) {
      t.mock.method(s.manager, "unpairUser", async () => {
        if (unpairFails.startsWith("after")) await s.logins.deleteUserLogin("alice");
        throw new Error("no permission");
      });
    }
    const deps = { sessionManager: s.manager, reconnectSupervisor: s.supervisor };
    const unpairing = unpairLogin("@alice:localhost", deps);
    if (unpairFails === undefined) assert.equal(await unpairing, true);
    else await assert.rejects(unpairing, /no permission/);
    await sleep(200);
    assert.equal(s.workers.alice!.length, forks);
    assert.equal(s.notices.length, notices);
    const scheduled = s.logged.filter((line) => line.includes("Scheduling Threema session reconnect")).length;
    assert.equal(scheduled, forks === 4 ? 1 + 3 : start === "crash" ? 1 : 0);
  });
}

void test("a session that was given up is not started again by an unpairing that fails", async (t) => {
  const s = await setup(t, { alice: ["crash"] });
  await s.manager.startStoredSessions();
  await s.until(() => s.notices.length === 1);
  t.mock.method(s.manager, "unpairUser", () => Promise.reject(new Error("no permission")));
  await assert.rejects(
    unpairLogin("@alice:localhost", { sessionManager: s.manager, reconnectSupervisor: s.supervisor })
  );
  await sleep(150);
  assert.equal(s.workers.alice!.length, 4);
  assert.equal(s.notices.length, 1);
});
