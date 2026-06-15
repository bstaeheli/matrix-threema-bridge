import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MatrixAppServiceRoomService,
  type MatrixAppServiceIntent,
  type MatrixAppServiceIntentProvider,
  type MatrixEventContent
} from "../src/matrix/MatrixAppServiceRuntime.js";

const BOT = "@bridgebot:localhost";

interface RoomStateCall {
  readonly roomId: string;
  readonly eventType: string;
  readonly stateKey: string;
  readonly content: MatrixEventContent;
}

/** Minimal recording intent — only the methods the space-wiring / power-level / re-invite paths touch. */
class FakeIntent implements MatrixAppServiceIntent {
  public readonly roomState: RoomStateCall[] = [];
  public readonly joined: string[] = [];
  public readonly invited: Array<{ readonly roomId: string; readonly target: string }> = [];
  public stateContent: Record<string, MatrixEventContent | undefined> = {};
  /** Membership returned by getRoomMembership, keyed by `${roomId}|${userId}`. */
  public membership: Record<string, string | undefined> = {};

  public sendEvent(): Promise<{ readonly event_id: string }> {
    return Promise.resolve({ event_id: "$evt:localhost" });
  }
  public sendRoomState(
    roomId: string,
    eventType: string,
    stateKey: string,
    content: MatrixEventContent
  ): Promise<void> {
    this.roomState.push({ roomId, eventType, stateKey, content });
    return Promise.resolve();
  }
  public join(roomId: string): Promise<void> {
    this.joined.push(roomId);
    return Promise.resolve();
  }
  public invite(roomId: string, target: string): Promise<void> {
    this.invited.push({ roomId, target });
    return Promise.resolve();
  }
  public getRoomMembership(roomId: string, userId: string): Promise<string | undefined> {
    return Promise.resolve(this.membership[`${roomId}|${userId}`]);
  }
  public getRoomStateContent(
    roomId: string,
    eventType: string,
    stateKey: string
  ): Promise<MatrixEventContent | undefined> {
    return Promise.resolve(this.stateContent[`${roomId}|${eventType}|${stateKey}`]);
  }
}

class FakeIntentProvider implements MatrixAppServiceIntentProvider {
  readonly #intents = new Map<string, FakeIntent>();
  public getIntent(matrixUserId = BOT): FakeIntent {
    const existing = this.#intents.get(matrixUserId);
    if (existing !== undefined) return existing;
    const intent = new FakeIntent();
    this.#intents.set(matrixUserId, intent);
    return intent;
  }
}

void test("addRoomToSpace writes m.space.child in the space and m.space.parent in the portal", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });

  await rooms.addRoomToSpace({
    spaceRoomId: "!space:localhost",
    childRoomId: "!portal:localhost",
    via: ["localhost"]
  });

  const bot = intents.getIntent(BOT);
  const child = bot.roomState.find((s) => s.eventType === "m.space.child");
  const parent = bot.roomState.find((s) => s.eventType === "m.space.parent");

  assert.ok(child, "m.space.child written");
  assert.equal(child?.roomId, "!space:localhost");
  assert.equal(child?.stateKey, "!portal:localhost");
  assert.deepEqual(child?.content, { via: ["localhost"] });

  assert.ok(parent, "m.space.parent written");
  assert.equal(parent?.roomId, "!portal:localhost", "parent lives inside the portal");
  assert.equal(parent?.stateKey, "!space:localhost");
  assert.deepEqual(parent?.content, { via: ["localhost"], canonical: true });

  assert.ok(bot.joined.includes("!portal:localhost"), "bot ensure-joins the portal before writing parent");
});

void test("ensureBotPowerInRoom raises the bot to PL 100 via the ghost on a pre-v12 room, preserving other levels", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });
  const ghost = intents.getIntent("@threema_echo:localhost");
  ghost.stateContent["!portal:localhost|m.room.create|"] = { room_version: "11" };
  ghost.stateContent["!portal:localhost|m.room.power_levels|"] = {
    users: { "@threema_echo:localhost": 100, "@alice:localhost": 100 },
    users_default: 0,
    state_default: 50
  };

  await rooms.ensureBotPowerInRoom("!portal:localhost", "@threema_echo:localhost");

  const write = ghost.roomState.find((s) => s.eventType === "m.room.power_levels");
  assert.ok(write, "power levels rewritten");
  assert.deepEqual(write?.content["users"], {
    "@threema_echo:localhost": 100,
    "@alice:localhost": 100,
    [BOT]: 100
  });
  assert.equal((write?.content as { state_default?: number }).state_default, 50, "other keys preserved");
});

void test("ensureBotPowerInRoom skips v12 rooms (the bot is already a supreme additional_creator)", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });
  const ghost = intents.getIntent("@threema_echo:localhost");
  ghost.stateContent["!portal:localhost|m.room.create|"] = { room_version: "12" };
  ghost.stateContent["!portal:localhost|m.room.power_levels|"] = {
    users: { "@threema_echo:localhost": 100 }
  };

  await rooms.ensureBotPowerInRoom("!portal:localhost", "@threema_echo:localhost");

  assert.equal(
    ghost.roomState.filter((s) => s.eventType === "m.room.power_levels").length,
    0,
    "no write attempted on a room version with privileged creators"
  );
});

void test("ensureBotPowerInRoom is a no-op when the bot already holds PL 100", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });
  const ghost = intents.getIntent("@threema_echo:localhost");
  ghost.stateContent["!portal:localhost|m.room.create|"] = { room_version: "11" };
  ghost.stateContent["!portal:localhost|m.room.power_levels|"] = {
    users: { "@threema_echo:localhost": 100, [BOT]: 100 }
  };

  await rooms.ensureBotPowerInRoom("!portal:localhost", "@threema_echo:localhost");

  assert.equal(
    ghost.roomState.filter((s) => s.eventType === "m.room.power_levels").length,
    0,
    "no rewrite when already elevated"
  );
});

void test("ensureOwnerInvited re-invites the owner when they have left, and is a no-op when joined", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });
  const ghost = intents.getIntent("@threema_echo:localhost");

  // Owner has left → ghost re-invites.
  ghost.membership["!left:localhost|@alice:localhost"] = "leave";
  await rooms.ensureOwnerInvited("!left:localhost", "@threema_echo:localhost", "@alice:localhost");
  assert.deepEqual(ghost.invited, [{ roomId: "!left:localhost", target: "@alice:localhost" }]);

  // Owner already joined → no invite, and the throttle prevents a repeat membership check besides.
  ghost.membership["!joined:localhost|@alice:localhost"] = "join";
  await rooms.ensureOwnerInvited("!joined:localhost", "@threema_echo:localhost", "@alice:localhost");
  assert.equal(ghost.invited.length, 1, "no re-invite when the owner is already joined");
});

void test("ensureOwnerInvited throttles repeated checks for the same room", async () => {
  const intents = new FakeIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT });
  const ghost = intents.getIntent("@threema_echo:localhost");
  ghost.membership["!room:localhost|@alice:localhost"] = "leave";

  await rooms.ensureOwnerInvited("!room:localhost", "@threema_echo:localhost", "@alice:localhost");
  await rooms.ensureOwnerInvited("!room:localhost", "@threema_echo:localhost", "@alice:localhost");

  assert.equal(ghost.invited.length, 1, "second call within the throttle window is skipped");
});
