import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { BackfillFetchResult } from "../src/threema/ThreemaBridgeClient.js";

// The headless runtime is bundled source text, not an importable module (see its file header).
const source = readFileSync(
  new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
  "utf8"
);
const functionText = (name: string, indent: number) => {
  const match = new RegExp(`^ {${indent}}(?:async )?function ${name}\\(.*?^ {${indent}}}$`, "ms").exec(source);
  assert.ok(match, `runtime function ${name} not found`);
  return match[0];
};

const SECOND = 1000;
type Json = Record<string, unknown>;

/** The live observer, the backfill and the notification hook, with a message store like upstream's. */
function setup({
  own = false,
  age = 0,
  type = "video",
  directDownload = async (): Promise<Buffer | undefined> => undefined
}: { own?: boolean; age?: number; type?: string; directDownload?: () => Promise<Buffer | undefined> } = {}) {
  const logs: string[] = [];
  const dispatched: Json[] = [];
  const directDownloads: number[] = [];
  const view: Json = {
    id: 1n,
    direction: own ? 1 : 0,
    state: "unsynced",
    createdAt: new Date(Date.now() - age),
    ordinal: Date.now() - age,
    ...(own ? {} : { receivedAt: new Date(Date.now() - age) }),
    fileName: "video.mp4",
    mediaType: "video/mp4"
  };
  const downloads: PromiseWithResolvers<void>[] = [];
  let running: Promise<void> | undefined;
  // Like upstream: a lock, so that a second call joins the download.
  const blob = async () => {
    if (view.fileData === undefined) {
      if (running === undefined) {
        view.state = "syncing";
        downloads.push(Promise.withResolvers<void>());
        running = downloads.at(-1)!.promise.finally(() => (running = undefined));
      }
      await running;
    }
    return { bytes: Buffer.from("video"), mediaType: "video/mp4" };
  };
  const contact = { get: () => ({ type: 0, view: { identity: "ECHOECHO", displayName: "Echo" } }) };
  // Like upstream: deleting a message deactivates its model, whose last view stays readable.
  let active = true;
  const lifetimeGuard = { active: { get: () => active } };
  let senderOf = () => contact;
  const store = { get: () => ({ type, view, controller: { blob, sender: () => senderOf(), lifetimeGuard } }) };
  const receiver = {
    type: 0,
    view: { identity: "ECHOECHO", displayName: "Echo" },
    controller: { notificationTag: "contact-ECHOECHO" }
  };
  const conversation = {
    get: () => ({ controller: { receiver: () => ({ get: () => receiver }), getMessage: () => store } })
  };
  const options = {
    onOwnMessage: (message: Json) => void dispatched.push(message),
    onIncomingMessage: (message: Json) => void dispatched.push(message)
  };
  const handle = {
    model: {
      contacts: { getByIdentity: () => ({}) },
      conversations: { getForReceiver: () => conversation },
      groups: { getByGroupIdAndCreator: () => ({ get: () => ({ view: { displayName: "Team" } }) }) }
    }
  };
  const scope: Json = {
    wantsOwnMessages: true,
    ownIdentity: "ALICE001",
    startedAt: Date.now(),
    GRACE_MS: 10_000,
    BACKFILL_MEDIA_TYPES: ["file", "image", "video", "audio"],
    TRANSFER_HANDLER: Symbol("transfer"),
    PROXY_HANDLER: {},
    __dispatchedInboundIds: new Set(),
    __runningDownloads: new Set(),
    __failedDownloads: new Set(),
    hlog: (_level: string, ...args: unknown[]) => void logs.push(args.join(" ")),
    options,
    directBlobDownload: () => {
      directDownloads.push(Date.now());
      return directDownload();
    }
  };
  const functions = [
    ["withTimeout", 4],
    ["__dispatchInbound", 4],
    ["isUploading", 4],
    ["waitForBlobAndFetch", 4],
    ["fetchMedia", 4],
    ["findInboundText", 4],
    ["describeOwn", 4],
    ["hexLeToU64", 4],
    ["fetchGroupMessageInfo", 4],
    ["fetchBackfillMessage", 4],
    ["createNotificationCreator", 4],
    ["handleNewMessage", 6]
  ] as const;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runtime = new Function(
    ...Object.keys(scope),
    `${functions.map(([name, indent]) => functionText(name, indent)).join("\n")}
    return { handleNewMessage, fetchBackfillMessage, createNotificationCreator };`
  )(...Object.values(scope)) as Record<string, (...args: unknown[]) => unknown>;
  return {
    view,
    logs,
    dispatched,
    downloads,
    directDownloads,
    receive: (isAdded = true) =>
      void runtime.handleNewMessage!("contact-ECHOECHO", { get: () => receiver }, 0, store, isAdded),
    notify: (tag = "contact-ECHOECHO") =>
      void (
        runtime.createNotificationCreator!(options, () => handle) as { create: (notification: Json) => unknown }
      ).create({
        type: "new-message",
        identifier: "1",
        receiverConversation: "Echo",
        options: { tag, body: "Video" }
      }),
    /** What the backfill answers, once it does. */
    fetch: () => {
      const answer: { value?: BackfillFetchResult } = {};
      void (runtime.fetchBackfillMessage!(handle, conversation, "1") as Promise<BackfillFetchResult>).then(
        (value) => (answer.value = value)
      );
      return answer;
    },
    finish: () => {
      Object.assign(view, { state: "synced", fileData: {} });
      downloads.at(-1)!.resolve();
    },
    makeGroup: () => {
      Object.assign(receiver, { type: 2, view: { displayName: "Team" } });
      senderOf = () => assert.fail("only messages of contacts have a sender");
    },
    /** The contact deletes the message for everyone. */
    delete: () => {
      active = false;
    },
    fail: () => {
      view.state = "unsynced";
      downloads.at(-1)!.reject(new Error("blob download timed out"));
    }
  };
}

async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 500) {
    mock.timers.tick(500);
    await tick();
  }
}

const slowTest = (name: string, run: () => Promise<void>) =>
  void test(name, async (t) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    t.after(() => mock.timers.reset());
    await run();
  });

const contents = (messages: Json[]) =>
  messages.map(({ messageId, media }) => [messageId, (media as { bytes: Buffer } | undefined)?.bytes.toString()]);

slowTest("a file is announced at once, and delivered when its download is over, however long that takes", async () => {
  for (const seconds of [2, 180]) {
    const s = setup();
    s.receive();
    s.notify();
    s.notify("group-CREATOR1-0100000000000000");
    await pass(500);
    assert.deepEqual(contents(s.dispatched), [["1", undefined]]);
    const { mediaPending, receivedAt, senderName, body } = s.dispatched[0]!;
    assert.deepEqual([mediaPending, receivedAt, senderName, body], [true, s.view.receivedAt, "Echo", undefined]);

    await pass(seconds * SECOND);
    const early = s.fetch();
    await pass(500);
    assert.equal(early.value?.status, "downloading", "does not wait for a running download");
    assert.deepEqual([s.downloads.length, s.directDownloads.length], [1, 0], "one download only");
    s.finish();
    await pass(SECOND);
    assert.deepEqual(contents(s.dispatched.slice(1)), [["1", "video"]]);
    assert.equal(s.dispatched[1]!.mediaPending, undefined);
  }
});

slowTest("a file that is already there is not announced", async () => {
  const s = setup();
  Object.assign(s.view, { state: "synced", fileData: {} });
  s.receive();
  await pass(500);
  assert.deepEqual(contents(s.dispatched), [["1", "video"]]);
});

slowTest("a failed download is not delivered, and tried again by the backfill", async () => {
  const s = setup();
  s.receive();
  s.fail();
  await pass(10 * SECOND);
  assert.deepEqual(contents(s.dispatched), [["1", undefined]]);
  const again = s.fetch();
  await pass(5 * SECOND);
  assert.equal(again.value, undefined, "waits a little, so that short downloads stay in order");
  await pass(10 * SECOND);
  assert.equal(again.value?.status, "downloading");
  assert.equal(s.downloads.length, 2);

  // It stalls: the failure is reported once, then the next call tries again.
  await pass(60 * SECOND);
  s.fail();
  await pass(10 * SECOND);
  const failed = s.fetch();
  await pass(500);
  assert.equal(failed.value?.status, "failed");
  assert.equal(s.downloads.length, 2);
  const third = s.fetch();
  await pass(SECOND);
  assert.equal(s.downloads.length, 3);
  s.finish();
  await pass(SECOND);
  assert.ok(third.value?.status === "ok");
  assert.equal(third.value.message.media?.bytes.toString(), "video");
});

const fallback = async () => Buffer.from("fallback");

slowTest("the direct download still helps if upstream's download fails", async () => {
  const s = setup({ directDownload: fallback });
  s.receive();
  s.fail();
  await pass(10 * SECOND);
  assert.deepEqual(contents(s.dispatched.slice(1)), [["1", "fallback"]]);
});

for (const own of [false, true]) {
  slowTest(`a file deleted during its download is not delivered (own: ${own})`, async () => {
    const s = setup({ own, directDownload: fallback });
    s.receive();
    await pass(60 * SECOND);
    s.delete();
    s.fail(); // upstream needs the active model at the end of the download
    await pass(10 * SECOND);
    assert.deepEqual(contents(s.dispatched), [["1", undefined]], "only the announcement");
    assert.equal(s.directDownloads.length, 0);
  });
}

slowTest("an own file whose upload is still running is not downloaded, and gives no warning", async () => {
  const s = setup({ own: true, directDownload: fallback });
  s.view.fileData = {}; // as it was sent from here
  s.receive();
  await pass(10 * SECOND);
  assert.deepEqual([s.dispatched, s.directDownloads, s.logs], [[], [], []]);
});

slowTest("an own file from the phone is still fetched directly if upstream's download fails", async () => {
  const s = setup({ own: true, directDownload: fallback });
  s.view.blobId = new Uint8Array(16);
  s.receive();
  s.fail();
  await pass(10 * SECOND);
  assert.deepEqual(contents(s.dispatched), [
    ["1", undefined],
    ["1", "fallback"]
  ]);
});

slowTest("a file deleted while it is fetched directly is not delivered", async () => {
  const direct = Promise.withResolvers<Buffer>();
  const s = setup({ directDownload: () => direct.promise });
  s.receive();
  s.fail();
  await pass(10 * SECOND);
  assert.equal(s.directDownloads.length, 1);
  s.delete();
  direct.resolve(await fallback());
  await pass(SECOND);
  assert.deepEqual(contents(s.dispatched), [["1", undefined]], "only the announcement");
});

slowTest("the backfill does not return a file deleted during its download, and no notice about it", async () => {
  // Upstream marks a message as failed if the server no longer has its file.
  for (const state of ["unsynced", "failed"]) {
    const s = setup({ directDownload: fallback });
    const answer = s.fetch();
    await pass(5 * SECOND);
    s.delete();
    s.fail();
    s.view.state = state;
    await pass(10 * SECOND);
    assert.equal(answer.value?.status, "failed");
  }
});

slowTest("a slow file from the owner's phone still arrives", async () => {
  const s = setup({ own: true });
  s.receive();
  await pass(180 * SECOND);
  assert.deepEqual(contents(s.dispatched), [["1", undefined]]);
  assert.equal(s.dispatched[0]!.mediaPending, true);
  s.finish();
  await pass(SECOND);
  assert.deepEqual(contents(s.dispatched.slice(1)), [["1", "video"]]);
  for (const message of s.dispatched) {
    assert.deepEqual([message.own, message.receivedAt], [{ createdAt: s.view.createdAt }, s.view.createdAt]);
  }
});

slowTest("an old message is only passed on if the owner wrote it and it is new here", async () => {
  // The phone was offline when it was written, or the bridge was.
  const old = { age: 60 * 60 * SECOND };
  const text = setup({ ...old, own: true, type: "text" });
  text.receive();
  await pass(SECOND);
  assert.equal(text.dispatched.length, 1);

  // There can be many files, so they are only announced, and fetched one by one.
  const file = setup({ ...old, own: true });
  file.receive();
  await pass(SECOND);
  assert.deepEqual([contents(file.dispatched), file.downloads.length], [[["1", undefined]], 0]);
  assert.equal(file.dispatched[0]!.mediaPending, true);

  for (const s of [setup({ ...old, own: true, type: "text" }), setup({ ...old, type: "text" })]) {
    s.receive(s.view.direction === 0);
    await pass(SECOND);
    assert.deepEqual(s.dispatched, []);
  }
});

slowTest("the backfill returns an own message of a group without asking for its sender", async () => {
  const s = setup({ own: true });
  Object.assign(s.view, { state: "synced", fileData: {} });
  s.makeGroup();
  const answer = s.fetch();
  await pass(SECOND);
  assert.ok(answer.value?.status === "ok");
  assert.deepEqual(
    [answer.value.message.groupName, answer.value.message.own, answer.value.message.receivedAt],
    ["Team", { createdAt: s.view.createdAt }, s.view.createdAt]
  );
});

slowTest("the notification hook still delivers texts, with the time they were received", async () => {
  for (const tag of ["contact-ECHOECHO", "group-CREATOR1-0100000000000000"]) {
    const s = setup({ type: "text" });
    s.notify(tag);
    await pass(500);
    assert.deepEqual(
      s.dispatched.map(({ conversationTag, body, receivedAt }) => [conversationTag, body, receivedAt]),
      [[tag, "Video", s.view.receivedAt]]
    );
  }
});
