import assert from "node:assert/strict";
import { test } from "node:test";
import { SpaceManager, type SpaceRoomService } from "../src/matrix/SpaceManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";

interface RecordedAddToSpace {
  readonly spaceRoomId: string;
  readonly childRoomId: string;
  readonly via: readonly string[];
}

/** Recording fake of the room service the SpaceManager drives. */
class FakeSpaceRoomService implements SpaceRoomService {
  public ensureSpaceRoomCalls: { name: string; ownerMatrixUserId: string }[] = [];
  public addRoomToSpaceCalls: RecordedAddToSpace[] = [];
  public setSpaceAvatarCalls: string[] = [];
  #nextRoomId = 0;

  public constructor(private readonly behavior: { onEnsure?: () => Promise<void> } = {}) {}

  public async ensureSpaceRoom(o: { name: string; ownerMatrixUserId: string }): Promise<string> {
    this.ensureSpaceRoomCalls.push(o);
    if (this.behavior.onEnsure) await this.behavior.onEnsure();
    return `!space${this.#nextRoomId++}:localhost`;
  }

  public async addRoomToSpace(o: RecordedAddToSpace): Promise<void> {
    this.addRoomToSpaceCalls.push(o);
  }

  public async setSpaceAvatar(spaceRoomId: string): Promise<void> {
    this.setSpaceAvatarCalls.push(spaceRoomId);
  }
}

const OWNER = "@alice:localhost";
const LOGIN = "login-1";

async function seedLogin(
  options: { ownThreemaIdentity?: string; spaceRoomId?: string } = {}
): Promise<InMemoryUserLoginStore> {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/tmp/profiles" });
  await logins.createUserLogin({ ownerMatrixUserId: OWNER, loginId: LOGIN });
  if (options.ownThreemaIdentity !== undefined) {
    await logins.setOwnThreemaIdentity(LOGIN, options.ownThreemaIdentity);
  }
  if (options.spaceRoomId !== undefined) {
    await logins.setSpaceRoomId(LOGIN, options.spaceRoomId);
  }
  return logins;
}

function makeManager(logins: InMemoryUserLoginStore, rooms: SpaceRoomService, enabled = true): SpaceManager {
  return new SpaceManager({
    logins,
    rooms,
    homeserverDomain: "localhost",
    enabled,
    nameTemplate: "Threema ({{identity}})"
  });
}

void test("creates the space once for a login and files each portal under it", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p1:localhost" });
  await manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p2:localhost" });

  assert.equal(rooms.ensureSpaceRoomCalls.length, 1, "space is created exactly once");
  assert.equal(rooms.ensureSpaceRoomCalls[0]?.name, "Threema (ABCD1234)", "name uses the own Threema identity");
  assert.equal(rooms.addRoomToSpaceCalls.length, 2, "both portals are filed under the space");

  const child1 = rooms.addRoomToSpaceCalls[0];
  assert.equal(child1?.childRoomId, "!p1:localhost");
  assert.deepEqual(child1?.via, ["localhost"], "via carries the homeserver domain");

  const persisted = await logins.getUserLogin(LOGIN);
  assert.equal(persisted?.spaceRoomId, rooms.addRoomToSpaceCalls[0]?.spaceRoomId, "space room id is persisted");
});

void test("does nothing when the feature is disabled", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms, false);

  await manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p1:localhost" });

  assert.equal(rooms.ensureSpaceRoomCalls.length, 0);
  assert.equal(rooms.addRoomToSpaceCalls.length, 0);
  assert.equal((await logins.getUserLogin(LOGIN))?.spaceRoomId, undefined);
});

void test("reuses a space room id already persisted on the login (restart path)", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234", spaceRoomId: "!existing:localhost" });
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p1:localhost" });

  assert.equal(rooms.ensureSpaceRoomCalls.length, 0, "no new space when one is already persisted");
  assert.equal(rooms.addRoomToSpaceCalls[0]?.spaceRoomId, "!existing:localhost");
});

void test("falls back to a bare name when the own identity is unknown", async () => {
  const logins = await seedLogin();
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p1:localhost" });

  assert.equal(rooms.ensureSpaceRoomCalls[0]?.name, "Threema", "placeholder is dropped when identity is missing");
});

void test("coalesces concurrent first-portal calls into a single space creation", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const rooms = new FakeSpaceRoomService({ onEnsure: () => gate });
  const manager = makeManager(logins, rooms);

  const p1 = manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p1:localhost" });
  const p2 = manager.ensurePortalInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN, portalRoomId: "!p2:localhost" });
  release();
  await Promise.all([p1, p2]);

  assert.equal(rooms.ensureSpaceRoomCalls.length, 1, "concurrent callers share one space creation");
  assert.equal(rooms.addRoomToSpaceCalls.length, 2);
});

void test("files the login's management room under the space (#44)", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  await logins.setManagementRoomId(LOGIN, "!mgmt:localhost");
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensureManagementRoomInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  assert.equal(rooms.addRoomToSpaceCalls.length, 1, "management room filed under the space");
  assert.equal(rooms.addRoomToSpaceCalls[0]?.childRoomId, "!mgmt:localhost");
});

void test("does not file a management room when the login has none yet", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensureManagementRoomInSpace({ ownerMatrixUserId: OWNER, loginId: LOGIN });

  assert.equal(rooms.addRoomToSpaceCalls.length, 0);
});

void test("ignores a portal for a login that no longer exists", async () => {
  const logins = await seedLogin({ ownThreemaIdentity: "ABCD1234" });
  const rooms = new FakeSpaceRoomService();
  const manager = makeManager(logins, rooms);

  await manager.ensurePortalInSpace({
    ownerMatrixUserId: OWNER,
    loginId: "unknown-login",
    portalRoomId: "!p1:localhost"
  });

  assert.equal(rooms.ensureSpaceRoomCalls.length, 0);
  assert.equal(rooms.addRoomToSpaceCalls.length, 0);
});
