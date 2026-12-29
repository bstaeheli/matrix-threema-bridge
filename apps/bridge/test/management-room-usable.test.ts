import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeferredIntentProvider, type BridgeInstance } from "../src/matrix/createDeferredIntentProvider.js";
import { MatrixAppServiceRoomService } from "../src/matrix/MatrixAppServiceRuntime.js";

const bot = "@bot:localhost";

function roomService(readState: (type: string, key: string) => unknown) {
  const intent = {
    ensureRegistered: () => Promise.resolve(),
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

const matrixError = (errcode: string) => Object.assign(new Error(errcode), { errcode });

void test("a management room is not given up because the homeserver is away", async () => {
  const away = roomService(() => {
    throw new Error("connect ECONNREFUSED");
  });
  await assert.rejects(away.isManagementRoomUsable("!mgmt:localhost", "@alice:localhost"), /not reachable/);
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
