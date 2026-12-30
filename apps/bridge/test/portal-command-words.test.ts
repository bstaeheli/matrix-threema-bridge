import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { ManagementRoomManager, type ManagementRoomService } from "../src/matrix/ManagementRoomManager.js";
import { MatrixAppServiceRuntime, type MatrixAppServiceMessageEvent } from "../src/matrix/MatrixAppServiceRuntime.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const BOT = "@bridgebot:localhost";
const OWNER = "@alice:localhost";
const OTHER_USER = "@bob:localhost";
const GHOST = "@threema_ECHOECHO:localhost";
const DIRECT = "!direct:localhost";
const GROUP = "!group:localhost";
const BOT_CHAT = "!bot-chat:localhost";
const FORMER_PORTAL = "!former-portal:localhost";
const LOGIN = "login-1";
const UNLINKED_ROOM = { kind: "ignored", reason: "unlinked-room" };
const hint = (command: string, roomId = BOT_CHAT) => ({
  roomId,
  body: `This room is not linked to a Threema chat. To use a command here, send \`!threema ${command}\`.`
});
const COMMANDS = ["pair", "help", "status", "stop-pairing", "unpair", "repair-rooms", "reset-portal"];

/** The first chat with the bot exists, but no management room is stored yet. */
async function setup() {
  const portals = new InMemoryPortalStore();
  for (const [matrixRoomId, threemaConversationId, conversationType] of [
    [DIRECT, "contact-ECHOECHO", "direct"],
    [GROUP, "group-ECHOECHO-0011223344556677", "group"]
  ] as const) {
    await portals.createPortal({
      ownerMatrixUserId: OWNER,
      loginId: LOGIN,
      matrixRoomId,
      threemaConversationId,
      conversationType
    });
  }
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  const members = new Map<string, readonly string[]>([
    [DIRECT, [BOT, OWNER, GHOST]],
    [GROUP, [BOT, OWNER, GHOST]],
    [BOT_CHAT, [BOT, OWNER]],
    [FORMER_PORTAL, [BOT, OWNER, GHOST]]
  ]);
  const notices: { roomId: string; body: string }[] = [];
  const messenger = {
    sendNotice: async (roomId: string, body: string) => void notices.push({ roomId, body }),
    sendImage: async () => {}
  };
  const sentTexts: string[] = [];
  const sentFiles: { fileName?: string; caption?: string }[] = [];
  /** What the commands did, apart from their notices. */
  const actions: string[] = [];
  const client = {
    sendTextMessage: async ({ text }: { text: string }) => ({ threemaMessageId: `t${sentTexts.push(text)}` }),
    sendMediaMessage: async ({ media }: { media: { fileName?: string; caption?: string } }) => ({
      threemaMessageId: `m${sentFiles.push({ fileName: media.fileName, caption: media.caption })}`
    }),
    startPairing: async () => {
      actions.push("pair");
      return { profileDir: "", states: [] };
    }
  } as unknown as ThreemaBridgeClient;

  const runtime = new MatrixAppServiceRuntime({
    botUserId: BOT,
    isAllowedUser: (id) => id === OWNER || id === OTHER_USER,
    isGhostUser: (id) => id.startsWith("@threema_"),
    failureMessenger: messenger,
    managementCommands: new ManagementCommandHandler({
      commandPrefix: "!threema",
      messenger,
      clientForUser: async () => client,
      statusForUser: async () => undefined,
      unpairUser: async () => Boolean(actions.push("unpair")),
      stopPairingForUser: async () => Boolean(actions.push("stop-pairing")),
      repairRoomsForUser: async () => ({ repairedCount: actions.push("repair-rooms") }),
      resetPortalForRoom: async () => Boolean(actions.push("reset-portal"))
    }),
    managementRooms: new ManagementRoomManager({
      logins,
      rooms: { getJoinedMembers: async (roomId: string) => members.get(roomId) ?? [] } as ManagementRoomService,
      messenger,
      resolveDefaultLoginId: async () => LOGIN,
      roomName: "Threema Bridge",
      welcomeText: "Welcome."
    }),
    outgoingText: new AppServiceTextMessageRouter({
      portals,
      events: new InMemoryBridgeEventStore(),
      clients: { getClient: async () => client },
      downloadMatrixContent: async () => ({ data: Buffer.from("%PDF-1.7"), contentType: "application/pdf" })
    })
  });

  let eventCount = 0;
  const send = async (
    roomId: string,
    body: string,
    content: Partial<MatrixAppServiceMessageEvent["content"]> = {},
    sender = OWNER
  ) =>
    await runtime.handleMatrixEvent({
      eventId: `$${++eventCount}`,
      roomId,
      sender,
      type: "m.room.message",
      content: { msgtype: "m.text", body, ...content }
    });
  return { runtime, send, portals, logins, members, messenger, notices, sentTexts, sentFiles, actions };
}

for (const [kind, roomId] of [
  ["1:1", DIRECT],
  ["group", GROUP]
] as const) {
  void test(`a message in a ${kind} portal that starts with a command word goes to Threema`, async () => {
    const { send, notices, sentTexts, actions } = await setup();
    const texts = COMMANDS.flatMap((word) => [word, word.toUpperCase(), `${word} the trailer first`]);
    for (const text of texts) assert.deepEqual(await send(roomId, text), { kind: "matrix-to-threema" });

    assert.deepEqual(sentTexts, texts);
    assert.deepEqual(actions, []);
    assert.deepEqual(notices, []);
  });
}

void test("a reply that starts with a command word goes to Threema", async () => {
  const { send, sentTexts, actions } = await setup();
  await send(DIRECT, "unpair it", { relatesTo: { inReplyToEventId: "$quoted" } });
  assert.deepEqual(sentTexts, ["unpair it"]);
  assert.deepEqual(actions, []);
});

void test("commands with the prefix run in a portal", async () => {
  const { send, notices, sentTexts, actions } = await setup();
  assert.deepEqual(await send(DIRECT, "!threema status"), { kind: "management-command" });
  assert.match(notices[0]?.body ?? "", /^Not linked yet/);
  assert.deepEqual(await send(GROUP, "!threema reset-portal"), { kind: "management-command" });
  assert.deepEqual(actions, ["reset-portal"]);
  assert.deepEqual(sentTexts, []);
});

void test("the prefix counts in any case, because phones capitalise the first letter", async () => {
  const { send, sentTexts, actions } = await setup();
  for (const roomId of [DIRECT, BOT_CHAT]) await send(roomId, "!Threema stop-pairing");
  assert.deepEqual(actions, ["stop-pairing", "stop-pairing"]);
  await send(DIRECT, "!Threemas status");
  assert.deepEqual(sentTexts, ["!Threemas status"]);
});

for (const body of ["status report.pdf", "!threema unpair"]) {
  void test(`a file with the name or caption "${body}" is never a command`, async () => {
    const { send, notices, sentFiles, actions } = await setup();
    const file = { msgtype: "m.file", url: "mxc://localhost/file" };
    await send(DIRECT, body, file);
    await send(DIRECT, body, { ...file, filename: "a.pdf" });
    assert.deepEqual(await send(BOT_CHAT, body, file), UNLINKED_ROOM);

    assert.deepEqual(sentFiles, [
      { fileName: body, caption: undefined },
      { fileName: "a.pdf", caption: body }
    ]);
    assert.equal(notices.length, 1);
    assert.deepEqual(actions, []);
  });
}

void test("the short form works in the first chat with the bot, before a management room is stored", async () => {
  const { send, notices, actions } = await setup();
  assert.deepEqual(await send(BOT_CHAT, "Help"), { kind: "management-command" });
  assert.match(notices[0]?.body ?? "", /Threema bridge commands/);
  await send(BOT_CHAT, "pair");
  assert.deepEqual(actions, ["pair"]);
});

void test("the short form still works in the bot chat after unpair deleted the login", async () => {
  const { send, logins, actions } = await setup();
  await logins.setManagementRoomId(LOGIN, BOT_CHAT);
  await send(BOT_CHAT, "unpair");
  await logins.deleteUserLogin(LOGIN);
  await send(BOT_CHAT, "pair");
  assert.deepEqual(actions, ["unpair", "pair"]);
});

void test("once a management room is stored, the short form works only there", async () => {
  const { send, logins, members, actions } = await setup();
  const managementRoom = "!management:localhost";
  await logins.setManagementRoomId(LOGIN, managementRoom);
  members.set(managementRoom, [BOT, OWNER, OTHER_USER]);

  await send(managementRoom, "stop-pairing");
  assert.deepEqual(await send(BOT_CHAT, "unpair"), UNLINKED_ROOM);
  assert.deepEqual(actions, ["stop-pairing"]);
});

void test("in another chat with the bot, a command word gets a hint how to send the command", async () => {
  const { send, logins, notices, sentTexts, actions } = await setup();
  await logins.setManagementRoomId(LOGIN, "!never-accepted:localhost");
  for (const word of COMMANDS) assert.deepEqual(await send(BOT_CHAT, ` ${word.toUpperCase()} now`), UNLINKED_ROOM);

  assert.deepEqual(
    notices,
    // Not `unpair`: nobody should copy that by accident.
    COMMANDS.map((word) => hint(word === "unpair" ? "help" : word))
  );
  assert.deepEqual([sentTexts, actions], [[], []]);
});

void test("any other text in another chat with the bot gets the hint too, also as an edit", async () => {
  const { send, logins, notices, sentTexts } = await setup();
  await logins.setManagementRoomId(LOGIN, "!never-accepted:localhost");
  assert.deepEqual(await send(BOT_CHAT, "hello"), UNLINKED_ROOM);
  const edit = { newContentBody: "status", relatesTo: { rel_type: "m.replace", event_id: "$1" } };
  assert.deepEqual(await send(BOT_CHAT, "* status", edit), UNLINKED_ROOM);
  assert.deepEqual(notices, [hint("help"), hint("status")]);
  assert.deepEqual(sentTexts, []);
});

void test("text in the management room that is not a command names the help", async () => {
  const { send, logins, notices, actions } = await setup();
  for (const stored of [false, true]) {
    if (stored) await logins.setManagementRoomId(LOGIN, BOT_CHAT);
    for (const body of ["hello", "pairr", "!threema pairr"]) {
      assert.deepEqual(await send(BOT_CHAT, body), { kind: "management-command" });
      assert.deepEqual(notices.splice(0), [
        { roomId: BOT_CHAT, body: "I don't know this command. Send `!threema help`." }
      ]);
    }
  }
  assert.deepEqual(actions, []);
});

void test("the prefix alone works like help, in every room", async () => {
  const { send, notices, sentTexts } = await setup();
  for (const roomId of [DIRECT, BOT_CHAT]) {
    assert.deepEqual(await send(roomId, " !Threema "), { kind: "management-command" });
    assert.match(notices.pop()?.body ?? "", /^Threema bridge commands/);
  }
  assert.deepEqual(sentTexts, []);
});

void test("a reaction in a room without a Threema chat is ignored", async () => {
  const { runtime, notices } = await setup();
  const relatesTo = { rel_type: "m.annotation", event_id: "$notice", key: "👍" };
  const reaction = { eventId: "$r", roomId: BOT_CHAT, sender: OWNER, type: "m.reaction", content: { relatesTo } };
  assert.deepEqual(await runtime.handleMatrixEvent(reaction), UNLINKED_ROOM);
  assert.deepEqual(notices, []);
});

void test("a hint that cannot be sent does not fail the event", async () => {
  const { send, logins, messenger } = await setup();
  await logins.setManagementRoomId(LOGIN, "!never-accepted:localhost");
  messenger.sendNotice = () => Promise.reject(new Error("homeserver is away"));
  assert.deepEqual(await send(BOT_CHAT, "status"), UNLINKED_ROOM);
});

void test("a former portal runs no command without the prefix", async () => {
  const { send, logins, members, notices, actions } = await setup();
  assert.deepEqual(await send(FORMER_PORTAL, "unpair the trailer"), UNLINKED_ROOM);

  await logins.setManagementRoomId(LOGIN, BOT_CHAT);
  members.set(FORMER_PORTAL, [BOT, OWNER]); // the ghost left
  assert.deepEqual(await send(FORMER_PORTAL, "unpair the trailer"), UNLINKED_ROOM);

  assert.deepEqual(actions, []);
  assert.equal(notices.length, 2, "the user learns that the message was not sent");
});

void test("a portal stays a portal if the bot was invited to it again and adopted it", async () => {
  const { send, logins, sentTexts, actions } = await setup();
  await logins.setManagementRoomId(LOGIN, DIRECT);
  await send(DIRECT, "unpair the trailer");
  assert.deepEqual(sentTexts, ["unpair the trailer"]);
  assert.deepEqual(actions, []);
});

void test("another user's command word in a portal is refused, not run", async () => {
  const { send, notices, sentTexts, actions } = await setup();
  await assert.rejects(send(DIRECT, "unpair", {}, OTHER_USER), /does not belong to owning Matrix user/);
  assert.equal(notices.length, 1);
  assert.deepEqual([sentTexts, actions], [[], []]);
});

void test("if the portal lookup fails, no command runs and the user is told", async () => {
  const { send, portals, notices, actions } = await setup();
  portals.getPortalByMatrixRoomId = () => Promise.reject(new Error("database is away"));
  await assert.rejects(send(DIRECT, "unpair"), /database is away/);
  await assert.rejects(send(BOT_CHAT, "unpair"), /database is away/);
  assert.deepEqual(actions, []);
  assert.equal(notices.length, 2);
});

void test("if the management room lookup fails, no command runs and the user is told", async () => {
  const { send, logins, notices, actions } = await setup();
  logins.listUserLogins = () => Promise.reject(new Error("database is away"));
  assert.deepEqual(await send(BOT_CHAT, "unpair"), UNLINKED_ROOM);
  assert.deepEqual(actions, []);
  assert.equal(notices.length, 1);
});
