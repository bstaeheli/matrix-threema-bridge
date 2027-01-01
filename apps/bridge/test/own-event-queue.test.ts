import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { HomeserverUnavailableError } from "../src/matrix/homeserverErrors.js";
import { OwnEventQueue } from "../src/session/OwnEventQueue.js";

const ALICE = "@alice:x";
const BOB = "@bob:x";

function setup(options: { readonly retryDelayMs?: number; readonly maxAgeMs?: number } = {}) {
  const logs: string[] = [];
  const contexts: unknown[] = [];
  const notices: { owner: string; body: string }[] = [];
  const done: string[] = [];
  const attempts: Record<string, number[]> = {};
  const homeserver = { fail: undefined as (() => Error) | undefined, noticesFail: 0, isUp: true };
  const log = (context: unknown, message?: string) => {
    contexts.push(context);
    logs.push(message ?? "");
  };
  const queue = new OwnEventQueue({
    logger: { warn: log, error: log },
    notifyOwner: (owner, body) => {
      if (homeserver.noticesFail-- > 0) return Promise.reject(new Error("away"));
      return Promise.resolve(void notices.push({ owner, body }));
    },
    homeserver: { isUp: () => Promise.resolve(homeserver.isUp) },
    retryDelayMs: options.retryDelayMs ?? 1,
    maxAgeMs: options.maxAgeMs ?? 5_000
  });
  const add = (owner: string, name: string, fail = () => homeserver.fail?.()) =>
    queue.add(owner, async () => {
      (attempts[name] ??= []).push(Date.now());
      await Promise.resolve();
      const error = fail();
      if (error !== undefined) throw error;
      done.push(name);
    });
  const addAfter = (ready: Promise<void>, name: string) =>
    queue.addAfter(ready, ALICE, () => Promise.resolve(void done.push(name)));
  return { queue, logs, contexts, notices, done, attempts, homeserver, add, addAfter };
}

const unavailable = () => new HomeserverUnavailableError("status 502");

async function until(condition: () => boolean) {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 1000, "timed out");
    await delay(5);
  }
}

void test("events wait for the homeserver and keep their order, without delaying other owners", async () => {
  const t = setup({ retryDelayMs: 5 });
  let away = true;
  for (const name of ["1", "2", "3"]) t.add(ALICE, name, () => (away ? unavailable() : undefined));
  t.add(BOB, "bob");
  await until(() => (t.attempts["1"]?.length ?? 0) >= 3);
  assert.deepEqual(t.done, ["bob"]);
  assert.equal(t.attempts["2"], undefined);
  away = false;
  await until(() => t.done.length === 4);
  assert.deepEqual(t.done, ["bob", "1", "2", "3"]);
  assert.deepEqual(t.notices, []);
});

void test("an attempt that fails during an outage gives a short line without a stack", async () => {
  const t = setup({ retryDelayMs: 5 });
  t.homeserver.fail = unavailable;
  t.add(ALICE, "1");
  await until(() => t.contexts.length > 0);
  t.homeserver.fail = undefined;
  const reason = "The homeserver did not carry out the request: status 502";
  assert.deepEqual(t.contexts[0], { reason, ownerMatrixUserId: ALICE, attempt: 0 });
});

void test("the pauses grow, and are as long as the homeserver asks for", async () => {
  const t = setup({ retryDelayMs: 20 });
  t.homeserver.fail = unavailable;
  t.add(ALICE, "grows");
  await until(() => t.attempts["grows"]?.length === 4);
  t.homeserver.fail = undefined;
  const [a, b, c, d] = t.attempts["grows"]!;
  assert.ok(b! - a! >= 19 && c! - b! >= 39 && d! - c! >= 79);

  let limited = true;
  t.add(BOB, "limited", () => (limited ? new HomeserverUnavailableError("status 429", 150) : undefined));
  await until(() => t.attempts["limited"]?.length === 1);
  limited = false;
  await until(() => t.done.includes("limited"));
  assert.ok(t.attempts["limited"]![1]! - t.attempts["limited"]![0]! >= 149);
});

void test("an event that Matrix refuses is logged and not repeated", async () => {
  const t = setup();
  t.add(ALICE, "refused", () => Object.assign(new Error(), { statusCode: 403, errcode: "M_FORBIDDEN" }));
  t.add(ALICE, "next");
  await until(() => t.done.length === 1);
  assert.equal(t.attempts["refused"]!.length, 1);
  assert.deepEqual(t.logs, ["Matrix refused an own Threema event"]);
});

void test("events are dropped after the time limit, with one notice once the homeserver is back", async () => {
  const t = setup({ maxAgeMs: 40 });
  t.homeserver.fail = unavailable;
  t.homeserver.noticesFail = 1;
  for (const name of ["1", "2", "3"]) t.add(ALICE, name);
  await until(() => t.logs.filter((line) => line.includes("dropped")).length === 3);
  t.homeserver.fail = undefined;
  await until(() => t.notices.length > 0);
  await delay(150);
  assert.equal(t.notices.length, 1);
  assert.equal(t.notices[0]!.owner, ALICE);
  assert.match(t.notices[0]!.body, /\b3 of your reactions/);
  assert.deepEqual(t.done, []);

  // A later outage is reported again.
  t.homeserver.fail = unavailable;
  t.add(ALICE, "4");
  await until(() => t.notices.length === 2);
  assert.match(t.notices[1]!.body, /\b1 of your/);
});

void test("nothing is dropped while the homeserver is away, however long that takes", async () => {
  const t = setup({ maxAgeMs: 20 });
  t.homeserver.fail = unavailable;
  t.homeserver.isUp = false;
  for (const name of ["reaction", "withdrawal"]) t.add(ALICE, name);
  await delay(200);
  assert.ok(t.logs.every((line) => !line.includes("dropped")));
  t.homeserver.fail = undefined;
  t.homeserver.isUp = true;
  await until(() => t.done.length === 2);
  assert.deepEqual([t.done, t.notices], [["reaction", "withdrawal"], []]);
});

void test("after an outage, the time limit begins again for all that waited", async () => {
  const t = setup({ maxAgeMs: 100 });
  let away = true;
  t.homeserver.isUp = false;
  t.add(ALICE, "first", () => (away ? unavailable() : undefined));
  t.add(ALICE, "second", () => (t.attempts["second"]!.length < 4 ? unavailable() : undefined));
  t.add(ALICE, "always fails", unavailable);
  t.add(ALICE, "last");
  await delay(200);
  assert.deepEqual(t.done, []);
  away = false;
  t.homeserver.isUp = true;
  await until(() => t.notices.length === 1);
  assert.deepEqual(t.done, ["first", "second", "last"]);
  assert.match(t.notices[0]!.body, /\b1 of your/);
});

void test("an event that always fails does not take the ones behind it along", async () => {
  const t = setup({ maxAgeMs: 30 });
  t.add(ALICE, "always fails", unavailable);
  t.add(ALICE, "next");
  await until(() => t.done.length === 1);
  assert.deepEqual(t.done, ["next"]);
});

void test("at most 100 events wait per owner", async () => {
  const t = setup();
  t.homeserver.fail = unavailable;
  for (let i = 0; i < 101; i++) t.add(ALICE, String(i));
  t.add(BOB, "bob");
  t.homeserver.fail = undefined;
  await until(() => t.done.length === 101 && t.notices.length === 1);
  assert.ok(t.done.includes("99") && !t.done.includes("100") && t.done.includes("bob"));
  assert.match(t.notices[0]!.body, /\b1 of your/);
});

void test("the shutdown ends all waits, and nothing is sent after it", async () => {
  const t = setup({ retryDelayMs: 50 });
  t.homeserver.fail = unavailable;
  t.add(ALICE, "1");
  t.add(ALICE, "2");
  await until(() => t.attempts["1"]?.length === 1);
  t.homeserver.fail = undefined;
  t.queue.stop();
  t.add(BOB, "late");
  await delay(120);
  assert.deepEqual(t.done, []);
  assert.deepEqual(Object.keys(t.attempts), ["1"]);
});

void test("an event that waits for its message holds up no other, and its time starts after that", async () => {
  const t = setup({ maxAgeMs: 20 });
  const message = Promise.withResolvers<void>();
  const waiting = t.addAfter(message.promise, "to a file");
  t.add(ALICE, "other");
  await delay(40);
  assert.deepEqual(t.done, ["other"]);
  message.resolve();
  await waiting;
  await until(() => t.done.length === 2);
  assert.deepEqual([t.logs, t.notices], [[], []]);
});

void test("a stop says that events are lost whose message is not in Matrix yet", async () => {
  const t = setup();
  const message = Promise.withResolvers<void>();
  const waiting = t.addAfter(message.promise, "lost");
  t.queue.stop();
  assert.deepEqual(t.logs, ["Own Threema events are lost by the shutdown"]);
  message.resolve();
  await waiting;
  await delay(5);
  assert.deepEqual(t.done, []);
});

void test("an event is not sent if waiting for its message fails, and does not count as waiting any more", async () => {
  const t = setup();
  await assert.rejects(t.addAfter(Promise.reject(new Error("database")), "lost"), /database/);
  t.queue.stop();
  assert.deepEqual([t.done, t.logs], [[], []]);
});
