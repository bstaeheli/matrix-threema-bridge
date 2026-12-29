import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import {
  MatrixAppServiceRoomService,
  type MatrixAppServiceIntent,
  type MatrixEventContent
} from "../src/matrix/MatrixAppServiceRuntime.js";
import { SpaceManager } from "../src/matrix/SpaceManager.js";
import type { UserBridgeSessionSnapshot } from "../src/session/BridgeSessionManager.js";
import { backfillPortalsIntoSpaces } from "../src/startup/backfill.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";

const BOT = "@bridgebot:localhost";
const OWNER = "@alice:localhost";
/** The ghost of the login's own Threema ID: the bridge never puts it into a room. */
const OWN_GHOST = "@threema_ownownid:localhost";
const MEMBER_GHOST = "@threema_member01:localhost";
const SPACE = "!space:localhost";
const ROOM = "!group:localhost";
const OWN_GROUP = "group-OWNOWNID-0123456789abcdef";

interface FakeRoom {
  readonly version: string;
  readonly joined: Set<string>;
  readonly invited?: Set<string>;
  /** From version 12 on: may do everything, and is not listed in the power levels. */
  readonly additionalCreators?: readonly string[];
  readonly refusesPowerLevels?: boolean;
  powerLevels: { users: Record<string, number> } & Record<string, unknown>;
}

/** Answers like a homeserver: only joined users read a room, and only enough power writes to it. */
class FakeHomeserver {
  public readonly rooms = new Map<string, FakeRoom>();
  /** Every request, as `<user> <action> <room>`. */
  public readonly requests: string[] = [];
  /** Requests of a user that is not in the room; the Matrix library logs an error for each. */
  public readonly refused: string[] = [];
  public readonly powerLevelWrites: string[] = [];
  public readonly spaceChildren: string[] = [];
  public readonly spaceParents: string[] = [];

  public getIntent(userId = BOT): MatrixAppServiceIntent {
    const inRoom = (roomId: string, action: string): FakeRoom => {
      this.requests.push(`${userId} ${action} ${roomId}`);
      const room = this.rooms.get(roomId);
      if (room?.joined.has(userId) === true) return room;
      this.refused.push(`${userId} ${action} ${roomId}`);
      throw new Error(`User ${userId} not in room ${roomId}, and room previews are disabled`);
    };
    return {
      sendEvent: async () => ({ event_id: "$event:localhost" }),
      join: async (roomId) => {
        const room = this.rooms.get(roomId);
        if (room?.invited?.delete(userId) === true) room.joined.add(userId);
        inRoom(roomId, "join");
      },
      // The adapter of the bridge turns a refused read into undefined or an empty list.
      getJoinedMembers: async (roomId) => {
        try {
          return [...inRoom(roomId, "members").joined];
        } catch {
          return [];
        }
      },
      getRoomStateContent: async (roomId, eventType) => {
        try {
          const room = inRoom(roomId, eventType);
          return eventType === "m.room.create"
            ? { room_version: room.version, additional_creators: room.additionalCreators }
            : room.powerLevels;
        } catch {
          return undefined;
        }
      },
      sendRoomState: async (roomId, eventType, stateKey, content) => {
        if (eventType === "m.space.child") {
          this.spaceChildren.push(stateKey);
          return;
        }
        const room = inRoom(roomId, eventType);
        const isCreator = room.additionalCreators?.includes(userId) === true;
        const power = isCreator ? Infinity : (room.powerLevels.users[userId] ?? 0);
        if (eventType === "m.room.power_levels" && room.refusesPowerLevels === true) throw new Error("M_FORBIDDEN");
        const newUsers = (content as { users?: Record<string, number> }).users ?? {};
        if (power < Math.max(50, ...Object.values(newUsers))) throw new Error("M_FORBIDDEN");
        if (eventType === "m.space.parent") {
          this.spaceParents.push(roomId);
        } else {
          this.powerLevelWrites.push(`${userId} ${roomId}`);
          room.powerLevels = content as MatrixEventContent & FakeRoom["powerLevels"];
        }
      }
    };
  }
}

async function runBackfill(homeserver: FakeHomeserver, portals: Record<string, string>): Promise<string[]> {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/profiles" });
  const { loginId } = await logins.createUserLogin({ ownerMatrixUserId: OWNER });
  await logins.setSpaceRoomId(loginId, SPACE);
  const portalStore = new InMemoryPortalStore();
  for (const [threemaConversationId, matrixRoomId] of Object.entries(portals)) {
    await portalStore.createPortal({
      ownerMatrixUserId: OWNER,
      loginId,
      threemaConversationId,
      matrixRoomId,
      conversationType: threemaConversationId.startsWith("group-") ? "group" : "direct"
    });
  }
  const roomService = new MatrixAppServiceRoomService({ intents: homeserver, botMatrixUserId: BOT });
  const logLines: string[] = [];
  await backfillPortalsIntoSpaces({
    session: { ownerMatrixUserId: OWNER, loginId } as UserBridgeSessionSnapshot,
    portalStore,
    roomService,
    spaceManager: new SpaceManager({
      logins,
      rooms: roomService,
      homeserverDomain: "localhost",
      enabled: true,
      nameTemplate: "Threema"
    }),
    homeserverDomain: "localhost",
    logger: pino({ level: "info" }, { write: (line: string) => void logLines.push(line) })
  });
  return logLines;
}

for (const { name, version, users, additionalCreators } of [
  { name: "the bot is admin", version: "10", users: { [MEMBER_GHOST]: 100, [OWNER]: 100, [BOT]: 100 } },
  { name: "room version 12", version: "12", users: {}, additionalCreators: [OWNER, BOT] }
]) {
  void test(`own group, own ghost not in the room, ${name}: nobody outside the room asks, nothing changes`, async () => {
    const homeserver = new FakeHomeserver();
    const joined = new Set([BOT, OWNER, MEMBER_GHOST]);
    homeserver.rooms.set(ROOM, { version, joined, powerLevels: { users }, additionalCreators });

    const logLines = await runBackfill(homeserver, { [OWN_GROUP]: ROOM });

    assert.deepEqual(homeserver.refused, []);
    assert.deepEqual(
      homeserver.requests.filter((request) => request.startsWith(OWN_GHOST)),
      []
    );
    assert.deepEqual(homeserver.powerLevelWrites, []);
    assert.deepEqual(homeserver.spaceChildren, [ROOM]);
    assert.deepEqual(homeserver.spaceParents, [ROOM]);
    assert.deepEqual(logLines, []);
  });
}

void test("old room: a joined ghost with enough power makes the bot admin, other levels are kept", async () => {
  const homeserver = new FakeHomeserver();
  const weakGhost = "@threema_creator1:localhost";
  homeserver.rooms.set(ROOM, {
    version: "10",
    joined: new Set([BOT, OWNER, weakGhost, MEMBER_GHOST]),
    powerLevels: { users: { [OWNER]: 100, [weakGhost]: 50, [MEMBER_GHOST]: 100 }, state_default: 50, ban: 60 }
  });

  // The group's creator is in the room, but a member's message created the room.
  await runBackfill(homeserver, { "group-CREATOR1-0123456789abcdef": ROOM });

  assert.deepEqual(homeserver.powerLevelWrites, [`${MEMBER_GHOST} ${ROOM}`]);
  assert.deepEqual(homeserver.rooms.get(ROOM)?.powerLevels, {
    users: { [OWNER]: 100, [weakGhost]: 50, [MEMBER_GHOST]: 100, [BOT]: 100 },
    state_default: 50,
    ban: 60
  });
  assert.deepEqual(homeserver.spaceParents, [ROOM]);
});

void test("old room: a bot that is only invited joins first and then becomes admin", async () => {
  const homeserver = new FakeHomeserver();
  homeserver.rooms.set(ROOM, {
    version: "10",
    joined: new Set([OWNER, MEMBER_GHOST]),
    invited: new Set([BOT]),
    powerLevels: { users: { [MEMBER_GHOST]: 100 } }
  });

  await runBackfill(homeserver, { "contact-MEMBER01": ROOM });

  assert.deepEqual(homeserver.refused, []);
  assert.deepEqual(homeserver.powerLevelWrites, [`${MEMBER_GHOST} ${ROOM}`]);
  assert.deepEqual(homeserver.spaceParents, [ROOM]);
});

for (const { name, room } of [
  {
    name: "room version 12 that the bot is no creator of",
    room: { version: "12", additionalCreators: [OWNER], powerLevels: { users: {} } }
  },
  {
    name: "the homeserver refuses the new power levels",
    room: { version: "10", refusesPowerLevels: true, powerLevels: { users: { [MEMBER_GHOST]: 100 } } }
  }
]) {
  void test(`${name}: nothing changes, and the log says that the bot has no admin rights`, async () => {
    const homeserver = new FakeHomeserver();
    homeserver.rooms.set(ROOM, { ...room, joined: new Set([BOT, OWNER, MEMBER_GHOST]) });

    const logLines = await runBackfill(homeserver, { "contact-MEMBER01": ROOM });

    assert.equal(logLines.length, 1);
    assert.deepEqual(homeserver.powerLevelWrites, []);
    assert.deepEqual(homeserver.spaceChildren, [ROOM]);
  });
}

void test("room version 12: a bot that is no creator but has power level 100 is admin", async () => {
  const homeserver = new FakeHomeserver();
  homeserver.rooms.set(ROOM, {
    version: "12",
    joined: new Set([BOT, OWNER, MEMBER_GHOST]),
    powerLevels: { users: { [BOT]: 100 } }
  });

  assert.deepEqual(await runBackfill(homeserver, { "contact-MEMBER01": ROOM }), []);
  assert.deepEqual(homeserver.spaceParents, [ROOM]);
});

void test("old room without a ghost that has enough power: skipped with one log line, the rest goes on", async () => {
  const homeserver = new FakeHomeserver();
  const users = { [OWNER]: 100, [OWN_GHOST]: 100, [MEMBER_GHOST]: 50 };
  homeserver.rooms.set(ROOM, {
    version: "10",
    joined: new Set([BOT, OWNER, MEMBER_GHOST]),
    powerLevels: { users }
  });
  const nextRoom = "!next:localhost";
  homeserver.rooms.set(nextRoom, {
    version: "10",
    joined: new Set([BOT, OWNER, MEMBER_GHOST]),
    powerLevels: { users: { [MEMBER_GHOST]: 100 } }
  });

  const logLines = await runBackfill(homeserver, { [OWN_GROUP]: ROOM, "contact-MEMBER01": nextRoom });

  assert.deepEqual(homeserver.refused, []);
  assert.deepEqual(homeserver.rooms.get(ROOM)?.powerLevels, { users });
  assert.deepEqual(
    homeserver.requests.filter((request) => request.startsWith(OWNER)),
    [],
    "never acts as the owner, who is admin too"
  );
  assert.equal(logLines.length, 1);
  assert.equal((JSON.parse(logLines[0]!) as { roomId: string }).roomId, ROOM);
  assert.deepEqual(homeserver.spaceChildren, [ROOM, nextRoom]);
  assert.deepEqual(homeserver.powerLevelWrites, [`${MEMBER_GHOST} ${nextRoom}`]);
  assert.deepEqual(homeserver.spaceParents, [nextRoom]);
});
