import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementRoomManager, type ManagementRoomService } from "../src/matrix/ManagementRoomManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import type { ManagementImageMessage, ManagementMessenger } from "../src/management/ManagementCommandHandler.js";

const OWNER = "@alice:localhost";
const LOGIN = "login-1";
const WELCOME = "Welcome to the Threema bridge.";
const ROOM_NAME = "Threema Bridge";

/** Recording fake of the room service the manager drives (all ops run as the bot). */
class FakeManagementRoomService implements ManagementRoomService {
  public createCalls: { name: string; ownerMatrixUserId: string }[] = [];
  public leaveCalls: string[] = [];
  public joinCalls: string[] = [];
  public usable = new Map<string, boolean>();
  public encrypted = new Set<string>();
  public members = new Map<string, readonly string[]>();
  #nextRoomId = 0;

  public async createManagementRoom(options: { name: string; ownerMatrixUserId: string }): Promise<string> {
    this.createCalls.push(options);
    return `!mgmt${this.#nextRoomId++}:localhost`;
  }
  public async isManagementRoomUsable(roomId: string): Promise<boolean> {
    return this.usable.get(roomId) ?? false;
  }
  public async isRoomEncrypted(roomId: string): Promise<boolean> {
    return this.encrypted.has(roomId);
  }
  public async leaveRoom(roomId: string): Promise<void> {
    this.leaveCalls.push(roomId);
  }
  public async joinRoom(roomId: string): Promise<void> {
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

async function seedLogin(managementRoomId?: string): Promise<InMemoryUserLoginStore> {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: OWNER, loginId: LOGIN });
  if (managementRoomId !== undefined) {
    await logins.setManagementRoomId(LOGIN, managementRoomId);
  }
  return logins;
}

function makeManager(
  logins: InMemoryUserLoginStore,
  rooms: ManagementRoomService,
  messenger: ManagementMessenger,
  onManagementRoomReady?: (o: { ownerMatrixUserId: string; loginId: string }) => Promise<void>
) {
  return new ManagementRoomManager({
    logins,
    rooms,
    messenger,
    resolveDefaultLoginId: async () => LOGIN,
    roomName: ROOM_NAME,
    welcomeText: WELCOME,
    onManagementRoomReady
  });
}

void test("ensureManagementRoom creates an unencrypted room, persists it, and welcomes the owner", async () => {
  const logins = await seedLogin();
  const rooms = new FakeManagementRoomService();
  const messenger = new RecordingMessenger();
  const manager = makeManager(logins, rooms, messenger);

  const roomId = await manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  assert.equal(rooms.createCalls.length, 1);
  assert.equal(rooms.createCalls[0]?.name, ROOM_NAME);
  assert.equal((await logins.getUserLogin(LOGIN))?.managementRoomId, roomId, "room id is persisted");
  assert.deepEqual(messenger.notices, [{ roomId, body: WELCOME }], "welcome sent into the new room");
});

void test("ensureManagementRoom reuses a usable persisted room without creating a new one", async () => {
  const logins = await seedLogin("!existing:localhost");
  const rooms = new FakeManagementRoomService();
  rooms.usable.set("!existing:localhost", true);
  const messenger = new RecordingMessenger();
  const manager = makeManager(logins, rooms, messenger);

  const roomId = await manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  assert.equal(roomId, "!existing:localhost");
  assert.equal(rooms.createCalls.length, 0, "no new room when the existing one is usable");
  assert.equal(messenger.notices.length, 0, "no welcome on reuse");
});

void test("ensureManagementRoom replaces an unusable persisted room (e.g. it became encrypted)", async () => {
  const logins = await seedLogin("!stale:localhost");
  const rooms = new FakeManagementRoomService();
  rooms.usable.set("!stale:localhost", false);
  const messenger = new RecordingMessenger();
  const manager = makeManager(logins, rooms, messenger);

  const roomId = await manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  assert.notEqual(roomId, "!stale:localhost");
  assert.equal(rooms.createCalls.length, 1);
  assert.equal((await logins.getUserLogin(LOGIN))?.managementRoomId, roomId);
});

void test("ensureManagementRoom coalesces concurrent calls into a single creation", async () => {
  const logins = await seedLogin();
  const rooms = new FakeManagementRoomService();
  const messenger = new RecordingMessenger();
  const manager = makeManager(logins, rooms, messenger);

  const [a, b] = await Promise.all([
    manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN }),
    manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN })
  ]);

  assert.equal(a, b, "both callers get the same room");
  assert.equal(rooms.createCalls.length, 1, "only one room is created");
});

void test("fires onManagementRoomReady after creating and after adopting (to file into the space)", async () => {
  const logins = await seedLogin();
  const rooms = new FakeManagementRoomService();
  const messenger = new RecordingMessenger();
  const ready: string[] = [];
  const manager = makeManager(logins, rooms, messenger, async ({ loginId }) => {
    ready.push(loginId);
  });

  await manager.ensureManagementRoom({ ownerMatrixUserId: OWNER, loginId: LOGIN });
  await manager.adoptManagementRoom({ ownerMatrixUserId: OWNER, roomId: "!chat:localhost", loginId: LOGIN });

  assert.deepEqual(ready, [LOGIN, LOGIN], "callback fires for both the created and adopted room");
});

void test("adoptManagementRoom records a new room once and welcomes, but is a no-op on re-adopt", async () => {
  const logins = await seedLogin();
  const rooms = new FakeManagementRoomService();
  const messenger = new RecordingMessenger();
  const manager = makeManager(logins, rooms, messenger);

  await manager.adoptManagementRoom({ ownerMatrixUserId: OWNER, roomId: "!chat:localhost", loginId: LOGIN });
  await manager.adoptManagementRoom({ ownerMatrixUserId: OWNER, roomId: "!chat:localhost", loginId: LOGIN });

  assert.equal((await logins.getUserLogin(LOGIN))?.managementRoomId, "!chat:localhost");
  assert.equal(messenger.notices.length, 1, "welcome only sent the first time");
});
