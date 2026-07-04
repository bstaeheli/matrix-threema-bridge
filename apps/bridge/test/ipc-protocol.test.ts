import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChildEvent, ChildToParentMessage, ParentToChildMessage } from "../src/worker/ipc-protocol.js";
import { RpcEndpoint } from "../src/worker/ipc-protocol.js";

// ---------------------------------------------------------------------------
// In-memory back-to-back wiring helper
// ---------------------------------------------------------------------------

/**
 * Wire two RpcEndpoints so each one's `send` pushes into the other's
 * `handleMessage`. Returns a simulated peer that auto-responds to commands.
 */
function createLoopbackPair(onEvent?: (event: ChildEvent) => void): {
  parent: RpcEndpoint;
  /** Manually drive the peer response: call this to resolve or reject a command. */
  respondWith: (id: string, result: unknown) => void;
  respondWithError: (id: string, message: string, name?: string) => void;
} {
  // Capture messages sent by the parent so the test can inspect / respond.
  const sentByParent: ParentToChildMessage[] = [];

  // The parent endpoint: its `send` goes into the captured queue.
  const parent = new RpcEndpoint({
    send: (msg) => {
      sentByParent.push(msg as ParentToChildMessage);
    },
    onEvent
  });

  function respondWith(id: string, result: unknown): void {
    const response: ChildToParentMessage = { kind: "response", id, ok: true, result } as ChildToParentMessage;
    parent.handleMessage(response);
  }

  function respondWithError(id: string, message: string, name?: string): void {
    const error: ChildToParentMessage = {
      kind: "response",
      id,
      ok: false,
      error: { message, ...(name !== undefined ? { name } : {}) }
    };
    parent.handleMessage(error);
  }

  return { parent, respondWith, respondWithError };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

void test("request resolves with result when peer responds with matching id", async () => {
  const { parent, respondWith } = createLoopbackPair();

  const promise = parent.request<{ kind: "command"; type: "hasIdentity"; id: string }>({ type: "hasIdentity" });

  // Grab the sent message id from the captured queue
  // We need to extract the id; we'll reach for a trick: peek at the internal
  // pending map by responding asynchronously after one tick.
  setImmediate(() => {
    // We can grab the id from the sent message captured by the send stub.
    // The stub pushes into sentByParent; read it from closure via respondWith.
    respondWith("__placeholder__", true);
  });

  // That won't work — we need the actual id. Let's restructure.
  // Dispose the above endpoint and redo with a capturing send.
  parent.dispose();

  let capturedId: string | undefined;
  const parent2 = new RpcEndpoint({
    send: (msg) => {
      capturedId = (msg as ParentToChildMessage & { id: string }).id;
    }
  });

  const promise2 = parent2.request<{ kind: "command"; type: "hasIdentity"; id: string }>({ type: "hasIdentity" });
  assert.ok(capturedId !== undefined, "id should have been captured synchronously");

  const response: ChildToParentMessage = { kind: "response", id: capturedId, ok: true, result: true };
  parent2.handleMessage(response);

  const result = await promise2;
  assert.equal(result, true);

  // Swallow the first promise's rejection from dispose()
  await promise.catch(() => undefined);
  parent2.dispose();
});

void test("error response rejects with an Error carrying message and name", async () => {
  let capturedId: string | undefined;
  const endpoint = new RpcEndpoint({
    send: (msg) => {
      capturedId = (msg as ParentToChildMessage & { id: string }).id;
    }
  });

  const promise = endpoint.request<{ kind: "command"; type: "disconnect"; id: string }>({ type: "disconnect" });
  assert.ok(capturedId !== undefined);

  const response: ChildToParentMessage = {
    kind: "response",
    id: capturedId,
    ok: false,
    error: { message: "Connection refused", name: "ConnectionError" }
  };
  endpoint.handleMessage(response);

  await assert.rejects(promise, (err: Error) => {
    assert.equal(err.message, "Connection refused");
    assert.equal(err.name, "ConnectionError");
    return true;
  });

  endpoint.dispose();
});

void test("two concurrent in-flight requests resolve to their correct results (no id cross-wiring)", async () => {
  const capturedIds: string[] = [];

  const endpoint = new RpcEndpoint({
    send: (msg) => {
      capturedIds.push((msg as ParentToChildMessage & { id: string }).id);
    }
  });

  const p1 = endpoint.request<{ kind: "command"; type: "hasIdentity"; id: string }>({ type: "hasIdentity" });
  const p2 = endpoint.request<{
    kind: "command";
    type: "sendText";
    id: string;
    options: { conversationId: string; text: string };
  }>({ type: "sendText", options: { conversationId: "grp1", text: "hello" } });

  assert.equal(capturedIds.length, 2);
  const [id1, id2] = capturedIds as [string, string];
  assert.notEqual(id1, id2, "ids must be distinct");

  // Respond to p2 first, then p1 — result must still be routed correctly.
  endpoint.handleMessage({ kind: "response", id: id2, ok: true, result: { threemaMessageId: "abc" } });
  endpoint.handleMessage({ kind: "response", id: id1, ok: true, result: false });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, false, "hasIdentity result");
  assert.deepEqual(r2, { threemaMessageId: "abc" }, "sendText result");

  endpoint.dispose();
});

void test("event is delivered to onEvent and does not resolve any pending request", async () => {
  const receivedEvents: ChildEvent[] = [];
  let capturedId: string | undefined;

  const endpoint = new RpcEndpoint({
    send: (msg) => {
      capturedId = (msg as ParentToChildMessage & { id: string }).id;
    },
    onEvent: (event) => {
      receivedEvents.push(event);
    }
  });

  const requestPromise = endpoint.request<{ kind: "command"; type: "hasIdentity"; id: string }>({
    type: "hasIdentity"
  });
  assert.ok(capturedId !== undefined);

  // Deliver an incomingMessage event — should NOT resolve the pending request.
  const event: ChildEvent = {
    kind: "event",
    type: "incomingMessage",
    event: {
      senderIdentity: "TESTID01",
      conversationTag: "dm:TESTID01",
      messageId: "msg-1",
      body: "Hi there"
    }
  };
  endpoint.handleMessage(event);

  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0]?.type, "incomingMessage");

  // The request should still be pending — resolve it now.
  endpoint.handleMessage({ kind: "response", id: capturedId, ok: true, result: true });
  assert.equal(await requestPromise, true);

  endpoint.dispose();
});

void test("ownReadReceipt and ownReaction events are delivered to onEvent", () => {
  const receivedEvents: ChildEvent[] = [];
  const endpoint = new RpcEndpoint({
    send: () => {
      /* no-op */
    },
    onEvent: (event) => {
      receivedEvents.push(event);
    }
  });

  endpoint.handleMessage({
    kind: "event",
    type: "ownReadReceipt",
    event: { conversationTag: "contact-ABCD1234", messageId: "11" }
  });
  endpoint.handleMessage({
    kind: "event",
    type: "ownReaction",
    event: {
      conversationTag: "contact-ABCD1234",
      targetMessageId: "11",
      senderIdentity: "MYOWNID1",
      emoji: "👍",
      action: "apply"
    }
  });

  assert.deepEqual(
    receivedEvents.map((e) => e.type),
    ["ownReadReceipt", "ownReaction"]
  );
  endpoint.dispose();
});

void test("ownMessage event (WP8/#60) is delivered to onEvent, including media bytes", () => {
  const receivedEvents: ChildEvent[] = [];
  const endpoint = new RpcEndpoint({
    send: () => {
      /* no-op */
    },
    onEvent: (event) => {
      receivedEvents.push(event);
    }
  });

  endpoint.handleMessage({
    kind: "event",
    type: "ownMessage",
    event: { conversationTag: "contact-ABCD1234", messageId: "12", body: "typed on my phone" }
  });
  endpoint.handleMessage({
    kind: "event",
    type: "ownMessage",
    event: {
      conversationTag: "contact-ABCD1234",
      messageId: "13",
      media: { type: "image", mimeType: "image/jpeg", bytes: Buffer.from("fake-bytes") }
    }
  });

  assert.deepEqual(
    receivedEvents.map((e) => e.type),
    ["ownMessage", "ownMessage"]
  );
  const mediaEvent = receivedEvents[1] as Extract<ChildEvent, { type: "ownMessage" }>;
  assert.ok(Buffer.isBuffer(mediaEvent.event.media?.bytes));
  assert.equal(mediaEvent.event.media?.bytes.toString(), "fake-bytes");
  endpoint.dispose();
});

void test("dispose() rejects still-pending requests", async () => {
  const endpoint = new RpcEndpoint({
    send: () => {
      /* no-op */
    }
  });

  const p1 = endpoint.request<{ kind: "command"; type: "disconnect"; id: string }>({ type: "disconnect" });
  const p2 = endpoint.request<{ kind: "command"; type: "hasIdentity"; id: string }>({ type: "hasIdentity" });

  endpoint.dispose();

  await assert.rejects(p1, /disposed/);
  await assert.rejects(p2, /disposed/);
});
