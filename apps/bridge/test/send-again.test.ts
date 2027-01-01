import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Deletion, Edit, setup, TO_CHAT_SERVER, until, type Handle } from "./_outgoing-queue.js";

/** The state after a start with unsent messages 1 and 2: held back until the bridge has decided. */
function setupLeftOver(times?: object) {
  const s = setup(times);
  s.setHeldBack(true);
  return s;
}

void describe("new messages while old ones are sent again", () => {
  void test("go out behind the old ones, once the backlog is processed", async () => {
    const { schedule, connect, message, sendAgain, setHeldBack, endBacklog, wire, attempts, checksNeeded } =
      setupLeftOver({ gateMs: 5000 });
    connect();
    void schedule(message(3n));
    void schedule(message(4n));
    assert.equal(checksNeeded(), 1); // the bridge is asked once
    sendAgain(message(1n));
    sendAgain(message(2n));
    setHeldBack(false);
    await delay(30);
    assert.deepEqual(wire, []); // the backlog can contain the confirmation
    endBacklog();
    await until(() => wire.length === 4);
    assert.deepEqual(wire, ["message 1", "message 2", "message 3", "message 4"]);
    assert.deepEqual(attempts, [1n, 2n]);
    await schedule(message(5n)); // the gate is open now
    assert.equal(wire.at(-1), "message 5");
  });

  void test("wait only for a moment, and the clock runs only with a connection", async () => {
    const { schedule, connect, message, sendAgain, setHeldBack, wire, checksNeeded } = setupLeftOver();
    void schedule(message(3n));
    await delay(80);
    connect();
    await delay(15);
    assert.deepEqual(wire, []);
    await until(() => wire.length === 1);
    void schedule(message(4n));
    assert.equal(checksNeeded(), 2);
    sendAgain(message(1n));
    setHeldBack(false);
    await until(() => wire.length === 3); // the backlog took too long
    assert.deepEqual(wire, ["message 3", "message 1", "message 4"]);
  });

  void test("wait anew after each login, as the backlog starts anew too", async () => {
    const { schedule, connect, message, wire } = setupLeftOver({ gateMs: 100 });
    void schedule(message(3n));
    const first = connect();
    await delay(70);
    first.end();
    connect();
    await delay(60);
    assert.deepEqual(wire, []);
    await until(() => wire.length === 1);
  });

  void test("stay behind the old ones if the connection ends meanwhile, also between two connections", async () => {
    const { schedule, connect, message, sendAgain, setHeldBack, setBetween, endBacklog, wire } = setupLeftOver({
      gateMs: 5000
    });
    endBacklog();
    const first = connect();
    void schedule(message(3n));
    first.end();
    setBetween(true);
    sendAgain(message(1n));
    sendAgain(message(2n));
    setHeldBack(false);
    void schedule(message(4n));
    await delay(20);
    assert.deepEqual(wire, []);
    const login = Promise.withResolvers<void>();
    const second = connect(login.promise);
    await delay(20);
    login.resolve();
    await delay(20); // logged in, but upstream still takes no tasks
    assert.deepEqual(wire, []);
    second.end();
    setBetween(false);
    connect();
    await until(() => wire.length === 4);
    assert.deepEqual(wire, ["message 1", "message 2", "message 3", "message 4"]);
  });

  void test("do not hold up edits and deletions of other messages, but keep their own behind them", async () => {
    const { schedule, connect, message, send, setHeldBack, endBacklog, wire } = setupLeftOver({ gateMs: 5000 });
    endBacklog();
    connect();
    void schedule(message(3n));
    void schedule(new Edit(3n, send("edit 3")));
    await schedule(new Edit(9n, send("edit 9")));
    await schedule(new Deletion(8n, send("deletion 8")));
    assert.deepEqual(wire, ["edit 9", "deletion 8"]);
    setHeldBack(false);
    await until(() => wire.length === 4);
    assert.deepEqual(wire.slice(2), ["message 3", "edit 3"]);
  });

  void test("are not sent if they are deleted before", async () => {
    const { schedule, connect, message, send, setHeldBack, endBacklog, wire, isSending } = setupLeftOver();
    endBacklog();
    connect();
    void schedule(message(3n));
    assert.ok(isSending(3n));
    await schedule(new Deletion(3n, send("deletion 3")));
    assert.ok(!isSending(3n));
    setHeldBack(false);
    await schedule(message(4n));
    assert.deepEqual(wire, ["message 4"]);
  });

  void test("stay for the next start if the bridge stops, also if their time is up", async () => {
    const { schedule, connect, message, setHeldBack, freeze, wire } = setupLeftOver();
    connect();
    void schedule(message(3n));
    freeze();
    await delay(80);
    setHeldBack(false);
    await delay(20);
    assert.deepEqual(wire, []);
  });
});

void describe("a message that is sent again", () => {
  void test("is deleted in Threema too, as somebody can have it from the last session", async () => {
    const { schedule, connect, message, send, sendAgain, wire, getLost } = setupLeftOver();
    connect();
    sendAgain(message(1n));
    await schedule(new Deletion(1n, send("deletion 1")));
    assert.deepEqual([wire, getLost(1n)], [["deletion 1"], { written: true }]);
  });

  void test("counts as possibly arrived if it is given up before anything was sent", async () => {
    const { schedule, connect, message, send, sendAgain, endBacklog, wire, getLost } = setupLeftOver();
    endBacklog();
    connect();
    sendAgain(
      message(1n, async () => {
        throw new Error("HTTP 503");
      })
    );
    await until(() => getLost(1n) !== undefined);
    assert.deepEqual(getLost(1n), { written: true });
    await schedule(new Deletion(1n, send("deletion 1")));
    assert.deepEqual(wire, ["deletion 1"]);
  });

  void test("is not sent if the backlog contains its confirmation", async () => {
    const { connect, message, sendAgain, setHeldBack, endBacklog, wire, attempts, isSending } = setupLeftOver();
    connect();
    const old = message(1n);
    sendAgain(old);
    setHeldBack(false);
    old.view.deliveredAt = new Date();
    endBacklog();
    await until(() => !isSending(1n));
    assert.deepEqual([wire, attempts], [[], []]);
  });

  void test("uses up an attempt once per session, only after the login, and only then is sent", async () => {
    const { connect, message, sendAgain, endBacklog, wire, attempts, hooks } = setupLeftOver();
    let save = () => {};
    hooks.onSendingAgain = (id) => {
      attempts.push(id);
      return new Promise((resolve) => (save = resolve));
    };
    endBacklog();
    const firstLogin = Promise.withResolvers<void>();
    const first = connect(firstLogin.promise);
    sendAgain(message(1n));
    await delay(20);
    assert.deepEqual(attempts, []);
    firstLogin.resolve();
    await until(() => attempts.length === 1);
    assert.deepEqual(wire, []);
    first.end();
    const login = Promise.withResolvers<void>();
    connect(login.promise);
    await delay(20);
    assert.deepEqual([wire, attempts], [[], [1n]]);
    login.resolve();
    save();
    await until(() => wire.length === 1);
    assert.deepEqual([wire, attempts], [["message 1"], [1n]]);
  });

  for (const how of ["fails", "hangs"]) {
    void test(`waits only once per session if saving an attempt ${how}`, async () => {
      const { connect, message, sendAgain, endBacklog, wire, attempts, hooks } = setupLeftOver({ saveMs: 100 });
      hooks.onSendingAgain = async (id) => {
        attempts.push(id);
        if (how === "fails") throw new Error("no database");
        await new Promise(() => {});
      };
      for (const id of [1n, 2n, 3n, 4n]) sendAgain(message(id));
      endBacklog();
      connect();
      const startedAt = Date.now();
      await until(() => wire.length === 4);
      assert.ok(Date.now() - startedAt < 180);
      assert.deepEqual(attempts, [1n, 2n, 3n, 4n], "tried all the same");
    });
  }

  void test("does not wait for ever for the backlog", async () => {
    const { connect, message, sendAgain, setHeldBack, wire } = setupLeftOver({ backlogMs: 30 });
    connect();
    sendAgain(message(1n));
    setHeldBack(false);
    await until(() => wire.length === 1);
  });

  void test("keeps its place if the connection ends while it is sent", async () => {
    const { schedule, connect, message, sendAgain, setHeldBack, endBacklog, wire } = setupLeftOver();
    endBacklog();
    let isFirst = true;
    let current = connect();
    sendAgain(
      message(1n, async (handle: Handle & { ended?: Promise<never> }) => {
        await handle._write(TO_CHAT_SERVER);
        wire.push("message 1");
        if (!isFirst) return;
        isFirst = false;
        current.end();
        await handle.ended;
      })
    );
    sendAgain(message(2n));
    setHeldBack(false);
    void schedule(message(3n));
    await until(() => !current.isOpen());
    current = connect();
    await until(() => wire.length === 4);
    assert.deepEqual(wire, ["message 1", "message 1", "message 2", "message 3"]);
  });
});
