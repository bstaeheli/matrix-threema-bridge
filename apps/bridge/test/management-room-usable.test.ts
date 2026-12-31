import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeferredIntentProvider, type BridgeInstance } from "../src/matrix/createDeferredIntentProvider.js";
import { MatrixAppServiceRoomService } from "../src/matrix/MatrixAppServiceRuntime.js";

const bot = "@bot:localhost";

function roomService(readState: (type: string, key: string) => unknown, left: string[] = []) {
  const intent = {
    ensureRegistered: () => Promise.resolve(),
    createRoom: () => Promise.resolve({ room_id: "!check:localhost" }),
    leave: (roomId: string) => Promise.resolve(left.push(roomId)),
    botSdkIntent: {
      underlyingClient: {
        getRoomStateEvent: async (_room: string, type: string, key: string) =>
          await Promise.resolve(readState(type, key))
      }
    }
  };
  const intents = createDeferredIntentProvider(() => ({ getIntent: () => intent }) as unknown as BridgeInstance);
  return new MatrixAppServiceRoomService({ intents, botMatrixUserId: bot });
}

const matrixError = (errcode: string) => Object.assign(new Error(errcode), { errcode, statusCode: 404 });

void test("a management room is not given up because the homeserver is away", async () => {
  const away = roomService(() => {
    throw new Error("connect ECONNREFUSED");
  });
  await assert.rejects(away.isManagementRoomUsable("!mgmt:localhost", "@alice:localhost"), /not reachable/);
  await assert.rejects(away.isRoomEncrypted("!mgmt:localhost"), "the caller must know that this is not known");
});

void test("a management room is not usable if the bot or the owner is not in it", async () => {
  const left = (missing: string, errcode: string) =>
    roomService((type, key) => {
      if (type === "m.room.encryption") throw matrixError("M_NOT_FOUND");
      if (key === missing) throw matrixError(errcode);
      return { membership: "join" };
    }).isManagementRoomUsable("!mgmt:localhost", "@alice:localhost");
  assert.equal(await left("nobody", ""), true);
  assert.equal(await left(bot, "M_FORBIDDEN"), false);
  assert.equal(await left("@alice:localhost", "M_NOT_FOUND"), false);
});

void test("an encrypted management room is usable only if the caller accepts that", async () => {
  const rooms = roomService((type) => (type === "m.room.encryption" ? { algorithm: "x" } : { membership: "join" }));
  assert.equal(await rooms.isManagementRoomUsable("!mgmt:localhost", "@alice:localhost"), false);
  assert.equal(await rooms.isManagementRoomUsable("!mgmt:localhost", "@alice:localhost", true), true);
});

void test("an empty room, which the bot leaves again, shows whether the homeserver encrypts new rooms", async () => {
  const left: string[] = [];
  const encrypting = roomService(() => ({ algorithm: "m.megolm.v1.aes-sha2" }), left);
  assert.equal(await encrypting.encryptsNewRooms(), true);
  const plain = roomService(() => {
    throw matrixError("M_NOT_FOUND");
  }, left);
  assert.equal(await plain.encryptsNewRooms(), false);
  const away = roomService(() => {
    throw new Error("connect ECONNREFUSED");
  }, left);
  await assert.rejects(away.encryptsNewRooms(), /not reachable|ECONNREFUSED/);
  assert.deepEqual(left, Array(3).fill("!check:localhost"));
});
