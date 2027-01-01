import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { BackfillCandidateList, BackfillFetchResult } from "../src/threema/ThreemaBridgeClient.js";

// The headless runtime is bundled source text, not an importable module (see its file header), so
// take the functions under test out of the text and run them against fakes of the upstream objects.
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);

function runtimeFunction<T>(name: string, scope: Record<string, unknown>): T {
  const match = new RegExp(`^ {4}(?:async )?function ${name}\\(.*?^ {4}}$`, "ms").exec(source);
  assert.ok(match, `runtime function ${name} not found`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(...Object.keys(scope), `${match[0]}\nreturn ${name};`)(...Object.values(scope)) as T;
}

/** Like upstream stores: a new subscriber immediately gets the current value. */
class FakeStore {
  readonly #subscribers: Array<(value: number) => void> = [];
  public constructor(private value: number) {}
  public get(): number {
    return this.value;
  }
  public set(value: number): void {
    this.value = value;
    for (const subscriber of this.#subscribers) subscriber(value);
  }
  public subscribe(subscriber: (value: number) => void): void {
    this.#subscribers.push(subscriber);
    subscriber(this.value);
  }
}

interface BacklogTracker {
  readonly processed: Promise<void>;
  attach(manager: unknown): void;
  handleLoadingState(state: { state: string }): void;
}

const CONNECTING = 0;
const CONNECTED = 3;
const DISCONNECTED = 4;

function setup() {
  const createBacklogTracker = runtimeFunction<() => BacklogTracker>("createBacklogTracker", { hlog: () => {} });
  const tracker = createBacklogTracker();
  const loadedStore = new FakeStore(0);
  const state = new FakeStore(DISCONNECTED);
  const queue = { length: 0 };
  const manager = {
    state,
    reflectionQueueLength: async () => queue.length,
    _services: { loadingInfo: { loadedStore } }
  };
  const result = { processed: false };
  void tracker.processed.then(() => (result.processed = true));
  return { tracker, loadedStore, state, queue, manager, result };
}

void test("backlog is processed only once every announced message is, not at ReflectionQueueDry", async () => {
  const { tracker, loadedStore, state, queue, manager, result } = setup();
  tracker.attach(manager);
  queue.length = 3;
  state.set(CONNECTED);
  loadedStore.set(1);
  tracker.handleLoadingState({ state: "ready" });
  await tick();
  assert.equal(result.processed, false, "transmitted, but two messages are still processing");
  loadedStore.set(2);
  loadedStore.set(3);
  await tick();
  assert.equal(result.processed, true);
});

void test("empty backlog, with ready arriving before the backend handle is attached", async () => {
  const { tracker, manager, result } = setup();
  tracker.handleLoadingState({ state: "ready" });
  await tick();
  assert.equal(result.processed, false);
  tracker.attach(manager);
  await tick();
  assert.equal(result.processed, true);
});

void test("cancelled does not count; the backlog of a later connection does", async () => {
  const { tracker, loadedStore, state, queue, manager, result } = setup();
  tracker.attach(manager);
  queue.length = 10;
  state.set(CONNECTED);
  loadedStore.set(7);
  state.set(DISCONNECTED);
  tracker.handleLoadingState({ state: "cancelled" });
  await tick();
  assert.equal(result.processed, false);

  state.set(CONNECTING);
  queue.length = 3; // the server resends only what was not acknowledged
  state.set(CONNECTED);
  tracker.handleLoadingState({ state: "ready" });
  await tick();
  assert.equal(result.processed, false, "the 7 messages of the first connection must not count for the second");
  loadedStore.set(10);
  await tick();
  assert.equal(result.processed, true);
});

void test("falls back to ReflectionQueueDry when upstream's counter is not available", async () => {
  const { tracker, state, result } = setup();
  tracker.attach({ state, reflectionQueueLength: async () => 5 });
  tracker.handleLoadingState({ state: "ready" });
  await tick();
  assert.equal(result.processed, true);
});

void test("the loading-state port accepts a burst of proxy calls and forwards the state", async () => {
  const warnings: string[] = [];
  const onWarning = (warning: Error): void => void warnings.push(warning.name);
  process.on("warning", onWarning);
  const { port1: local, port2: remote } = new MessageChannel();
  try {
    let exposed: { loadingState: { updateState(state: unknown): void } } | undefined;
    const states: unknown[] = [];
    const createLoadingStateSetup = runtimeFunction<(...args: unknown[]) => unknown>("createLoadingStateSetup", {
      TRANSFER_HANDLER: Symbol("transfer"),
      PROXY_HANDLER: {}
    });
    const endpoint = {
      createEndpointPair: () => ({ local, remote }),
      exposeProxy: (object: typeof exposed) => (exposed = object),
      transfer: (value: unknown) => value
    };
    const wrapped = createLoadingStateSetup(endpoint, { logger: () => undefined }, (s: unknown) => states.push(s));

    assert.equal(wrapped, remote);
    for (let i = 0; i < 100; i++) remote.addEventListener("message", () => {});
    await tick();
    assert.deepEqual(warnings, []);
    exposed?.loadingState.updateState({ state: "ready" });
    assert.deepEqual(states, [{ state: "ready" }]);
  } finally {
    process.off("warning", onWarning);
    local.close();
  }
});

interface FakeMessage {
  readonly type: string;
  readonly view: Record<string, unknown>;
  readonly controller?: Record<string, unknown>;
}

const value = <T>(v: T) => ({ get: () => v });

function fakeText(id: number, receivedAt: number, text = `text ${id}`) {
  return value<FakeMessage>({ type: "text", view: { id: BigInt(id), receivedAt: new Date(receivedAt), text } });
}

function fakeConversation(identity: string, messages: Array<{ get: () => FakeMessage }>) {
  const receiver = {
    type: 0,
    view: { identity, displayName: identity },
    controller: { notificationTag: `contact-${identity}` }
  };
  return value({
    controller: {
      receiver: () => value(receiver),
      getAllMessages: () => value(new Set(messages)),
      getMessage: (id: bigint) => messages.find((m) => m.get().view.id === id)
    }
  });
}

const mediaTypes = { BACKFILL_MEDIA_TYPES: ["file", "image", "video", "audio"], hlog: () => {} };

function list(conversations: unknown[], sinceMs = 0): BackfillCandidateList {
  const handle = { model: { conversations: { getAll: () => value(conversations) } } };
  const describeOwn = runtimeFunction<(view: unknown) => object>("describeOwn", {});
  return runtimeFunction<(handle: unknown, sinceMs: number) => BackfillCandidateList>("listBackfillCandidates", {
    ...mediaTypes,
    describeOwn
  })(handle, sinceMs);
}

void test("own messages are listed in the order of the chat, also if they were sent long after they were written", () => {
  const ownText = (id: number, createdAt: number, ordinal = createdAt) =>
    value<FakeMessage>({
      type: "text",
      view: { id: BigInt(id), direction: 1, createdAt: new Date(createdAt), ordinal, text: "own" }
    });
  const messages = [ownText(1, 50), ownText(2, 60, 300), fakeText(3, 200), ownText(4, 250), ownText(5, 400, 90)];
  const { candidates, complete } = list([fakeConversation("GOOD0001", messages)], 100);
  assert.equal(complete, true);
  assert.deepEqual(
    candidates.map(({ messageId, receivedAt, own }) => [messageId, receivedAt.getTime(), own?.createdAt.getTime()]),
    [
      ["5", 90, 400],
      ["3", 200, undefined],
      ["4", 250, 250],
      ["2", 300, 60]
    ]
  );
});

void test("backfill lists every inbound message across conversations, oldest first and without a cap", () => {
  const busy = Array.from({ length: 700 }, (_, i) => fakeText(1000 + i, 5000 + i));
  const outbound = value({
    type: "text",
    view: { id: 1n, direction: 1, createdAt: new Date(5), ordinal: 5, text: "own" }
  });
  const deleted = value({ type: "deleted", view: { id: 2n, receivedAt: new Date(4000) } });
  const { candidates, complete } = list(
    [
      fakeConversation("BUSY0001", [...busy, outbound, deleted]),
      fakeConversation("QUIET001", [fakeText(3, 4500), fakeText(4, 10)])
    ],
    10
  );

  assert.equal(complete, true, "older and deleted messages are not failures");
  assert.equal(candidates.length, 701);
  assert.deepEqual(candidates[0], { conversationTag: "contact-QUIET001", messageId: "3", receivedAt: new Date(4500) });
});

void test("backfill reports a message or conversation it could not read, and lists the others", () => {
  const broken = {
    get: () => {
      throw new Error("unreadable");
    }
  };
  for (const conversations of [
    [broken, fakeConversation("GOOD0001", [fakeText(1, 100)])],
    [fakeConversation("GOOD0001", [broken, fakeText(1, 100)])]
  ]) {
    const { candidates, complete } = list(conversations);
    assert.equal(complete, false);
    assert.deepEqual(
      candidates.map((c) => c.messageId),
      ["1"]
    );
  }
});

/** Fetch an image whose download ends in the given upstream state. */
async function fetchImage(blob: (view: Record<string, unknown>) => Promise<unknown>, media?: unknown) {
  const view: Record<string, unknown> = {
    id: 7n,
    receivedAt: new Date(100),
    caption: "my caption",
    state: "unsynced"
  };
  const lifetimeGuard = { active: value(true) };
  const image = value({ type: "image", view, controller: { blob: () => blob(view), lifetimeGuard } });
  const fetchMessage = runtimeFunction<
    (handle: unknown, conversation: unknown, id: string) => Promise<BackfillFetchResult>
  >("fetchBackfillMessage", {
    ...mediaTypes,
    fetchMedia: async () => {
      await blob(view).catch(() => {});
      return media;
    }
  });
  return await fetchMessage({}, fakeConversation("ECHOECHO", [image]), "7");
}

void test("backfill tells apart media that is there, temporarily unavailable, and gone", async () => {
  const media = { type: "image", bytes: Buffer.from("x") };
  const ok = await fetchImage(async () => undefined, media);
  assert.equal(ok.status, "ok");
  assert.deepEqual(ok.status === "ok" && ok.message.media, media);

  const temporary = await fetchImage(async () => {
    throw new Error("HTTP 503");
  });
  assert.equal(temporary.status, "failed");

  const gone = await fetchImage(async (view) => {
    view.state = "failed"; // what upstream does on a 404
    throw new Error("not found");
  });
  assert.equal(gone.status, "media-gone");
  assert.equal(gone.status === "media-gone" && gone.message.body, "my caption");
  assert.equal(gone.status === "media-gone" && gone.message.senderIdentity, "ECHOECHO");
});

void test("backfill fetches a group text with sender, quote and members, and rejects an unknown sender", async () => {
  const contact = (identity: string) => value({ view: { identity, displayName: `name ${identity}` } });
  const view = { id: 7n, receivedAt: new Date(100), text: "hi", quotedMessageId: 6n };
  const fetchFrom = async (sender: () => unknown) => {
    const receiver = {
      type: 2,
      view: {
        displayName: "Team",
        creator: contact("CREATOR1"),
        members: new Set([contact("MEMBER01"), contact("ME000000")])
      },
      controller: { notificationTag: "group-1" }
    };
    const conversation = value({
      controller: {
        receiver: () => value(receiver),
        getMessage: () => value({ type: "text", view, controller: { sender } })
      }
    });
    const fetchMessage = runtimeFunction<(...args: unknown[]) => Promise<BackfillFetchResult>>(
      "fetchBackfillMessage",
      mediaTypes
    );
    return await fetchMessage({ model: { user: { identity: "ME000000" } } }, conversation, "7");
  };

  const fetched = await fetchFrom(() => contact("MEMBER01"));
  assert.ok(fetched.status === "ok");
  const { senderIdentity, groupName, body, quotedMessageId, groupMembers } = fetched.message;
  assert.deepEqual([senderIdentity, groupName, body, quotedMessageId], ["MEMBER01", "Team", "hi", "6"]);
  assert.deepEqual(
    groupMembers?.map((m) => m.identity),
    ["CREATOR1", "MEMBER01"]
  );

  await assert.rejects(
    fetchFrom(() => {
      throw new Error("sender not found");
    }),
    /sender not found/
  );
});
