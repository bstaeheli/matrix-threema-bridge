import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { MatrixAppServiceRuntime } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ManagementRoomManager, type ManagementRoomService } from "../src/matrix/ManagementRoomManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { AppServiceTextMessageRouter } from "../src/matrix/AppServiceTextMessageRouter.js";
import type {
  ManagementCommandHandler,
  ManagementImageMessage,
  ManagementMessenger
} from "../src/management/ManagementCommandHandler.js";

const BOT = "@bridgebot:localhost";
const OWNER = "@alice:localhost";
const STRANGER = "@mallory:localhost";
const GHOST = "@threema_ECHOECHO:localhost";
const LOGIN = "login-1";

class FakeManagementRoomService implements ManagementRoomService {
  public createCalls: { name: string; ownerMatrixUserId: string }[] = [];
  public leaveCalls: string[] = [];
  public joinCalls: string[] = [];
  public encrypted = new Set<string>();
  public newRoomsAreEncrypted = false;
  /** What fails, for example because the homeserver does not answer. */
  public failing: "join" | "encryption" | undefined;
  public members = new Map<string, readonly string[]>();
  #next = 0;
  public async createManagementRoom(o: { name: string; ownerMatrixUserId: string }): Promise<string> {
    this.createCalls.push(o);
    return `!mgmt${this.#next++}:localhost`;
  }
  public async isManagementRoomUsable(): Promise<boolean> {
    return false;
  }
  public async isRoomEncrypted(roomId: string): Promise<boolean> {
    if (this.failing === "encryption") throw new Error("the homeserver does not answer");
    return this.encrypted.has(roomId);
  }
  public async encryptsNewRooms(): Promise<boolean> {
    return this.newRoomsAreEncrypted;
  }
  public async leaveRoom(roomId: string): Promise<void> {
    this.leaveCalls.push(roomId);
  }
  public async joinRoom(roomId: string): Promise<void> {
    if (this.failing === "join") throw new Error("the homeserver does not answer");
    this.joinCalls.push(roomId);
  }
  public async getJoinedMembers(roomId: string): Promise<readonly string[]> {
    return this.members.get(roomId) ?? [];
  }
}

class RecordingMessenger implements ManagementMessenger {
  public notices: { roomId: string; body: string }[] = [];
  public async sendNotice(roomId: string, body: string): Promise<void> {
    this.notices.push({ roomId, body });
  }
  public async sendImage(_roomId: string, _image: ManagementImageMessage): Promise<void> {}
}

async function setup() {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: OWNER, loginId: LOGIN });
  const rooms = new FakeManagementRoomService();
  const messenger = new RecordingMessenger();
  const warnings: string[] = [];
  const logger = { warn: (_fields: unknown, text?: string) => void warnings.push(text ?? "") };
  const managementRooms = new ManagementRoomManager({
    logins,
    rooms,
    messenger,
    resolveDefaultLoginId: async () => LOGIN,
    roomName: "Threema Bridge",
    welcomeText: "Welcome.",
    logger
  });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: BOT,
    isAllowedUser: (id) => id === OWNER,
    isGhostUser: (id) => id.startsWith("@threema_"),
    managementCommands: {} as ManagementCommandHandler,
    logger,
    outgoingText: { getPortal: async () => undefined } as unknown as AppServiceTextMessageRouter,
    managementRooms
  });
  return { runtime, rooms, messenger, logins, warnings };
}

void test("bot invited to an encrypted room → declines and provisions an unencrypted room", async () => {
  const { runtime, rooms, logins } = await setup();
  await runtime.handleBotInvite({ roomId: "!enc:localhost", inviter: OWNER, isEncryptedHint: true });

  assert.deepEqual(rooms.leaveCalls, ["!enc:localhost"], "declines the encrypted room");
  assert.equal(rooms.joinCalls.length, 0, "never joins an encrypted room");
  assert.equal(rooms.createCalls.length, 1, "provisions a fresh management room");
  assert.ok((await logins.getUserLogin(LOGIN))?.managementRoomId, "new room is persisted");
});

void test("bot invited to an unencrypted room → joins and adopts it as management room", async () => {
  const { runtime, rooms, messenger, logins } = await setup();
  await runtime.handleBotInvite({ roomId: "!chat:localhost", inviter: OWNER, isEncryptedHint: false });

  assert.deepEqual(rooms.joinCalls, ["!chat:localhost"]);
  assert.equal(rooms.createCalls.length, 0, "no new room — the invited one is adopted");
  assert.equal((await logins.getUserLogin(LOGIN))?.managementRoomId, "!chat:localhost");
  assert.deepEqual(messenger.notices, [{ roomId: "!chat:localhost", body: "Welcome." }]);
});

void test("bot invited to a room that turns out encrypted after join → leaves and provisions", async () => {
  const { runtime, rooms } = await setup();
  rooms.encrypted.add("!sneaky:localhost");
  await runtime.handleBotInvite({ roomId: "!sneaky:localhost", inviter: OWNER, isEncryptedHint: false });

  assert.deepEqual(rooms.joinCalls, ["!sneaky:localhost"], "joins first (hint said clear)");
  assert.deepEqual(rooms.leaveCalls, ["!sneaky:localhost"], "leaves once it sees encryption");
  assert.equal(rooms.createCalls.length, 1, "provisions a fresh room");
});

void test("bot invited by a non-allowed user → declines, never provisions", async () => {
  const { runtime, rooms, logins } = await setup();
  await runtime.handleBotInvite({ roomId: "!spam:localhost", inviter: STRANGER, isEncryptedHint: false });

  assert.deepEqual(rooms.leaveCalls, ["!spam:localhost"]);
  assert.equal(rooms.createCalls.length, 0);
  assert.equal((await logins.getUserLogin(LOGIN))?.managementRoomId, undefined);
});

void test("a declined invitation is logged once for each user", async () => {
  const { runtime, rooms, warnings } = await setup();
  for (const inviter of [STRANGER, STRANGER, "@other:localhost", STRANGER]) {
    await runtime.handleBotInvite({ roomId: "!spam:localhost", inviter, isEncryptedHint: false });
  }
  assert.equal(rooms.leaveCalls.length, 4);
  assert.deepEqual(warnings, [
    `Declined an invitation from ${STRANGER}: not in bridge.allowed_users.`,
    "Declined an invitation from @other:localhost: not in bridge.allowed_users."
  ]);
  await runtime.handleBotInvite({ roomId: "!chat:localhost", inviter: OWNER, isEncryptedHint: false });
  assert.equal(warnings.length, 2);
});

void test("encryption in a former portal (has ghost members) is left untouched", async () => {
  const { runtime, rooms } = await setup();
  rooms.members.set("!portal:localhost", [BOT, OWNER, GHOST]);
  await runtime.handleRoomEncryption({ roomId: "!portal:localhost" });

  assert.equal(rooms.leaveCalls.length, 0, "portal is not abandoned");
  assert.equal(rooms.createCalls.length, 0, "portal is not mistaken for a management room");
});

void test("encryption in a room whose members cannot be read is left untouched: it can be a former portal", async () => {
  const { runtime, rooms, warnings } = await setup();
  await runtime.handleRoomEncryption({ roomId: "!portal:localhost" });
  assert.deepEqual([rooms.leaveCalls, rooms.createCalls], [[], []]);
  assert.equal(warnings.length, 1);
});

for (const failing of ["join", "encryption"] as const) {
  void test(`a room is not adopted if the bridge cannot know whether it is encrypted (${failing} fails)`, async () => {
    const { runtime, rooms, logins, warnings } = await setup();
    rooms.failing = failing;
    await runtime.handleBotInvite({ roomId: "!chat:localhost", inviter: OWNER, isEncryptedHint: false });
    const { managementRoomId } = (await logins.getUserLogin(LOGIN))!;
    assert.equal(managementRoomId, "!mgmt0:localhost", "a new room instead");
    assert.deepEqual(rooms.leaveCalls, ["!chat:localhost"]);
    assert.equal(warnings.length, 1);
  });
}

void test("encryption in a bot+owner room → leaves and re-provisions for the owner", async () => {
  const { runtime, rooms, logins } = await setup();
  rooms.members.set("!mgmt:localhost", [BOT, OWNER]);
  await runtime.handleRoomEncryption({ roomId: "!mgmt:localhost" });

  assert.deepEqual(rooms.leaveCalls, ["!mgmt:localhost"]);
  assert.equal(rooms.createCalls.length, 1);
  assert.ok((await logins.getUserLogin(LOGIN))?.managementRoomId);
});

void test("if the homeserver encrypts every new room, a new one is no way out", async () => {
  const { runtime, rooms, warnings } = await setup();
  rooms.newRoomsAreEncrypted = true;
  rooms.members.set("!mgmt:localhost", [BOT, OWNER]);
  for (let i = 0; i < 2; i++) await runtime.handleRoomEncryption({ roomId: "!mgmt:localhost" });
  assert.deepEqual([rooms.leaveCalls, rooms.createCalls], [[], []]);
  assert.equal(warnings.length, 1);
});

void test("encryption in a bot + non-allowed user room → leaves but does not provision", async () => {
  const { runtime, rooms } = await setup();
  rooms.members.set("!rando:localhost", [BOT, STRANGER]);
  await runtime.handleRoomEncryption({ roomId: "!rando:localhost" });

  assert.deepEqual(rooms.leaveCalls, ["!rando:localhost"]);
  assert.equal(rooms.createCalls.length, 0);
});
