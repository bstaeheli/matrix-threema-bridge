import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import type { ManagementRoomManager } from "../src/matrix/ManagementRoomManager.js";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { MatrixAppServiceRuntime, type MatrixAppServiceMessageEvent } from "../src/matrix/MatrixAppServiceRuntime.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const OWNER = "@alice:localhost";
/** In `allowed_users`, for example the contact of another bridge. */
const ALLOWED = "@whatsapp_1:localhost";
const NOT_ALLOWED = "@mallory:example.org";
const DIRECT = "!direct:localhost";
const GROUP = "!group:localhost";
const BOT_CHAT = "!bot-chat:localhost";
const NOTICE =
  "Only the owner of this room can write to Threema here. Messages and reactions of other people are not sent to " +
  "Threema. This notice appears only once.";

async function setup() {
  const portals = new InMemoryPortalStore();
  for (const [matrixRoomId, threemaConversationId, conversationType] of [
    [DIRECT, "contact-ECHOECHO", "direct"],
    [GROUP, "group-ECHOECHO-0011223344556677", "group"]
  ] as const) {
    await portals.createPortal({
      ownerMatrixUserId: OWNER,
      loginId: "login-1",
      matrixRoomId,
      threemaConversationId,
      conversationType
    });
  }
  const events = new InMemoryBridgeEventStore();
  const known = {
    ownerMatrixUserId: OWNER,
    loginId: "login-1",
    matrixEventId: "$known",
    threemaMessageId: "1",
    direction: "threema-to-matrix"
  } as const;
  await events.recordEvent(known);
  const bridgeState = new InMemoryBridgeStateStore();
  const notices: { roomId: string; body: string }[] = [];
  const warnings: string[] = [];
  const homeserver = { sendNotice: async (roomId: string, body: string) => void notices.push({ roomId, body }) };
  const messenger = {
    sendNotice: (roomId: string, body: string) => homeserver.sendNotice(roomId, body),
    sendImage: async () => {}
  };
  /** Everything that reached Threema or ran as a command. */
  const calls: string[] = [];
  const threema = { fail: false };
  const client = new Proxy({} as ThreemaBridgeClient, {
    get: (_target, name) =>
      name === "then"
        ? undefined
        : async () => {
            calls.push(String(name));
            if (threema.fail) throw new Error("Threema is away");
            return { threemaMessageId: `t${calls.length}` };
          }
  });
  /** User to room. */
  const managementRooms = new Map<string, string>();
  const start = () =>
    new MatrixAppServiceRuntime({
      managementRooms: {
        isManagementRoom: async (roomId: string, userId: string) => managementRooms.get(userId) === roomId
      } as unknown as ManagementRoomManager,
      botUserId: "@bridgebot:localhost",
      isAllowedUser: (id) => id.endsWith(":localhost"),
      isGhostUser: () => false,
      failureMessenger: messenger,
      bridgeState,
      logger: { warn: (_context: object, text?: string) => void warnings.push(text ?? "") } as never,
      managementCommands: new ManagementCommandHandler({
        commandPrefix: "!threema",
        messenger,
        clientForUser: async () => client,
        unpairUser: async () => Boolean(calls.push("unpair"))
      }),
      outgoingText: new AppServiceTextMessageRouter({ portals, events, clients: { getClient: async () => client } })
    });
  let runtime = start();
  let count = 0;
  const send = async (sender: string, roomId: string, event: Partial<MatrixAppServiceMessageEvent> = {}) =>
    await runtime.handleMatrixEvent({
      eventId: `$${++count}`,
      roomId,
      sender,
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello" },
      ...event
    });
  const text = (body: string) => ({ content: { msgtype: "m.text", body } });
  const endPortal = async (roomId: string) => await runtime.endPortal((await portals.getPortalByMatrixRoomId(roomId))!);
  const restart = () => (runtime = start());
  return { send, text, notices, warnings, calls, threema, homeserver, portals, endPortal, restart, managementRooms };
}

const REACTION = {
  type: "m.reaction",
  content: { relatesTo: { rel_type: "m.annotation", event_id: "$known", key: "👍" } }
};
const EDIT = {
  content: {
    msgtype: "m.text",
    body: "* new",
    newContentBody: "new",
    relatesTo: { rel_type: "m.replace", event_id: "$known" }
  }
};
const DELETION = { type: "m.room.redaction", content: {}, redacts: "$known" };
const FOREIGN = { kind: "ignored", reason: "not-the-owner" };

for (const [kind, senders] of [
  ["inside allowed_users", [ALLOWED]],
  ["outside allowed_users", [NOT_ALLOWED]],
  ["of both kinds", [NOT_ALLOWED, ALLOWED]]
] as const) {
  void test(`other people ${kind} cause one notice per room, and nothing of theirs reaches Threema`, async () => {
    const { send, notices, calls, restart } = await setup();
    for (let run = 0; run < 2; run++) {
      for (const roomId of [DIRECT, GROUP]) {
        await Promise.all(
          senders.flatMap((sender) =>
            [{}, {}, REACTION, EDIT, DELETION].map(async (event) =>
              assert.deepEqual(await send(sender, roomId, event), FOREIGN)
            )
          )
        );
      }
      restart();
    }
    assert.deepEqual(notices, [
      { roomId: DIRECT, body: NOTICE },
      { roomId: GROUP, body: NOTICE }
    ]);
    assert.deepEqual(calls, []);
  });
}

void test("after a portal has ended, the bridge stays silent there towards everybody but the former owner", async () => {
  const { send, text, notices, calls, endPortal, restart } = await setup();
  await endPortal(DIRECT);
  for (let run = 0; run < 2; run++) {
    for (const sender of [ALLOWED, NOT_ALLOWED]) {
      for (const event of [{}, REACTION, EDIT, DELETION, text("status"), text("!threema unpair")]) {
        assert.deepEqual(await send(sender, DIRECT, event), FOREIGN);
      }
    }
    restart();
  }
  assert.deepEqual([notices, calls], [[], []]);

  await send(OWNER, DIRECT);
  assert.match(notices.pop()!.body, /^This room is not linked to a Threema chat\./);
  await send(OWNER, DIRECT, text("!threema unpair"));
  assert.deepEqual(calls, ["unpair"]);
  await send(OWNER, GROUP);
  assert.deepEqual(calls, ["unpair", "sendTextMessage"], "the other portals stay");
});

void test("a deletion alone causes no notice: a moderator can delete a message of anybody", async () => {
  const { send, notices } = await setup();
  for (const sender of [ALLOWED, NOT_ALLOWED]) assert.deepEqual(await send(sender, DIRECT, DELETION), FOREIGN);
  assert.deepEqual(notices, []);
});

void test("a command in a portal runs only for its owner", async () => {
  const { send, text, notices, calls } = await setup();
  for (const sender of [ALLOWED, NOT_ALLOWED]) {
    for (const body of ["!threema unpair", "!threema", "unpair"]) {
      assert.deepEqual(await send(sender, DIRECT, text(body)), FOREIGN);
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(notices.length, 1);

  assert.deepEqual(await send(OWNER, DIRECT, text("!threema unpair")), { kind: "management-command" });
  assert.deepEqual(calls, ["unpair"]);
  assert.deepEqual(await send(ALLOWED, BOT_CHAT, text("!threema unpair")), { kind: "management-command" });
  assert.deepEqual(calls, ["unpair", "unpair"]);
});

void test("without knowing whose room it is, no command runs, and nobody is told that they are not authorized", async () => {
  const { send, text, notices, warnings, calls, portals } = await setup();
  portals.getPortalByMatrixRoomId = () => Promise.reject(new Error("database is away"));
  assert.deepEqual(await send(ALLOWED, DIRECT, text("!threema unpair")), { kind: "management-command" });
  assert.deepEqual(calls, []);
  assert.match(notices.pop()!.body, /^The command did not work\./);
  warnings.length = 0;
  await send(NOT_ALLOWED, DIRECT);
  assert.deepEqual(notices, []);
  assert.deepEqual(warnings, ["Could not find out whose room this is"]);
});

void test("every failed message of the owner is still reported", async () => {
  const { send, notices, threema } = await setup();
  await send(ALLOWED, DIRECT);
  threema.fail = true;
  for (let i = 0; i < 2; i++) await assert.rejects(send(OWNER, DIRECT), /Threema is away/);
  assert.equal(notices.filter(({ body }) => body.startsWith("Not sent to Threema.")).length, 2);
});

void test("an unauthorized person who writes to the bot directly gets an answer each time", async () => {
  const { send, notices } = await setup();
  for (let i = 0; i < 2; i++) await send(NOT_ALLOWED, BOT_CHAT);
  const answer = { roomId: BOT_CHAT, body: "You are not authorized to use this Threema bridge." };
  assert.deepEqual(notices, [answer, answer]);
});

void test("a notice that could not be sent is tried again after a restart, not with every message", async () => {
  const { send, notices, warnings, homeserver, restart } = await setup();
  const { sendNotice } = homeserver;
  homeserver.sendNotice = () => Promise.reject(new Error("the bot is not in the room"));
  for (let i = 0; i < 3; i++) assert.deepEqual(await send(ALLOWED, DIRECT), FOREIGN);
  assert.equal(warnings.length, 1);
  homeserver.sendNotice = sendNotice;
  restart();
  for (let i = 0; i < 2; i++) await send(ALLOWED, DIRECT);
  assert.equal(notices.length, 1);
});

void test("a former portal that is now the management room of somebody else takes their commands", async () => {
  const { send, text, notices, calls, endPortal, managementRooms } = await setup();
  await endPortal(DIRECT);
  managementRooms.set(ALLOWED, DIRECT);
  assert.deepEqual(await send(ALLOWED, DIRECT, text("!threema unpair")), { kind: "management-command" });
  assert.deepEqual(calls, ["unpair"]);
  await send(ALLOWED, DIRECT, DELETION);
  assert.deepEqual(await send(NOT_ALLOWED, DIRECT, text("!threema unpair")), FOREIGN);
  assert.deepEqual(calls, ["unpair"]);
  assert.equal(notices.length, 1, "only the answer to the command");
});
