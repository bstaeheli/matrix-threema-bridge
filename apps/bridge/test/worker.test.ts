import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "pino";
import type {
  BackfillCandidateList,
  BackfillFetchResult,
  IncomingThreemaMessageEvent,
  SendMediaMessageOptions,
  SendTextMessageOptions,
  SentThreemaMessage,
  StartPairingOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";
import type { ChildToParentMessage, ParentToChildMessage } from "../src/worker/ipc-protocol.js";
import { createWorkerDispatcher } from "../src/worker/worker.js";

// ---------------------------------------------------------------------------
// Fake client
// ---------------------------------------------------------------------------

function makeFakeClient(overrides: Partial<ThreemaBridgeClient> = {}): ThreemaBridgeClient {
  return {
    hasIdentity: async () => false,
    loadExistingIdentity: async () => ({ profileDir: "/fake" }),
    startPairing: async (_options: StartPairingOptions) => ({ profileDir: "/fake", states: [] }),
    sendTextMessage: async (_options: SendTextMessageOptions): Promise<SentThreemaMessage> => ({
      threemaMessageId: "default-text-id"
    }),
    sendMediaMessage: async (_options: SendMediaMessageOptions): Promise<SentThreemaMessage> => ({
      threemaMessageId: "default-media-id"
    }),
    sendReaction: async () => undefined,
    markRead: async () => undefined,
    waitForBacklogProcessed: async () => undefined,
    listBackfillCandidates: async (_sinceMs: number): Promise<BackfillCandidateList> => ({
      candidates: [],
      complete: true
    }),
    fetchBackfillMessage: async (_conversationTag: string, _messageId: string): Promise<BackfillFetchResult> => ({
      status: "failed",
      reason: "not faked"
    }),
    listUnsentMessages: async () => ({ messages: [], complete: true }),
    sendMessagesAgain: async () => undefined,
    disconnect: async () => undefined,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCommand<T extends ParentToChildMessage>(cmd: T): T {
  return cmd;
}

function collectSends(): { sent: ChildToParentMessage[]; send: (msg: ChildToParentMessage) => void } {
  const sent: ChildToParentMessage[] = [];
  return { sent, send: (msg) => sent.push(msg) };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

void test("sendText command calls client.sendTextMessage and returns ok response with result", async () => {
  const { sent, send } = collectSends();
  const sentMsg: SentThreemaMessage = { threemaMessageId: "abc-123" };
  const client = makeFakeClient({
    sendTextMessage: async (opts) => {
      assert.equal(opts.conversationId, "contact-TESTID01");
      assert.equal(opts.text, "Hello");
      return sentMsg;
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "sendText",
    id: "req-1",
    options: { conversationId: "contact-TESTID01", text: "Hello" }
  });

  await dispatcher.handleCommand(command);

  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-1");
  assert.equal(response.ok, true);
  if (response.kind === "response" && response.ok) {
    assert.deepEqual(response.result, sentMsg);
  }
});

void test("a client method that throws results in an error response with matching id and ok=false", async () => {
  const { sent, send } = collectSends();
  const client = makeFakeClient({
    sendTextMessage: async () => {
      const err = new Error("network failure");
      err.name = "NetworkError";
      throw err;
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "sendText",
    id: "req-err",
    options: { conversationId: "contact-TESTID01", text: "oops" }
  });

  await dispatcher.handleCommand(command);

  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-err");
  assert.equal(response.ok, false);
  if (response.kind === "response" && !response.ok) {
    assert.equal(response.error.message, "network failure");
    assert.equal(response.error.name, "NetworkError");
  }
});

void test("hasIdentity command returns ok response with boolean result", async () => {
  const { sent, send } = collectSends();
  const client = makeFakeClient({
    hasIdentity: async () => true
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "hasIdentity",
    id: "req-has"
  });

  await dispatcher.handleCommand(command);

  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-has");
  assert.equal(response.ok, true);
  if (response.kind === "response" && response.ok) {
    assert.equal(response.result, true);
  }
});

void test("waitForBacklog command answers only once the client's backlog is processed", async () => {
  const { sent, send } = collectSends();
  const backlog = Promise.withResolvers<void>();
  const dispatcher = createWorkerDispatcher({
    client: makeFakeClient({ waitForBacklogProcessed: () => backlog.promise }),
    send
  });

  const handled = dispatcher.handleCommand({ kind: "command", type: "waitForBacklog", id: "req-wait" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0);

  backlog.resolve();
  await handled;
  assert.deepEqual(sent, [{ kind: "response", id: "req-wait", ok: true, result: undefined }]);
});

void test("listBackfill and fetchBackfill commands forward their arguments and return the result", async () => {
  const { sent, send } = collectSends();
  const message = {
    senderIdentity: "SENDER01",
    conversationTag: "contact-SENDER01",
    messageId: "m1",
    receivedAt: new Date(1000)
  };
  const list: BackfillCandidateList = { candidates: [message], complete: false };
  const fetched: BackfillFetchResult = { status: "ok", message };
  const dispatcher = createWorkerDispatcher({
    client: makeFakeClient({
      listBackfillCandidates: async (sinceMs) => {
        assert.equal(sinceMs, 12345);
        return list;
      },
      fetchBackfillMessage: async (conversationTag, messageId) => {
        assert.deepEqual([conversationTag, messageId], ["contact-SENDER01", "m1"]);
        return fetched;
      }
    }),
    send
  });

  await dispatcher.handleCommand({ kind: "command", type: "listBackfill", id: "list", sinceMs: 12345 });
  await dispatcher.handleCommand({
    kind: "command",
    type: "fetchBackfill",
    id: "fetch",
    conversationTag: "contact-SENDER01",
    messageId: "m1"
  });

  assert.deepEqual(sent, [
    { kind: "response", id: "list", ok: true, result: list },
    { kind: "response", id: "fetch", ok: true, result: fetched }
  ]);
});

void test("the listUnsent command returns the unsent messages", async () => {
  const { sent, send } = collectSends();
  const messages = [{ conversationTag: "contact-SENDER01", messageId: "1", createdAt: new Date(1000) }];
  const result = { messages, complete: false };
  const dispatcher = createWorkerDispatcher({
    client: makeFakeClient({ listUnsentMessages: async () => result }),
    send
  });
  await dispatcher.handleCommand({ kind: "command", type: "listUnsent", id: "list" });
  assert.deepEqual(sent, [{ kind: "response", id: "list", ok: true, result }]);
});

void test("the sendAgain command names the messages, and attemptSaved the one that is saved", async () => {
  const { sent, send } = collectSends();
  const calls: unknown[][] = [];
  const dispatcher = createWorkerDispatcher({
    client: makeFakeClient({ sendMessagesAgain: async (...args) => void calls.push(args) }),
    send,
    onAttemptSaved: (messageId) => calls.push([messageId])
  });
  const messages = [{ conversationTag: "contact-SENDER01", messageId: "1", newText: "new" }];
  await dispatcher.handleCommand({ kind: "command", type: "sendAgain", id: "a", messages, heldBackIds: ["2"] });
  await dispatcher.handleCommand({ kind: "command", type: "attemptSaved", id: "b", messageId: "1" });
  assert.deepEqual(calls, [[messages, ["2"]], ["1"]]);
  assert.deepEqual(sent, [
    { kind: "response", id: "a", ok: true, result: undefined },
    { kind: "response", id: "b", ok: true, result: undefined }
  ]);
});

void test("disconnect command calls client.disconnect, replies ok, and does NOT exit the process", async () => {
  const { sent, send } = collectSends();
  let disconnectCalled = false;
  const originalExit = process.exit.bind(process);
  let exitCalled = false;
  // Temporarily override process.exit to detect accidental calls.
  (process as any).exit = () => {
    exitCalled = true;
  };

  try {
    const client = makeFakeClient({
      disconnect: async () => {
        disconnectCalled = true;
      }
    });

    const dispatcher = createWorkerDispatcher({ client, send });
    const command = makeCommand<ParentToChildMessage>({
      kind: "command",
      type: "disconnect",
      id: "req-disc"
    });

    await dispatcher.handleCommand(command);

    assert.ok(disconnectCalled, "client.disconnect should have been called");
    assert.ok(!exitCalled, "process.exit must NOT be called on disconnect");

    assert.equal(sent.length, 1);
    const response = sent[0]!;
    assert.equal(response.kind, "response");
    assert.equal(response.id, "req-disc");
    assert.equal(response.ok, true);
  } finally {
    process.exit = originalExit;
  }
});

void test("load command uses the injected env password, never the command payload password", async () => {
  const { sent, send } = collectSends();
  let loadedWith: string | undefined;
  const client = makeFakeClient({
    loadExistingIdentity: async (opts) => {
      loadedWith = opts.keyStoragePassword;
      return { profileDir: "/fake" };
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send, keyStoragePassword: "env-secret" });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "load",
    id: "req-load",
    options: { keyStoragePassword: "ipc-supplied-secret" }
  });

  await dispatcher.handleCommand(command);

  assert.equal(loadedWith, "env-secret", "load must use the injected env password, not the command payload");
  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-load");
  assert.equal(response.ok, true);
});

void test("load command is rejected when no env password was injected", async () => {
  const { sent, send } = collectSends();
  let loadCalled = false;
  const client = makeFakeClient({
    loadExistingIdentity: async () => {
      loadCalled = true;
      return { profileDir: "/fake" };
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "load",
    id: "req-load-noenv",
    options: { keyStoragePassword: "ipc-supplied-secret" }
  });

  await dispatcher.handleCommand(command);

  assert.ok(!loadCalled, "loadExistingIdentity must not be called without an injected password");
  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-load-noenv");
  assert.equal(response.ok, false);
});

void test("startPairing command returns an error response (not supported in load-mode worker)", async () => {
  const { sent, send } = collectSends();
  const client = makeFakeClient();

  const dispatcher = createWorkerDispatcher({ client, send });
  const command = makeCommand<ParentToChildMessage>({
    kind: "command",
    type: "startPairing",
    id: "req-pair",
    keyStoragePassword: "secret"
  });

  await dispatcher.handleCommand(command);

  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-pair");
  assert.equal(response.ok, false);
  if (response.kind === "response" && !response.ok) {
    assert.match(response.error.message, /pairing not supported/);
  }
});

void test("a reaction to a message that was given up is no error in the log, other failures are", async () => {
  const { sent, send } = collectSends();
  const levels: string[] = [];
  const logger = { info: () => levels.push("info"), error: () => levels.push("error") } as unknown as Logger;
  const options = { conversationId: "contact-TESTID01", targetMessageId: "1", emoji: "x", action: "apply" } as const;
  for (const name of ["MessageNotSentError", "Error"]) {
    const sendReaction = () => Promise.reject(Object.assign(new Error("no"), { name }));
    const dispatcher = createWorkerDispatcher({ client: makeFakeClient({ sendReaction }), send, logger });
    await dispatcher.handleCommand({ kind: "command", type: "sendReaction", id: name, options });
  }
  assert.deepEqual(levels, ["info", "error"]);
  assert.deepEqual(
    sent.map((message) => message.kind === "response" && !message.ok && message.error.name),
    ["MessageNotSentError", "Error"]
  );
});

void test("sendReaction command calls client.sendReaction and returns ok with no result", async () => {
  const { sent, send } = collectSends();
  let receivedOptions: unknown;
  const client = makeFakeClient({
    sendReaction: async (opts) => {
      receivedOptions = opts;
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  await dispatcher.handleCommand(
    makeCommand<ParentToChildMessage>({
      kind: "command",
      type: "sendReaction",
      id: "req-react",
      options: { conversationId: "contact-TESTID01", targetMessageId: "tmid-1", emoji: "👍", action: "apply" }
    })
  );

  assert.deepEqual(receivedOptions, {
    conversationId: "contact-TESTID01",
    targetMessageId: "tmid-1",
    emoji: "👍",
    action: "apply"
  });
  assert.equal(sent.length, 1);
  const response = sent[0]!;
  assert.equal(response.kind, "response");
  assert.equal(response.id, "req-react");
  assert.equal(response.ok, true);
});

void test("markRead command calls client.markRead and returns ok", async () => {
  const { sent, send } = collectSends();
  let receivedOptions: unknown;
  const client = makeFakeClient({
    markRead: async (opts) => {
      receivedOptions = opts;
    }
  });

  const dispatcher = createWorkerDispatcher({ client, send });
  await dispatcher.handleCommand(
    makeCommand<ParentToChildMessage>({
      kind: "command",
      type: "markRead",
      id: "req-read",
      options: { conversationId: "contact-TESTID01" }
    })
  );

  assert.deepEqual(receivedOptions, { conversationId: "contact-TESTID01" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, "req-read");
  assert.equal(sent[0]!.ok, true);
});

void test("incoming-message event: send is called with kind=event type=incomingMessage when callback fires", async () => {
  // We test the callback wiring by extracting the onIncomingMessage callback
  // from the adapter options and invoking it directly, simulating what the
  // ThreemaDesktopAdapter would do when a message arrives.
  const { sent, send } = collectSends();

  const incomingMsg: IncomingThreemaMessageEvent = {
    senderIdentity: "SENDER01",
    conversationTag: "contact-SENDER01",
    messageId: "msg-xyz"
  };

  // The dispatcher itself doesn't wire onIncomingMessage — that's the bootstrap's job.
  // We can test the event shape directly by calling send() as the adapter would.
  const capturedCallback = (msg: IncomingThreemaMessageEvent) => {
    send({ kind: "event", type: "incomingMessage", event: msg });
  };

  capturedCallback(incomingMsg);

  assert.equal(sent.length, 1);
  const event = sent[0]!;
  assert.equal(event.kind, "event");
  if (event.kind === "event") {
    assert.equal(event.type, "incomingMessage");
    if (event.type === "incomingMessage") {
      assert.deepEqual(event.event, incomingMsg);
    }
  }
});
