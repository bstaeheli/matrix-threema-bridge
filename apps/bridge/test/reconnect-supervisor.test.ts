import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconnectSupervisor, type ReconnectTarget } from "../src/session/ReconnectSupervisor.js";
import { SessionRefusedError } from "../src/session/sessionRefusal.js";
import { PairingInProgressError } from "../src/threema/ThreemaBridgeClient.js";

// ---------------------------------------------------------------------------
// FakeClock — a controllable timer source. setTimeout records the callback and
// its delay; fireNext() runs the single pending callback. No real time passes.
// ---------------------------------------------------------------------------

interface PendingTimer {
  id: number;
  callback: () => void;
  delay: number;
}

class FakeClock {
  #seq = 0;
  public pending: PendingTimer[] = [];

  public readonly setTimeoutFn = (callback: () => void, delay: number): ReturnType<typeof setTimeout> => {
    const id = ++this.#seq;
    this.pending.push({ id, callback, delay });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  public readonly clearTimeoutFn = (handle: ReturnType<typeof setTimeout>): void => {
    const id = handle as unknown as number;
    this.pending = this.pending.filter((t) => t.id !== id);
  };

  /** Run the single pending timer and let async work settle. */
  public async fireNext(): Promise<void> {
    assert.equal(this.pending.length, 1, `expected exactly one pending timer, got ${this.pending.length}`);
    const timer = this.pending.shift()!;
    timer.callback();
    await flushMicrotasks();
  }
}

/** Yield enough microtask turns for an async #run to settle and reschedule. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

const TARGET: ReconnectTarget = { ownerMatrixUserId: "@user:localhost", loginId: "login-1" };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

void test("notifyConnectionLost schedules one reconnect at the base delay and clears on success", async () => {
  const clock = new FakeClock();
  const calls: ReconnectTarget[] = [];
  const supervisor = new ReconnectSupervisor({
    reconnect: (target) => {
      calls.push(target);
      return Promise.resolve();
    },
    baseDelayMs: 10,
    maxDelayMs: 100,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending.length, 1);
  assert.equal(clock.pending[0]!.delay, 10, "first retry uses the base delay");

  await clock.fireNext();

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], TARGET);
  assert.equal(clock.pending.length, 0, "successful reconnect schedules nothing further");
});

void test("repeated failures back off exponentially (capped) then give up at maxAttempts", async () => {
  const clock = new FakeClock();
  const givenUp: ReconnectTarget[] = [];
  let attempts = 0;
  const supervisor = new ReconnectSupervisor({
    reconnect: () => {
      attempts++;
      return Promise.reject(new Error("still down"));
    },
    onGiveUp: (target) => givenUp.push(target),
    baseDelayMs: 10,
    maxDelayMs: 50,
    maxAttempts: 4,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  const observedDelays: number[] = [];
  supervisor.notifyConnectionLost(TARGET);

  // Fire each scheduled retry; record its delay before firing.
  for (let i = 0; i < 4; i++) {
    assert.equal(clock.pending.length, 1, `attempt ${i + 1} should have one pending timer`);
    observedDelays.push(clock.pending[0]!.delay);
    await clock.fireNext();
  }

  // 10, 20, 40, then capped at 50.
  assert.deepEqual(observedDelays, [10, 20, 40, 50]);
  assert.equal(attempts, 4, "reconnect attempted exactly maxAttempts times");
  assert.equal(clock.pending.length, 0, "after giving up nothing remains scheduled");
  assert.deepEqual(givenUp, [TARGET], "reported exactly once");
});

void test("a loss that is reported twice does not start a new round once the limit is reached", async () => {
  const clock = new FakeClock();
  let now = 0;
  let forks = 0;
  let givenUp = 0;
  const supervisor = new ReconnectSupervisor({
    reconnect: () => Promise.resolve(void forks++),
    onGiveUp: () => givenUp++,
    baseDelayMs: 10,
    maxDelayMs: 1_000,
    maxAttempts: 3,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    now: () => now
  });
  const loseTwice = () => {
    supervisor.notifyConnectionLost(TARGET); // connection error
    supervisor.notifyConnectionLost(TARGET); // exit of the same worker
  };
  loseTwice();
  for (let i = 0; i < 3; i++) {
    await clock.fireNext(); // the session starts, and dies at once
    loseTwice();
  }
  now += 1_000_000;
  supervisor.notifyConnectionLost(TARGET); // the exit can also come much later
  assert.equal(forks, 3);
  assert.equal(givenUp, 1);
  assert.equal(clock.pending.length, 0);

  // Pairing again starts from the beginning.
  await supervisor.startInstead(TARGET, () => Promise.resolve());
  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending[0]!.delay, 10);
});

void test("attempts during a pairing do not count", async () => {
  const clock = new FakeClock();
  let pairing = true;
  let reconnected = false;
  const supervisor = new ReconnectSupervisor({
    reconnect: () => {
      if (pairing) return Promise.reject(new PairingInProgressError("login-1"));
      reconnected = true;
      return Promise.resolve();
    },
    baseDelayMs: 10,
    maxDelayMs: 1_000,
    maxAttempts: 2,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });
  supervisor.notifyConnectionLost(TARGET);
  for (let i = 0; i < 5; i++) await clock.fireNext();
  assert.equal(clock.pending[0]!.delay, 1_000);
  pairing = false;
  await clock.fireNext();
  assert.equal(reconnected, true);
});

void test("coalesces multiple loss notifications while a reconnect is pending", async () => {
  const clock = new FakeClock();
  let attempts = 0;
  const supervisor = new ReconnectSupervisor({
    reconnect: () => {
      attempts++;
      return Promise.resolve();
    },
    baseDelayMs: 10,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  // A single drop can surface as both a connectionError event and a child exit.
  supervisor.notifyConnectionLost(TARGET);
  supervisor.notifyConnectionLost(TARGET);
  supervisor.notifyConnectionLost(TARGET);

  assert.equal(clock.pending.length, 1, "only one reconnect should be scheduled");

  await clock.fireNext();
  assert.equal(attempts, 1);
});

void test("a session that dies soon after each start keeps the backoff and the retry limit", async () => {
  const clock = new FakeClock();
  const supervisor = new ReconnectSupervisor({
    reconnect: () => Promise.resolve(),
    baseDelayMs: 10,
    maxAttempts: 4,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    now: () => 0
  });
  const delays: number[] = [];
  for (let i = 0; i < 4; i++) {
    supervisor.notifyConnectionLost(TARGET);
    delays.push(clock.pending[0]!.delay);
    await clock.fireNext();
  }
  assert.deepEqual(delays, [10, 20, 40, 80]);
  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending.length, 0, "gives up");
});

void test("a refused session is not retried", async () => {
  const clock = new FakeClock();
  const refused = new SessionRefusedError("client-was-dropped");
  const supervisor = new ReconnectSupervisor({
    // The refusal is reported before the start fails.
    reconnect: () => {
      supervisor.cancel(TARGET.loginId);
      return Promise.reject(refused);
    },
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });
  supervisor.notifyConnectionLost(TARGET);
  await clock.fireNext();
  assert.equal(clock.pending.length, 0);
  await assert.rejects(
    supervisor.startInstead(TARGET, () => Promise.reject(refused)),
    SessionRefusedError
  );
  assert.equal(clock.pending.length, 0);
});

void test("a successful reconnect resets the backoff for a later loss", async () => {
  const clock = new FakeClock();
  let now = 0;
  let shouldFail = true;
  const supervisor = new ReconnectSupervisor({
    reconnect: () => (shouldFail ? Promise.reject(new Error("down")) : Promise.resolve()),
    baseDelayMs: 10,
    maxDelayMs: 1000,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    now: () => now
  });

  // First loss: one failure (delay 10) then a success (delay 20).
  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending[0]!.delay, 10);
  await clock.fireNext(); // fails -> attempts=1
  assert.equal(clock.pending[0]!.delay, 20);
  shouldFail = false;
  await clock.fireNext(); // succeeds
  assert.equal(clock.pending.length, 0);

  // A later loss must start from the base delay again, not the escalated one.
  shouldFail = true;
  now += 2000;
  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending[0]!.delay, 10, "backoff resets after a successful reconnect");
});

void test("cancel removes a pending reconnect", () => {
  const clock = new FakeClock();
  const supervisor = new ReconnectSupervisor({
    reconnect: () => Promise.resolve(),
    baseDelayMs: 10,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  supervisor.notifyConnectionLost(TARGET);
  assert.equal(clock.pending.length, 1);

  supervisor.cancel(TARGET.loginId);
  assert.equal(clock.pending.length, 0, "cancel clears the pending timer");
});

void test("startInstead drops a pending reconnect before the start and reconnects only if it fails", async () => {
  const clock = new FakeClock();
  const supervisor = new ReconnectSupervisor({
    reconnect: () => Promise.resolve(),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });
  const pendingDuringStart: number[] = [];

  supervisor.notifyConnectionLost(TARGET);
  const result = await supervisor.startInstead(TARGET, () => {
    pendingDuringStart.push(clock.pending.length);
    return Promise.resolve("started");
  });
  assert.equal(result, "started");
  assert.equal(clock.pending.length, 0);

  supervisor.notifyConnectionLost(TARGET);
  const failing = supervisor.startInstead(TARGET, () => {
    pendingDuringStart.push(clock.pending.length);
    return Promise.reject(new Error("load failed"));
  });
  await assert.rejects(failing, /load failed/);
  assert.equal(clock.pending.length, 1);
  assert.deepEqual(pendingDuringStart, [0, 0]);
});

void test("cancelAll removes pending reconnects for all logins", () => {
  const clock = new FakeClock();
  const supervisor = new ReconnectSupervisor({
    reconnect: () => Promise.resolve(),
    baseDelayMs: 10,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });

  supervisor.notifyConnectionLost({ ownerMatrixUserId: "@a:localhost", loginId: "a" });
  supervisor.notifyConnectionLost({ ownerMatrixUserId: "@b:localhost", loginId: "b" });
  assert.equal(clock.pending.length, 2);

  supervisor.cancelAll();
  assert.equal(clock.pending.length, 0);
});

void test("isReconnecting is true until the session is up or the attempts are used up", async () => {
  const clock = new FakeClock();
  let fails = true;
  const seen: boolean[] = [];
  const supervisor: ReconnectSupervisor = new ReconnectSupervisor({
    reconnect: () => {
      seen.push(supervisor.isReconnecting(TARGET.loginId));
      return fails ? Promise.reject(new Error("offline")) : Promise.resolve();
    },
    maxAttempts: 2,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn
  });
  assert.equal(supervisor.isReconnecting(TARGET.loginId), false);
  supervisor.notifyConnectionLost(TARGET);
  assert.equal(supervisor.isReconnecting(TARGET.loginId), true);
  await clock.fireNext();
  assert.equal(supervisor.isReconnecting(TARGET.loginId), true);
  await clock.fireNext();
  assert.deepEqual(seen, [true, true]);
  assert.equal(supervisor.isReconnecting(TARGET.loginId), false, "given up");

  supervisor.cancel(TARGET.loginId);
  fails = false;
  supervisor.notifyConnectionLost(TARGET);
  await clock.fireNext();
  assert.equal(supervisor.isReconnecting(TARGET.loginId), false, "up again");
});
