import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pino from "pino";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import {
  endRefusedSession,
  parseSessionRefusal,
  SessionRefusedError,
  type SessionRefusal
} from "../src/session/sessionRefusal.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { patchDeviceInfo } from "../src/threema/HeadlessBackendRuntimeLoader.js";
import type { ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const owner = "@alice:example.com";

async function setup() {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/profiles" });
  const { loginId } = await logins.createUserLogin({ ownerMatrixUserId: owner });
  let loads = 0;
  let clients = 0;
  const createManager = () =>
    new BridgeSessionManager({
      logins,
      clientFactory: () => {
        clients++;
        return {
          hasIdentity: () => Promise.resolve(true),
          loadExistingIdentity: () => {
            loads++;
            return Promise.resolve({ profileDir: "", disconnect: () => Promise.resolve() });
          },
          disconnect: () => Promise.resolve()
        } as unknown as ThreemaBridgeClient;
      }
    });
  const manager = createManager();
  await manager.completePairing(owner);
  const canceled: string[] = [];
  const notices: string[] = [];
  const homeserver = { failures: 0, onFailure: () => Promise.resolve() };
  const refuse = (refusal: SessionRefusal) =>
    endRefusedSession({
      target: { ownerMatrixUserId: owner, loginId },
      refusal,
      reconnectSupervisor: { cancel: (id) => void canceled.push(id) },
      sessionManager: manager,
      managementRooms: { ensureManagementRoom: () => Promise.resolve("!mgmt:example.com") },
      messenger: {
        sendNotice: async (_room, body) => {
          if (homeserver.failures-- > 0) {
            await homeserver.onFailure();
            throw new Error("homeserver is away");
          }
          notices.push(body);
        }
      },
      retryDelayMs: 1,
      commandPrefix: "!threema",
      logger: pino({ enabled: false })
    });
  return {
    loginId,
    manager,
    createManager,
    canceled,
    notices,
    homeserver,
    refuse,
    loads: () => loads,
    clients: () => clients
  };
}

void test("a removed device ends the session for good, tells the user once, and pairing works again", async () => {
  const { loginId, manager, createManager, canceled, notices, refuse, loads, clients } = await setup();
  assert.equal((await manager.getStatus(owner))?.sessionStatus, "running");

  await refuse("client-was-dropped");
  assert.deepEqual(canceled, [loginId]);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /removed in the Threema app.*!threema pair/);
  const status = await manager.getStatus(owner);
  assert.equal(status?.sessionStatus, "error");
  assert.equal(status?.loginStatus, "error");
  assert.match(status?.lastError ?? "", /!threema pair/);

  assert.deepEqual(await createManager().startStoredSessions(), [], "not started after a bridge restart");
  assert.equal(loads(), 1);

  await manager.completePairing(owner);
  assert.equal(loads(), 2);
  assert.equal(clients(), 2, "the client of the ended session is not used again");
  const paired = await manager.getStatus(owner);
  assert.equal(paired?.sessionStatus, "running");
  assert.equal(paired?.loginStatus, "paired");
  assert.equal(paired?.lastError, undefined);
  assert.equal(paired?.endReason, undefined);
});

void test("a refusal before the session is up shows the same advice, not running or starting", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "/profiles" });
  const { loginId } = await logins.createUserLogin({ ownerMatrixUserId: owner });
  await logins.updateUserLoginStatus(loginId, "paired");
  const manager: BridgeSessionManager = new BridgeSessionManager({
    logins,
    clientFactory: () =>
      ({
        hasIdentity: () => Promise.resolve(true),
        // Like ChildWorkerClient: the refusal is reported first, then the load fails.
        loadExistingIdentity: async () => {
          await manager.endSession(loginId, "Send `!threema pair` to link it again.", true);
          throw new SessionRefusedError("client-was-dropped");
        },
        disconnect: () => Promise.resolve()
      }) as unknown as ThreemaBridgeClient
  });
  await manager.startStoredSessions();
  const status = await manager.getStatus(owner);
  assert.equal(status?.loginStatus, "error");
  assert.equal(status?.sessionStatus, "error");
  assert.equal(status?.endReason, "Send `!threema pair` to link it again.");
});

void test("an unsupported protocol version does not ask for a new pairing and starts again after an update", async () => {
  const { manager, createManager, notices, refuse } = await setup();
  await refuse("client-update-required");
  assert.match(notices[0]!, /update the bridge.*do not have to pair again/);
  assert.equal((await manager.getStatus(owner))?.sessionStatus, "error");
  assert.equal((await createManager().startStoredSessions())[0]?.sessionStatus, "running");
});

void test("a device cookie mismatch keeps the login paired and starts again after a restart", async () => {
  const { manager, createManager, notices, refuse } = await setup();
  await refuse("device-cookie-mismatch");
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /another device.*!threema pair.*Threema support.*restarted/);
  assert.doesNotMatch(notices[0]!, /do not have to pair/);
  const status = await manager.getStatus(owner);
  assert.equal(status?.sessionStatus, "error");
  assert.equal(status?.loginStatus, "paired");
  assert.equal((await createManager().startStoredSessions())[0]?.sessionStatus, "running");
});

void test("the notice is sent once the homeserver is back, but not if the session is up again", async () => {
  const away = await setup();
  away.homeserver.failures = 2;
  await away.refuse("client-was-dropped");
  assert.equal(away.notices.length, 1);

  const pairedMeanwhile = await setup();
  pairedMeanwhile.homeserver.failures = 1;
  pairedMeanwhile.homeserver.onFailure = async () => void (await pairedMeanwhile.manager.completePairing(owner));
  await pairedMeanwhile.refuse("client-was-dropped");
  assert.deepEqual(pairedMeanwhile.notices, []);

  const gone = await setup();
  gone.homeserver.failures = Infinity;
  await gone.refuse("client-was-dropped"); // gives up in the end
  assert.deepEqual(gone.notices, []);
});

void test("status tells what to do after a restart", async () => {
  const notices: string[] = [];
  const handler = new ManagementCommandHandler({
    commandPrefix: "!threema",
    clientForUser: () => assert.fail("not used"),
    messenger: {
      sendNotice: (_room, body) => Promise.resolve(void notices.push(body)),
      sendImage: () => Promise.resolve()
    },
    statusForUser: () => Promise.resolve({ loginId: "l", loginStatus: "error", sessionStatus: "stopped" })
  });
  await handler.handle({ roomId: "!r:x", sender: owner, body: "!threema status" });
  assert.match(notices[0]!, /ended this session.*!threema pair/);
});

void test("close codes without a dialog are recognized, temporary ones are not refusals", () => {
  const desk487 = (code: number) =>
    `Connection manager failed to run: Error: TODO(DESK-487): Connection closed (code=${code}, reason=x)`;
  assert.equal(parseSessionRefusal(desk487(4111)), "device-limit-reached");
  assert.equal(parseSessionRefusal(desk487(4114)), "reflection-queue-limit-reached");
  assert.equal(parseSessionRefusal(desk487(4112)), undefined);
  assert.equal(parseSessionRefusal("worker exited unexpectedly (code=1, signal=null)"), undefined);
  assert.equal(parseSessionRefusal("Threema refused the session: constructor"), undefined);
});

void test("the headless runtime reports refusal dialogs instead of throwing, and only those", async () => {
  const source = readFileSync(
    new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
    "utf8"
  );
  const match = /^ {4}function createSystemDialogService\(.*?^ {4}}$/ms.exec(source);
  assert.ok(match);
  const reported: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const create = new Function(
    "createUnsupportedFrontendService",
    "TRANSFER_HANDLER",
    "PROXY_HANDLER",
    `${match[0]}\nreturn createSystemDialogService;`
  )(
    () => ({
      open: () => {
        throw new Error("not available");
      }
    }),
    Symbol("transfer"),
    {}
  ) as (onConnectionError: (error: Error) => void) => { open(dialog: unknown): { closed: Promise<unknown> } };
  const service = create((error) => void reported.push(error.message));

  const upstream = new URL("../../../vendor/threema-desktop/apps/desktop/src/common/", import.meta.url);
  const dialogs = readFileSync(new URL("system-dialog.ts", upstream), "utf8");
  for (const error of [...dialogs.matchAll(/\| '([\w-]+)'/g)].map((m) => m[1]!)) {
    service.open({ type: "connection-error", context: { error } });
    assert.equal(parseSessionRefusal(reported.at(-1)!), error);
  }
  assert.equal(reported.length, 4, "every upstream connection error is covered");
  service.open({ type: "unrecoverable-state" });
  assert.equal(parseSessionRefusal(reported.at(-1)!), "unrecoverable-state");
  assert.throws(() => service.open({ type: "server-alert", context: { text: "x" } }), /not available/);
});

void test("only the encrypted device info gets the bridge version and the homeserver name", () => {
  const upstream = new URL("../../../vendor/threema-desktop/apps/desktop/src/common/", import.meta.url);
  const source = readFileSync(new URL("network/protocol/layer-3-codec.ts", upstream), "utf8");
  const patched = patchDeviceInfo(source);
  const start = patched.indexOf("protobuf.utils.byteEncoder(protobuf.d2d.DeviceInfo, {");
  const deviceInfo = patched.slice(start, patched.indexOf("}).encode", start));
  for (const name of ["BRIDGE_HOMESERVER_NAME", "BRIDGE_VERSION"]) {
    assert.ok(deviceInfo.includes(name));
    assert.equal(patched.split(name).length, 2, `${name} is used nowhere else`);
  }
  assert.throws(() => patchDeviceInfo(patched), /no longer matches/);
});
