import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import { ManagementRoomManager, type ManagementRoomService } from "../src/matrix/ManagementRoomManager.js";
import { MatrixAppServiceRuntime } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter, type MatrixRoomService } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const OWNER = "@alice:localhost";
const OTHER = "@bob:localhost";
const LOGIN = "login-1";
const MANAGEMENT = "!management:localhost";
const UNTIL_THEN =
  "The next message of this chat from Threema opens a new room. Until then, you cannot write to this chat from " +
  "Matrix. Use the Threema app meanwhile.";
const FORCED_NOTICE =
  "Your homeserver encrypts all new rooms by itself. The bridge cannot read encrypted rooms, so nothing that you write " +
  "in encrypted rooms reaches Threema. Messages from Threema still arrive in Matrix. Please tell the " +
  "administrator of your homeserver to turn this off and then to restart the bridge. Use the Threema app meanwhile.";

type Kind = "direct" | "group";

async function setup() {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: OWNER, loginId: LOGIN });
  await logins.setManagementRoomId(LOGIN, MANAGEMENT);

  let rooms = 0;
  let eventCount = 0;
  const openRoom = async () => `!room-${++rooms}:localhost`;
  /** Rooms in which the contacts wrote. */
  const received: string[] = [];
  const matrixRooms = new Proxy({} as MatrixRoomService, {
    get: (_target, name) => {
      if (name === "ensureDirectRoom" || name === "ensureGroupRoom") return openRoom;
      if (name !== "sendTextAsGhost") return async () => undefined;
      return async ({ roomId }: { roomId: string }) => {
        received.push(roomId);
        return { matrixEventId: `$ghost-${++eventCount}` };
      };
    }
  });
  const incoming = new ThreemaIncomingTextRouter({
    portals,
    events,
    matrixRooms,
    remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" })
  });
  const contactWrites = async (kind: Kind) => {
    const message = {
      ownerMatrixUserId: OWNER,
      loginId: LOGIN,
      threemaMessageId: `t${++eventCount}`,
      senderThreemaIdentity: "ECHOECHO",
      text: "hi"
    };
    await (kind === "direct"
      ? incoming.routeIncomingText({ ...message, threemaConversationId: "contact-ECHOECHO" })
      : incoming.routeIncomingGroupText({ ...message, threemaConversationId: "group-ECHOECHO-01", groupName: "G" }));
    return received.at(-1)!;
  };

  const notices: { roomId: string; body: string }[] = [];
  const unreachable = new Set<string>();
  const messenger = {
    sendNotice: async (roomId: string, body: string) => {
      await Promise.resolve();
      if (unreachable.has(roomId)) throw new Error("the bot is not in this room");
      notices.push({ roomId, body });
    },
    sendImage: async () => {}
  };
  const sentTexts: { conversationId: string; text: string }[] = [];
  const threema = { answer: Promise.resolve() };
  const client = {
    sendTextMessage: async (message: { conversationId: string; text: string }) => {
      await threema.answer;
      return { threemaMessageId: `t-out-${sentTexts.push(message)}` };
    }
  } as unknown as ThreemaBridgeClient;
  const log: unknown[][] = [];
  const bridgeState = new InMemoryBridgeStateStore();
  /** Whether the homeserver encrypts new rooms, or why it cannot be found out. */
  const homeserver = { encrypts: false as boolean | Error, checks: 0 };
  const encryptsNewRooms = async () => {
    homeserver.checks++;
    if (homeserver.encrypts instanceof Error) throw homeserver.encrypts;
    return homeserver.encrypts;
  };
  /** The original events that a deletion can be for. */
  const originals: Record<string, { type: string; sender: string }> = {};
  const start = () =>
    new MatrixAppServiceRuntime({
      botUserId: "@bridgebot:localhost",
      bridgeState,
      getEvent: async (_roomId, eventId) => originals[eventId]!,
      isGhostUser: (id) => id.startsWith("@threema_"),
      failureMessenger: messenger,
      managementCommands: new ManagementCommandHandler({
        commandPrefix: "!threema",
        messenger,
        clientForUser: async () => client
      }),
      managementRooms: new ManagementRoomManager({
        logins,
        messenger,
        rooms: { isManagementRoomUsable: async () => true, encryptsNewRooms } as unknown as ManagementRoomService,
        resolveDefaultLoginId: async () => LOGIN,
        roomName: "Threema Bridge",
        welcomeText: "Welcome.",
        logger: { warn: (...args: unknown[]) => void log.push(args) }
      }),
      outgoingText: new AppServiceTextMessageRouter({ portals, events, clients: { getClient: async () => client } }),
      logger: { warn: (...args: unknown[]) => void log.push(args) }
    });
  let runtime = start();
  const write = async (roomId: string, text = "hello") =>
    await runtime.handleMatrixEvent({
      eventId: `$${++eventCount}`,
      roomId,
      sender: OWNER,
      type: "m.room.message",
      content: { msgtype: "m.text", body: text }
    });
  const remove = async (roomId: string, redacts: string) =>
    await runtime.handleMatrixEvent({
      eventId: `$${++eventCount}`,
      roomId,
      sender: OWNER,
      type: "m.room.redaction",
      content: {},
      redacts
    });
  return {
    get runtime() {
      return runtime;
    },
    restart: () => void (runtime = start()),
    ...{ portals, contactWrites, write, remove, notices, unreachable, sentTexts, threema, log, homeserver, originals }
  };
}

const expectedNotices = (roomId: string) => [
  {
    roomId,
    body:
      "Encryption was turned on in this room. The bridge cannot read what you write here, so nothing of it reaches " +
      `Threema. Encryption cannot be turned off again, so this room is no longer linked to Threema. ${UNTIL_THEN}`
  },
  {
    roomId: MANAGEMENT,
    body:
      `Encryption was turned on in the room of a Threema chat: https://matrix.to/#/${roomId}. The bridge cannot read ` +
      "what you write there, so nothing of it reaches Threema. Encryption cannot be turned off again, so the room is " +
      `no longer linked to Threema. ${UNTIL_THEN}`
  }
];

for (const kind of ["direct", "group"] as const) {
  void test(`encryption in a portal (${kind}) ends it with two notices, and the chat goes on in a new room`, async () => {
    const { runtime, portals, contactWrites, write, notices, sentTexts, log } = await setup();
    const room = await contactWrites(kind);
    const other = await contactWrites(kind === "direct" ? "group" : "direct");
    const { loginId, threemaConversationId } = (await portals.getPortalByMatrixRoomId(room))!;

    // The user goes on writing before the bridge has reacted.
    await Promise.all([
      runtime.handleRoomEncryption({ roomId: room }),
      runtime.handleEncryptedMessage({ roomId: room, sender: OWNER }),
      runtime.handleEncryptedMessage({ roomId: room, sender: OWNER })
    ]);
    assert.deepEqual(notices, expectedNotices(room));
    assert.equal(await portals.getPortalByMatrixRoomId(room), undefined);
    assert.ok(await portals.getPortalByMatrixRoomId(other), "the other chats stay");
    assert.deepEqual(log, [
      [{ roomId: room, loginId, threemaConversationId }, "Encryption was turned on in a portal; ended the portal"]
    ]);

    const next = await contactWrites(kind);
    assert.notEqual(next, room);
    assert.deepEqual(await write(next, "and back"), { kind: "matrix-to-threema" });
    assert.deepEqual(sentTexts, [{ conversationId: threemaConversationId, text: "and back" }]);
    assert.equal(notices.length, 2);
  });

  void test(`an encrypted portal (${kind}) from before the update ends with the next message of its owner`, async () => {
    const { runtime, contactWrites, notices } = await setup();
    const room = await contactWrites(kind);
    await runtime.handleEncryptedMessage({ roomId: room, sender: OWNER });
    assert.deepEqual(notices, expectedNotices(room));
    assert.notEqual(await contactWrites(kind), room);
  });
}

void test("other people cannot end a portal with an encrypted message", async () => {
  const { runtime, portals, contactWrites, notices } = await setup();
  const room = await contactWrites("direct");
  await runtime.handleEncryptedMessage({ roomId: room, sender: OTHER });
  assert.ok(await portals.getPortalByMatrixRoomId(room));
  assert.deepEqual(notices, []);
});

void test("an encrypted message in any other room is ignored", async () => {
  const { runtime, notices, log } = await setup();
  await runtime.handleEncryptedMessage({ roomId: MANAGEMENT, sender: OWNER });
  assert.deepEqual([notices, log], [[], []]);
});

void test("what was written before the encryption still reaches Threema", async () => {
  const { runtime, contactWrites, write, notices, sentTexts, threema } = await setup();
  const room = await contactWrites("direct");
  const { promise, resolve } = Promise.withResolvers<void>();
  threema.answer = promise;
  const written = [write(room, "1"), write(room, "2")];
  const ended = runtime.handleRoomEncryption({ roomId: room });
  resolve();
  await Promise.all([...written, ended]);
  assert.deepEqual(
    sentTexts.map(({ text }) => text),
    ["1", "2"]
  );
  assert.deepEqual(notices, expectedNotices(room));
});

void test("one notice is enough, but without any the portal stays until the user can be told", async () => {
  const { runtime, portals, contactWrites, notices, unreachable, log } = await setup();
  const room = await contactWrites("direct");
  unreachable.add(room).add(MANAGEMENT);
  await runtime.handleRoomEncryption({ roomId: room });
  assert.ok(await portals.getPortalByMatrixRoomId(room));
  assert.equal(log.length, 2, "one line for each notice");

  unreachable.delete(MANAGEMENT);
  await runtime.handleEncryptedMessage({ roomId: room, sender: OWNER });
  assert.deepEqual(notices, expectedNotices(room).slice(1));
  assert.equal(await portals.getPortalByMatrixRoomId(room), undefined);
});

void test("if the homeserver encrypts every new room, the portals stay, and the owner is told once", async () => {
  const s = await setup();
  s.homeserver.encrypts = true;
  const [direct, group] = [await s.contactWrites("direct"), await s.contactWrites("group")];
  for (let run = 0; run < 2; run++) {
    await s.runtime.handleRoomEncryption({ roomId: direct });
    for (const roomId of [direct, group, direct]) await s.runtime.handleEncryptedMessage({ roomId, sender: OWNER });
    s.restart();
  }
  assert.deepEqual(s.notices, [{ roomId: MANAGEMENT, body: FORCED_NOTICE }]);
  assert.equal(await s.contactWrites("direct"), direct, "no further room");
  assert.equal(await s.contactWrites("group"), group);
  assert.equal(s.homeserver.checks, 2, "one check for each start of the bridge");
  assert.equal(s.log.length, 2);
  assert.match(String(s.log[0]![1]), /encryption_enabled_by_default_for_room_type/);

  // The administrator turned it off and restarted the bridge.
  s.homeserver.encrypts = false;
  await s.runtime.handleEncryptedMessage({ roomId: direct, sender: OWNER });
  assert.deepEqual(s.notices.slice(1), expectedNotices(direct));
  assert.notEqual(await s.contactWrites("direct"), direct);
});

void test("the notice about the homeserver is repeated until it was sent", async () => {
  const s = await setup();
  s.homeserver.encrypts = true;
  const roomId = await s.contactWrites("direct");
  s.unreachable.add(MANAGEMENT);
  await s.runtime.handleEncryptedMessage({ roomId, sender: OWNER });
  assert.deepEqual(s.notices, []);
  s.unreachable.clear();
  for (let i = 0; i < 2; i++) await s.runtime.handleEncryptedMessage({ roomId, sender: OWNER });
  assert.deepEqual(s.notices, [{ roomId: MANAGEMENT, body: FORCED_NOTICE }]);
});

void test("a portal ends also if the bridge cannot find out whether new rooms are encrypted", async () => {
  const s = await setup();
  s.homeserver.encrypts = new Error("M_FORBIDDEN");
  const roomId = await s.contactWrites("direct");
  await s.runtime.handleRoomEncryption({ roomId });
  assert.deepEqual(s.notices, expectedNotices(roomId));
  assert.equal(await s.portals.getPortalByMatrixRoomId(roomId), undefined);
});

for (const how of ["encryption", "reset-portal"] as const) {
  void test(`deleting an own message after ${how} ended the portal says that it stays in Threema`, async () => {
    const s = await setup();
    const room = await s.contactWrites("direct");
    s.originals["$own"] = { type: "m.room.message", sender: OWNER };
    s.originals["$of-contact"] = { type: "m.room.message", sender: "@threema_ECHOECHO:localhost" };
    s.originals["$unread"] = { type: "m.room.encrypted", sender: OWNER };
    if (how === "encryption") await s.runtime.handleRoomEncryption({ roomId: room });
    else await s.runtime.endPortal((await s.portals.getPortalByMatrixRoomId(room))!);
    s.notices.length = 0;
    for (const eventId of ["$of-contact", "$unread"]) await s.remove(room, eventId);
    assert.deepEqual(s.notices, [], "nothing of the user is left in Threema");
    await s.remove(room, "$own");
    const body =
      "Not deleted in Threema. This room is no longer linked to Threema. Delete the message in the Threema app.";
    assert.deepEqual(s.notices, [{ roomId: room, body }]);
    await s.remove(MANAGEMENT, "$own");
    assert.equal(s.notices.length, 1, "only in a room that was a portal");
  });
}

void test("a portal that was replaced while the notices were sent stays", async () => {
  const s = await setup();
  const room = await s.contactWrites("direct");
  const portal = (await s.portals.getPortalByMatrixRoomId(room))!;
  const { push } = s.notices;
  s.notices.push = (...notice) => {
    if (s.notices.length === 1) {
      void s.portals.deletePortal(OWNER, LOGIN, portal.threemaConversationId);
      void s.portals.createPortal({ ...portal, matrixRoomId: "!replacement:localhost" });
    }
    return push.apply(s.notices, notice);
  };
  await s.runtime.handleRoomEncryption({ roomId: room });
  assert.ok(await s.portals.getPortalByMatrixRoomId("!replacement:localhost"));
});

void test("many chats at the same time cause only one check of the homeserver", async () => {
  const s = await setup();
  s.homeserver.encrypts = true;
  const rooms = [await s.contactWrites("direct"), await s.contactWrites("group")];
  await Promise.all(rooms.map(async (roomId) => await s.runtime.handleRoomEncryption({ roomId })));
  assert.equal(s.homeserver.checks, 1);
  assert.equal(s.notices.length, 1);
});
