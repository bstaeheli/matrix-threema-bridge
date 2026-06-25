import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchIncomingThreemaMessage } from "../src/session/liveDispatch.js";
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
