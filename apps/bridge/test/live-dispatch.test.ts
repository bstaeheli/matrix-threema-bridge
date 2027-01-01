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

let clientCount = 0;

/** The client of a session whose worker process is `child`. */
async function startClient(calls: unknown[][]) {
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
      routeIncomingReadReceipt: record("contact read"),
      routeOwnReadReceipt: record("read")
    }),
    contactMessages: {
      deliver: record("deliver"),
      catchUp: record("catchUp"),
      afterMessage: async (login: object, messageId: string, task: () => Promise<void>) => {
        calls.push(["after", login, messageId]);
        await task();
      },
      deliverChange: async (login: object, change: object) => void calls.push(["change", login, change]),
      expectOwnMessage: () => {
        calls.push(["expect"]);
        return () => calls.push(["arrived"]);
      }
    },
    ownEvents: {
      add: (owner: string, task: () => Promise<void>, bytes?: number) => {
        calls.push(["add", owner, bytes]);
        void task();
      }
    },
    getReconnectSupervisor: () => ({}),
    onSessionFailed: () => {},
    onSessionRefused: () => {},
    onMessageGivenUp: (loginId: string) => calls.push(["given up", loginId]),
    spawnChild: () => child as unknown as ChildHandle
  } as unknown as Parameters<typeof createClientFactory>[0])({
    profileDir: `/fake-${++clientCount}`, // the worker never exits, which blocks its profile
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
      ["expect"],
      ["add", "@alice:localhost", fakeMedia.bytes.length],
      ["catchUp", conversationTag],
      ["message"],
      ["arrived"]
    ]
  );
});

void test("what refers to a message is handled after that message", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  const conversationTag = "contact-ECHOECHO";
  for (const [type, event, route] of [
    ["incomingReadReceipt", { conversationTag, messageId: "1" }, "contact read"],
    ["ownReadReceipt", { conversationTag, messageId: "1" }, "read"]
  ] as const) {
    calls.length = 0;
    await emit(type, event);
    const [after, routed] = calls as [[string, { loginId: string }, string], [string]];
    assert.deepEqual([after[0], after[1].loginId, after[2], routed[0]], ["after", "alice", "1", route]);
  }
});

void test("changes by a contact are handed over with all they need", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  const target = { conversationTag: "contact-ECHOECHO", targetMessageId: "1", senderIdentity: "ECHOECHO" };
  await emit("incomingReaction", { ...target, emoji: "x", action: "withdraw" });
  await emit("incomingEdit", { ...target, newText: "new", media: { fileName: "a.jpg" } });
  await emit("incomingDelete", target);
  const change = { threemaConversationId: "contact-ECHOECHO", threemaMessageId: "1", senderIdentity: "ECHOECHO" };
  assert.deepEqual(
    calls.map(([name, , handedOver]) => [name, handedOver]),
    [
      ["change", { ...change, kind: "withdraw", emoji: "x" }],
      ["change", { ...change, kind: "edit", edit: { newText: "new", media: { fileName: "a.jpg" } } }],
      ["change", { ...change, kind: "delete" }]
    ]
  );
});

void test("a message of the owner is expected until it is in Matrix", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  await emit("ownMessage", { conversationTag: "contact-ECHOECHO", messageId: "2", body: "x" });
  assert.deepEqual(
    calls.map(([name]) => name),
    ["expect", "add", "catchUp", "message", "arrived"]
  );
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

void test("a message that was given up is reported for its login", async () => {
  const calls: unknown[][] = [];
  const emit = await startClient(calls);
  await emit("messageGivenUp", {});
  assert.deepEqual(calls, [["given up", "alice"]]);
});
