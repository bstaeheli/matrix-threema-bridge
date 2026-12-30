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
  const homeserver = { fail: undefined as (() => Error) | undefined, noticesFail: 0 };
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
    retryDelayMs: options.retryDelayMs ?? 1,
    maxAgeMs: options.maxAgeMs ?? 5_000
  });
  const add = (owner: string, name: string, fail = () => homeserver.fail?.(), bytes = 0) =>
    queue.add(
      owner,
      async () => {
        (attempts[name] ??= []).push(Date.now());
        await Promise.resolve();
        const error = fail();
        if (error !== undefined) throw error;
        done.push(name);
      },
      bytes
    );
  return { queue, logs, contexts, notices, done, attempts, homeserver, add };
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
  assert.match(t.notices[0]!.body, /\b3 of your messages or reactions/);
  assert.deepEqual(t.done, []);

  // A later outage is reported again.
  t.homeserver.fail = unavailable;
  t.add(ALICE, "4");
  await until(() => t.notices.length === 2);
  assert.match(t.notices[1]!.body, /\b1 of your/);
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

const MB = 1024 * 1024;

void test("the files that wait during an outage are limited per owner and altogether", async () => {
  const t = setup();
  t.homeserver.fail = unavailable;
  const file = (owner: string, name: string, bytes: number) => t.add(owner, name, undefined, bytes);
  for (const owner of [ALICE, BOB, "@carol:x"]) t.add(owner, `text of ${owner}`);
  await until(() => Object.keys(t.attempts).length === 3); // all have failed once
  file(ALICE, "a1", 60 * MB);
  file(ALICE, "a2", 60 * MB); // more than 100 MB for one owner
  file(ALICE, "a3", 40 * MB);
  file(BOB, "b1", 80 * MB);
  file("@carol:x", "c1", 60 * MB); // more than 200 MB altogether
  file("@carol:x", "c2", 10 * MB);
  t.add(ALICE, "a4"); // text is not affected
  t.homeserver.fail = undefined;
  await until(() => t.done.length === 8 && t.notices.length === 2);
  assert.deepEqual(t.done.filter((name) => !name.startsWith("text")).sort(), ["a1", "a3", "a4", "b1", "c2"]);
  assert.deepEqual(t.notices.map(({ owner }) => owner).sort(), [ALICE, "@carol:x"]);

  // What was sent does not count any more.
  t.homeserver.fail = unavailable;
  t.add(ALICE, "again");
  await until(() => t.attempts["again"] !== undefined);
  file(ALICE, "a5", 100 * MB);
  t.homeserver.fail = undefined;
  await until(() => t.done.includes("a5"));
});

void test("a single file larger than all limits is still sent", async () => {
  const t = setup();
  t.homeserver.fail = unavailable;
  t.add(ALICE, "text");
  await until(() => t.attempts["text"] !== undefined);
  t.add(ALICE, "huge", undefined, 1000 * MB);
  t.homeserver.fail = undefined;
  await until(() => t.done.includes("huge"));
  assert.deepEqual(t.notices, []);
});

void test("many files at once are not dropped while the homeserver works, but if it does not answer", async (context) => {
  context.mock.timers.enable({ apis: ["Date"] });
  const t = setup();
  const answer = Promise.withResolvers<void>();
  t.queue.add(ALICE, () => answer.promise, 80 * MB);
  t.add(ALICE, "2", undefined, 80 * MB);
  t.add(ALICE, "3", undefined, 80 * MB);
  context.mock.timers.tick(61_000);
  t.add(ALICE, "4", undefined, 80 * MB);
  answer.resolve();
  await until(() => t.notices.length === 1);
  assert.deepEqual(t.done, ["2", "3"]);
});
