import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  sendConnectionFailingNotice,
  sendSessionDownNotice,
  type SessionNoticeOptions
} from "../src/session/sessionNotice.js";

function setup() {
  const login = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
  const status = { ...login, sessionStatus: "running", connection: "failing" };
  const sent: string[] = [];
  const homeserver = { isAway: false };
  const options = {
    target: login,
    sessionManager: { listStatuses: async () => [status] },
    managementRooms: { ensureManagementRoom: async () => "!management" },
    messenger: {
      sendNotice: async (_roomId: string, body: string) => {
        if (homeserver.isAway) throw new Error("the homeserver is away");
        sent.push(body);
      }
    },
    logger: { error: () => {} },
    retryDelayMs: 5
  } as unknown as SessionNoticeOptions;
  return { status, sent, homeserver, options };
}

void test("a failing connection is reported once, also if the homeserver is away at first", async () => {
  const { sent, homeserver, options } = setup();
  homeserver.isAway = true;
  const done = sendConnectionFailingNotice(options, "failing");
  await delay(20);
  homeserver.isAway = false;
  await done;
  assert.deepEqual(sent, ["failing"]);
});

void test("it is not reported if the connection works again, or if the session ended meanwhile", async () => {
  for (const change of [{ connection: "connected" }, { sessionStatus: "error" }]) {
    const { status, sent, homeserver, options } = setup();
    homeserver.isAway = true;
    const done = sendConnectionFailingNotice(options, "failing");
    await delay(20);
    Object.assign(status, change);
    homeserver.isAway = false;
    await done;
    assert.deepEqual(sent, []);
  }
});

void test("a session that runs is not reported as down", async () => {
  const { sent, options, status } = setup();
  await sendSessionDownNotice(options, "down");
  Object.assign(status, { sessionStatus: "error" });
  await sendSessionDownNotice(options, "down");
  assert.deepEqual(sent, ["down"]);
});
