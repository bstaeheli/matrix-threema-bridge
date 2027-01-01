import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter, MatrixEventOwnershipError } from "../src/matrix/AppServiceTextMessageRouter.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { MatrixAppServiceRuntime } from "../src/matrix/MatrixAppServiceRuntime.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";
import {
  describeCommandFailure,
  describeFailure,
  isExpectedRefusal,
  toError,
  UserFacingError
} from "../src/userMessage.js";
import { ChildWorkerClient } from "../src/worker/ChildWorkerClient.js";
import { RpcEndpoint } from "../src/worker/ipc-protocol.js";

const OWNER = "@alice:localhost";
const ROOM = "!portal:localhost";
const GENERAL =
  "Something went wrong in the bridge. Please try again. If it keeps failing, ask your bridge administrator. " +
  "The details are in the bridge log.";

/** A portal whose Threema side fails with this error, and whose homeserver has no file. */
async function setup(failure: () => Promise<never>) {
  const portals = new InMemoryPortalStore();
  await portals.createPortal({
    ownerMatrixUserId: OWNER,
    loginId: "login-1",
    matrixRoomId: ROOM,
    threemaConversationId: "contact-ECHOECHO",
    conversationType: "direct"
  });
  const events = new InMemoryBridgeEventStore();
  await events.recordEvent({
    ownerMatrixUserId: OWNER,
    loginId: "login-1",
    direction: "threema-to-matrix",
    matrixEventId: "$known",
    threemaMessageId: "m1"
  });
  const client = {
    sendTextMessage: failure,
    sendReaction: failure,
    editMessage: failure,
    deleteMessage: failure
  } as unknown as ThreemaBridgeClient;
  const notices: string[] = [];
  const messenger = {
    sendNotice: async (_roomId: string, body: string) => void notices.push(body),
    sendImage: async () => {}
  };
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bot:localhost",
    isGhostUser: () => false,
    failureMessenger: messenger,
    managementCommands: new ManagementCommandHandler({
      commandPrefix: "!bridge",
      messenger,
      clientForUser: async () => client,
      repairRoomsForUser: failure
    }),
    outgoingText: new AppServiceTextMessageRouter({
      portals,
      events,
      clients: { getClient: async () => client },
      // What the SDK throws if the answer is not Matrix JSON: the response itself.
      downloadMatrixContent: async () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw { statusCode: 404, headers: { "x-secret": "token" }, body: {} };
      }
    })
  });
  let count = 0;
  const send = async (type: string, content: object, redacts?: string, sender = OWNER) => {
    let thrown: unknown;
    const event = { eventId: `$${++count}`, roomId: ROOM, sender, type, content, redacts };
    await runtime.handleMatrixEvent(event).catch((error: unknown) => (thrown = error));
    return { notices: notices.splice(0), thrown };
  };
  return {
    text: () => send("m.room.message", { msgtype: "m.text", body: "hello" }),
    reaction: () => send("m.reaction", { relatesTo: { rel_type: "m.annotation", event_id: "$known", key: "👍" } }),
    edit: () =>
      send("m.room.message", {
        msgtype: "m.text",
        body: "* hi",
        newContentBody: "hi",
        relatesTo: { rel_type: "m.replace", event_id: "$known" }
      }),
    deletion: () => send("m.room.redaction", {}, "$known"),
    command: () => send("m.room.message", { msgtype: "m.text", body: "!bridge repair-rooms" }),
    send
  };
}

void test("a worker that ends during a send is not reported as a failed send", async () => {
  const { text, reaction, edit, deletion } = await setup(() => {
    const endpoint = new RpcEndpoint({ send: () => {} });
    const answer = endpoint.request({ type: "waitForBacklog" });
    endpoint.dispose();
    return answer as Promise<never>;
  });
  const checks = [
    [text, "message was sent"],
    [reaction, "reaction was sent"],
    [edit, "message was changed"],
    [deletion, "message was deleted"]
  ] as const;
  for (const [action, check] of checks) {
    const { notices, thrown } = await action();
    assert.deepEqual(notices, [`Threema was just interrupted. Check in the Threema app whether the ${check}.`]);
    assert.match((thrown as Error).message, /RpcEndpoint/, "the details are for the log");
  }
});

void test("a session that is not active names the status command with the configured prefix", async () => {
  const client = new ChildWorkerClient({ loginId: "login-1", profileDir: "/profiles/x", commandPrefix: "!bridge" });
  const { text } = await setup(() => client.sendTextMessage({ conversationId: "x", text: "x" }) as Promise<never>);
  assert.deepEqual((await text()).notices, [
    "Not sent to Threema. Your Threema session is not active. Send `!bridge status` to see why."
  ]);
});

void test("an unknown error gets a general sentence for each action", async () => {
  const error = new TypeError("Assertion failed, message: loginId=login-1 at /app/dist/worker.js:1:2");
  const { text, reaction, edit, deletion, command } = await setup(() => Promise.reject(error));
  assert.deepEqual(await text(), { notices: [`Not sent to Threema. ${GENERAL}`], thrown: error });
  assert.deepEqual((await reaction()).notices, [`Your reaction was not sent to Threema. ${GENERAL}`]);
  assert.deepEqual((await edit()).notices, [`Not changed in Threema. ${GENERAL}`]);
  assert.deepEqual((await deletion()).notices, [`Not deleted in Threema. ${GENERAL}`]);
  assert.deepEqual(await command(), { notices: [`The command did not work. ${GENERAL}`], thrown: undefined });
});

void test("deleting a contact's message explains that it stays in Threema", async () => {
  const upstream = "Assertion failed, message: Cannot send an outgoing delete message task for an inbound message";
  const { deletion } = await setup(() => Promise.reject(new Error(upstream)));
  assert.deepEqual((await deletion()).notices, [
    "Removed only in Matrix. In Threema you can delete only your own messages for everyone."
  ]);
});

void test("a file that the homeserver does not deliver is named, and the log gets only the status", async () => {
  const { send } = await setup(() => Promise.reject(new Error("not used")));
  const image = { msgtype: "m.image", body: "a.png", url: "mxc://localhost/a" };
  const { notices, thrown } = await send("m.room.message", image);
  assert.deepEqual(notices, [
    "Not sent to Threema. The file could not be loaded from your homeserver. Please send it again."
  ]);
  assert.equal(((thrown as Error).cause as Error).message, "HTTP 404");
  assert.equal(toError({ secret: "x" }).message, "Unknown error (object)");

  const encrypted = await send("m.room.message", { msgtype: "m.image", body: "a.png" });
  assert.match(encrypted.notices[0]!, /cannot read the file of this message, for example because it is encrypted/);
  const location = await send("m.room.message", { msgtype: "m.location", body: "here" });
  assert.match(location.notices[0]!, /^Not sent to Threema\. The bridge cannot pass on this kind of message\./);
});

void test("a file that is too large for Threema is refused with a notice", async () => {
  const { send } = await setup(() => Promise.reject(new Error("not used")));
  const file = { msgtype: "m.file", body: "a.zip", url: "mxc://localhost/a", info: { size: 200 * 1024 * 1024 } };
  assert.deepEqual((await send("m.room.message", file)).notices, [
    "Not sent to Threema. The file is too large for Threema (at most 100 MiB). Please send a smaller file."
  ]);
});

void test("a text that is too long for Threema is refused with a notice, and the session does not get it", async () => {
  const { send } = await setup(() => Promise.reject(new Error("not used")));
  const body = "x".repeat(7001);
  const reason = "The text is too long for Threema. Please shorten it, or split it into several messages.";
  const text = await send("m.room.message", { msgtype: "m.text", body });
  assert.deepEqual(text.notices, [`Not sent to Threema. ${reason}`]);
  const relatesTo = { rel_type: "m.replace", event_id: "$known" };
  const edit = await send("m.room.message", { msgtype: "m.text", body: `* ${body}`, newContentBody: body, relatesTo });
  assert.deepEqual(edit.notices, [`Not changed in Threema. ${reason}`]);
});

void test("another user of the bridge is told that the chat is not theirs", () => {
  const text = describeFailure("message", new MatrixEventOwnershipError("@bob:x", "@alice:x", "!portal:x"));
  assert.match(text, /belongs to another user of the bridge/);
  assert.doesNotMatch(text, /alice|!portal/);
});

void test("only what the user can cause and was told about counts as an expected refusal", async () => {
  const upstream = "Assertion failed, message: Cannot send an outgoing delete message task for an inbound message";
  const { send, deletion } = await setup(() => Promise.reject(new Error(upstream)));
  const text = { msgtype: "m.text", body: "x".repeat(7001) };
  const file = { msgtype: "m.file", body: "a.zip", url: "mxc://localhost/a", info: { size: 200 * 1024 * 1024 } };
  const encrypted = { msgtype: "m.image", body: "a.png" };
  const location = { msgtype: "m.location", body: "here" };
  const refused = [text, file, encrypted, location].map((content) => send("m.room.message", content));
  for (const { thrown } of [await deletion(), ...(await Promise.all(refused))]) {
    assert.equal(isExpectedRefusal(thrown), true, String(thrown));
  }
  const client = new ChildWorkerClient({ loginId: "login-1", profileDir: "/profiles/x", commandPrefix: "!bridge" });
  await client.sendTextMessage({ conversationId: "x", text: "x" }).catch((error: unknown) => {
    assert.equal(isExpectedRefusal(error), true, "the session is not running");
  });

  const notLoaded = await send("m.room.message", { msgtype: "m.image", body: "a.png", url: "mxc://localhost/a" });
  const withCause = new UserFacingError("The profile was not put in place.", { cause: new Error("EACCES") });
  for (const error of [notLoaded.thrown, withCause, new TypeError("x is undefined"), "text", undefined]) {
    assert.equal(isExpectedRefusal(error), false, String(error));
  }
});

void test("errors of the runtime without a name of their own", () => {
  for (const message of ["Contact not found: ECHOECHO", "Conversation not found: contact-ECHOECHO"]) {
    assert.equal(
      describeFailure("message", new Error(message)),
      "Not sent to Threema. Threema does not find this chat any more. Check in the Threema app whether it still exists."
    );
  }
  const written = "In Threema, you can edit only your own messages, and only if they are not deleted.";
  assert.equal(describeFailure("edit", new Error(written)), `Not changed in Threema. ${written}`);
  const noAccess = Object.assign(new Error("No access to the Threema profile /data/x"), { name: "ProfileAccessError" });
  assert.match(describeCommandFailure(noAccess), /^The command did not work\. The bridge cannot access your Threema/);
});

void test("errors of the runtime for which another try does not help say so", () => {
  const text = (action: "message" | "reaction" | "edit", message: string) =>
    describeFailure(action, new Error(message));
  for (const message of [
    "Conversation not found for contact: ECHOECHO",
    "Conversation view model not found for contact: ECHOECHO",
    "Group conversation view model not found: group-ECHOECHO-1"
  ]) {
    assert.match(text("message", message), /^Not sent to Threema\. Threema does not find this chat any more\./);
  }
  assert.match(
    text("reaction", "Message not found for reaction: contact-ECHOECHO/12"),
    /older than your current link\./
  );
  assert.match(
    text("edit", "Message not found for edit: contact-ECHOECHO/12"),
    /^Not changed in Threema\. .*older than/
  );
  assert.equal(
    text("reaction", "Invalid emoji reaction: mxc://example.com/x"),
    "Your reaction was not sent to Threema. Threema accepts only normal emojis as reactions."
  );
  // The file was sent, so the user must not send it again without a look.
  assert.equal(
    text("message", "Sent media message could not be located for contact: ECHOECHO"),
    "The bridge got no confirmation from Threema. Check in the Threema app whether the message was sent."
  );
});
