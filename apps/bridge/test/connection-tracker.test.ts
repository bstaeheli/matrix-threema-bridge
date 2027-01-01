import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ConnectionTracker } from "../src/session/ConnectionTracker.js";

const [CONNECTING, HANDSHAKE, PARTIALLY_CONNECTED, CONNECTED, DISCONNECTED] = [0, 1, 2, 3, 4];

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const notices = { count: 0 };
  const tracker = new ConnectionTracker(() => (notices.count += 1));
  const go = (...states: number[]) => states.forEach((state) => tracker.update(state));
  return {
    tracker,
    notices,
    go,
    /** Connections like those with a file whose upload always fails. */
    fail: (count: number) => {
      for (let i = 0; i < count; i++) {
        go(CONNECTING, HANDSHAKE, PARTIALLY_CONNECTED, CONNECTED, DISCONNECTED);
        t.mock.timers.tick(5_000);
      }
    },
    wait: (ms: number) => t.mock.timers.tick(ms)
  };
}

void test("an unknown state is not reported as connected", (t) => {
  const { tracker } = setup(t);
  assert.equal(tracker.status, undefined);
});

void test("a short interruption is only an interruption", (t) => {
  const { tracker, go, wait } = setup(t);
  go(DISCONNECTED, CONNECTING, HANDSHAKE, CONNECTED);
  assert.equal(tracker.status, "connected");
  wait(3_600_000);
  go(DISCONNECTED);
  assert.equal(tracker.status, "interrupted");
  go(CONNECTING, HANDSHAKE);
  assert.equal(tracker.status, "interrupted");
  go(CONNECTED);
  assert.equal(tracker.status, "connected");
});

void test("five connections in a row that end soon count as failing, also while the next one is up", (t) => {
  const { tracker, go, fail } = setup(t);
  fail(4);
  assert.equal(tracker.status, "interrupted");
  fail(1);
  assert.equal(tracker.status, "failing");
  go(CONNECTING, HANDSHAKE, CONNECTED);
  assert.equal(tracker.status, "failing");
});

void test("connections that end before the login to the server is complete count too", (t) => {
  const { tracker, go } = setup(t);
  for (let i = 0; i < 5; i++) go(CONNECTING, HANDSHAKE, DISCONNECTED);
  assert.equal(tracker.status, "failing");
});

void test("without internet it stays interrupted, however long that takes", (t) => {
  const { tracker, go, fail } = setup(t);
  for (let i = 0; i < 100; i++) go(CONNECTING, DISCONNECTED);
  assert.equal(tracker.status, "interrupted");
  fail(5);
  go(CONNECTING, DISCONNECTED);
  assert.equal(tracker.status, "interrupted");
});

void test("a connection that lasts a minute ends the failing state and the count", (t) => {
  const { tracker, go, fail, wait } = setup(t);
  fail(5);
  go(CONNECTING, HANDSHAKE, CONNECTED);
  wait(59_999);
  assert.equal(tracker.status, "failing");
  wait(1);
  assert.equal(tracker.status, "connected");
  go(DISCONNECTED);
  assert.equal(tracker.status, "interrupted");
  fail(4);
  assert.equal(tracker.status, "interrupted");
  fail(1);
  assert.equal(tracker.status, "failing");
});

const MINUTE = 60_000;

void test("a connection that keeps failing for 5 minutes is reported once, until one lasts an hour", (t) => {
  const { notices, go, fail, wait } = setup(t);
  fail(5);
  wait(4 * MINUTE);
  assert.equal(notices.count, 0);
  fail(100);
  assert.equal(notices.count, 1);
  go(CONNECTING, HANDSHAKE, CONNECTED);
  wait(59 * MINUTE);
  go(DISCONNECTED);
  fail(100);
  assert.equal(notices.count, 1, "the same problem");
  go(CONNECTING, HANDSHAKE, CONNECTED);
  wait(60 * MINUTE);
  go(DISCONNECTED);
  fail(100);
  assert.equal(notices.count, 2);
});

void test("nothing is reported if the failing ends in time, for a short interruption, or without internet", (t) => {
  const { notices, go, fail, wait } = setup(t);
  fail(5);
  go(CONNECTING, HANDSHAKE, CONNECTED);
  wait(10 * MINUTE);
  go(DISCONNECTED, CONNECTING, HANDSHAKE, CONNECTED);
  wait(10 * MINUTE);
  go(DISCONNECTED);
  fail(5);
  for (let i = 0; i < 200; i++) {
    go(CONNECTING, DISCONNECTED);
    wait(5_000);
  }
  assert.equal(notices.count, 0);
});
