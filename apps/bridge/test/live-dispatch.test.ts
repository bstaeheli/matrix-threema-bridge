import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ChildHandle } from "../src/worker/ChildWorkerClient.js";
import { createClientFactory, dispatchIncomingThreemaMessage } from "../src/session/liveDispatch.js";
import type { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";

// Minimal stub that records which route* method was called and with what args.
function makeStub() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const stub = {
    routeIncomingGroupMedia: async (args: unknown) => {
      calls.push({ method: "routeIncomingGroupMedia", args });
    },
    routeIncomingMedia: async (args: unknown) => {
      calls.push({ method: "routeIncomingMedia", args });
    },
    routeIncomingGroupText: async (args: unknown) => {
      calls.push({ method: "routeIncomingGroupText", args });
    },
    routeIncomingText: async (args: unknown) => {
      calls.push({ method: "routeIncomingText", args });
    },
    // not called in these tests but required by type
    routeIncomingReaction: async () => {},
    routeIncomingReadReceipt: async () => {}
  } as unknown as ThreemaIncomingTextRouter;
  return { stub, calls };
}

const fakeMedia = { type: "image" as const, mimeType: "image/jpeg", bytes: Buffer.from("img") };

void test("dispatchIncomingThreemaMessage: media + group → routeIncomingGroupMedia", async () => {
  const { stub, calls } = makeStub();
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "SENDER01",
      conversationTag: "group-CREATOR-suffix",
      messageId: "msg-1",
      groupName: "Team",
      media: fakeMedia
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "routeIncomingGroupMedia");
});

void test("dispatchIncomingThreemaMessage: media + direct → routeIncomingMedia", async () => {
  const { stub, calls } = makeStub();
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "ECHOECHO",
      conversationTag: "contact-ECHOECHO",
      messageId: "msg-2",
      media: fakeMedia
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "routeIncomingMedia");
});

void test("dispatchIncomingThreemaMessage: text + group → routeIncomingGroupText", async () => {
  const { stub, calls } = makeStub();
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "SENDER01",
      conversationTag: "group-CREATOR-suffix",
      messageId: "msg-3",
      groupName: "Team",
      body: "hello group"
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "routeIncomingGroupText");
});

void test("dispatchIncomingThreemaMessage: text + direct → routeIncomingText", async () => {
  const { stub, calls } = makeStub();
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "ECHOECHO",
      conversationTag: "contact-ECHOECHO",
      messageId: "msg-4",
      body: "hello direct"
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "routeIncomingText");
});

void test("dispatchIncomingThreemaMessage: no body no media → routes nothing", async () => {
  const { stub, calls } = makeStub();
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "ECHOECHO",
      conversationTag: "contact-ECHOECHO",
      messageId: "msg-5"
    }
  });
  assert.equal(calls.length, 0, "no route called for messages with no body and no media");
});

void test("dispatchIncomingThreemaMessage: group media without groupName → routes nothing", async () => {
  const { stub, calls } = makeStub();
  // isGroup=true but groupName missing — should not call routeIncomingGroupMedia
  await dispatchIncomingThreemaMessage({
    incomingText: stub,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    message: {
      senderIdentity: "SENDER01",
      conversationTag: "group-CREATOR-suffix",
      messageId: "msg-6",
      media: fakeMedia
      // groupName intentionally absent
    }
  });
  assert.equal(calls.length, 0, "no route called for group media without groupName");
});

/** The client of a session whose worker process is `child`. */
async function startClient(calls: unknown[][], catchUp?: () => Promise<void>) {
  const child = Object.assign(new EventEmitter(), { send: () => {}, kill: () => {} });
  const record =
    (name: string) =>
    async (...args: unknown[]) =>
      void calls.push([name, ...args]);
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const client = createClientFactory({
    config: {
      threema: { environment: "sandbox", tls_pinning: true, worker_startup_timeout_seconds: 5 },
      double_puppet: { enabled: true },
      bridge: { command_prefix: "!threema", features: { reactions: true, read_receipts: true } }
    },
    logger,
    getIncomingText: () => ({
      routeOwnReaction: record("reaction"),
      routeOwnMessage: record("message"),
      routeIncomingReaction: record("contact reaction"),
      routeOwnReadReceipt: record("read")
    }),
    contactMessages: { deliver: record("deliver"), catchUp: catchUp ?? record("catchUp") },
    ownEvents: {
      add: (owner: string, task: () => Promise<void>, bytes?: number) => {
        calls.push(["add", owner, bytes]);
        void task();
      }
    },
    getReconnectSupervisor: () => ({}),
    onSessionFailed: () => {},
    onSessionRefused: () => {},
    spawnChild: () => child as unknown as ChildHandle
  } as unknown as Parameters<typeof createClientFactory>[0])({
    profileDir: "/fake",
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice"
  });
  const loading = client.loadExistingIdentity({ keyStoragePassword: "test" } as never);
  child.emit("message", { kind: "event", type: "ready" });
  await loading;
  return async (type: string, event: object) => {
    child.emit("message", { kind: "event", type, event });
    await new Promise((resolve) => setImmediate(resolve));
  };
}

void test("before a reaction or message of the owner is sent, the missing messages of the chat are", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  const conversationTag = "contact-ECHOECHO";
  await emit("ownReaction", {
    conversationTag,
    targetMessageId: "1",
    senderIdentity: "ALICE001",
    emoji: "x",
    action: "apply"
  });
  await emit("ownMessage", { conversationTag, messageId: "2", media: fakeMedia });
  assert.deepEqual(
    calls.map(([name, first, second]) =>
      name === "add" ? [name, first, second] : name === "catchUp" ? [name, second] : [name]
    ),
    [
      ["add", "@alice:localhost", undefined],
      ["catchUp", conversationTag],
      ["reaction"],
      ["add", "@alice:localhost", fakeMedia.bytes.length],
      ["catchUp", conversationTag],
      ["message"]
    ]
  );
});

void test("a contact's reaction and the owner's read mark wait for their message, and are tried if it does not come", async () => {
  for (const comes of [true, false]) {
    const calls: unknown[][] = [];
    let end!: () => void;
    const waiting = new Promise<void>((resolve, reject) => (end = comes ? resolve : () => reject(new Error("away"))));
    const emit = await startClient(calls, () => waiting);
    const conversationTag = "contact-ECHOECHO";
    const reaction = { conversationTag, targetMessageId: "1", senderIdentity: "ECHOECHO", emoji: "x" };
    await emit("incomingReaction", { ...reaction, action: "apply" });
    await emit("incomingReaction", { ...reaction, action: "withdraw" });
    await emit("ownReadReceipt", { conversationTag, messageId: "1" });
    assert.deepEqual(calls, []);
    end();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      calls.map(([name, event]) => [name, (event as { action?: string }).action]),
      [
        ["contact reaction", "apply"],
        ["contact reaction", "withdraw"],
        ["read", undefined]
      ]
    );
  }
});

void test("a contact's file that is still being downloaded is passed on, an empty message is not", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  const message = { conversationTag: "contact-ECHOECHO", senderIdentity: "ECHOECHO", messageId: "1" };
  await emit("incomingMessage", message);
  assert.deepEqual(calls, []);
  await emit("incomingMessage", { ...message, mediaPending: true });
  assert.deepEqual(
    calls.map(([name]) => name),
    ["deliver"]
  );
});
