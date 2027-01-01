import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ManagementCommandHandler,
  type ManagementUserStatus,
  type ManagementImageMessage,
  type ManagementMessenger
} from "../src/management/ManagementCommandHandler.js";
import type {
  LoadedThreemaIdentity,
  PairingState,
  SendMediaMessageOptions,
  StartPairingOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";
import { PairingStoppedError, PairingTimeoutError } from "../src/threema/ThreemaBridgeClient.js";
import { UserFacingError } from "../src/userMessage.js";

class RecordingMessenger implements ManagementMessenger {
  public readonly notices: { readonly roomId: string; readonly body: string }[] = [];
  public readonly images: { readonly roomId: string; readonly image: ManagementImageMessage }[] = [];

  public sendNotice(roomId: string, body: string): Promise<void> {
    this.notices.push({ roomId, body });
    return Promise.resolve();
  }

  public sendImage(roomId: string, image: ManagementImageMessage): Promise<void> {
    this.images.push({ roomId, image });
    return Promise.resolve();
  }
}

class FakeThreemaBridgeClient implements ThreemaBridgeClient {
  public startPairingCalls: StartPairingOptions[] = [];
  public mediaCalls: SendMediaMessageOptions[] = [];

  public hasIdentity(): Promise<boolean> {
    return Promise.resolve(false);
  }

  public loadExistingIdentity(): Promise<LoadedThreemaIdentity> {
    return Promise.reject(new Error("not used"));
  }

  public async startPairing(options: StartPairingOptions) {
    this.startPairingCalls.push(options);
    await options.onPairingState?.({
      state: "waiting-for-handshake",
      joinUri: "threema://secret-join-uri",
      qrCode: {
        payload: "threema://secret-join-uri",
        svg: "<svg>qr</svg>",
        terminal: "terminal qr"
      }
    });
    await options.onPairingState?.({
      state: "nominated",
      rph: [0, 1, 127],
      emojis: [
        { codepoints: ["1F435"], emoji: "🐵" },
        { codepoints: ["1F436"], emoji: "🐶" },
        { codepoints: ["1F463"], emoji: "👣" }
      ]
    });

    return { profileDir: "profiles/alice", states: [] };
  }

  public sendTextMessage() {
    return Promise.reject(new Error("not used"));
  }

  public sendMediaMessage(options: SendMediaMessageOptions) {
    this.mediaCalls.push(options);
    return Promise.reject(new Error("not used"));
  }
}

void test("handles !threema pair by sending QR image and emoji comparison states", async () => {
  const messenger = new RecordingMessenger();
  const client = new FakeThreemaBridgeClient();
  const handler = new ManagementCommandHandler({
    clientForUser: (matrixUserId) => {
      assert.equal(matrixUserId, "@alice:localhost");
      return Promise.resolve(client);
    },
    commandPrefix: "!threema",
    keyStoragePasswordForUser: () => Promise.resolve("password"),
    messenger
  });

  assert.equal(
    await handler.handle({
      body: "!threema pair",
      roomId: "!admin:localhost",
      sender: "@alice:localhost"
    }),
    true
  );

  assert.equal(client.startPairingCalls.length, 1);
  assert.equal(client.startPairingCalls[0]?.keyStoragePassword, "password");
  assert.deepEqual(messenger.images, [
    {
      roomId: "!admin:localhost",
      image: {
        body: "Threema pairing QR code.svg",
        contentType: "image/svg+xml",
        data: "<svg>qr</svg>",
        textFallback:
          "Scan this QR code in the Threema app on your phone: Settings → Threema 2.0 for Desktop (Beta) → " +
          "Add device. On Android, open Settings from the main menu (⋮)."
      }
    }
  ]);
  assert.match(messenger.notices[0]?.body ?? "", /Scan the QR code in the Threema app on your phone: Settings → /);
  assert.match(messenger.notices[1]?.body ?? "", /🐵 🐶 👣/);
  assert.doesNotMatch(JSON.stringify([...messenger.notices, ...messenger.images]), /secret-join-uri/);
});

void test("ignores non-management messages", async () => {
  const messenger = new RecordingMessenger();
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger
  });

  assert.equal(
    await handler.handle({
      body: "hello",
      roomId: "!admin:localhost",
      sender: "@alice:localhost"
    }),
    false
  );
  assert.deepEqual(messenger.notices, []);
  assert.deepEqual(messenger.images, []);
});

void test("handles help, status, and stop-pairing management commands", async () => {
  const messenger = new RecordingMessenger();
  let stopPairingCalled = false;
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger,
    statusForUser: (matrixUserId) => {
      assert.equal(matrixUserId, "@alice:localhost");
      return Promise.resolve({
        loginStatus: "paired",
        sessionStatus: "running",
        connection: "connected",
        doublePuppet: "enabled"
      });
    },
    stopPairingForUser: (matrixUserId) => {
      assert.equal(matrixUserId, "@alice:localhost");
      stopPairingCalled = true;
      return Promise.resolve(true);
    }
  });

  assert.equal(
    await handler.handle({
      body: "!threema help",
      roomId: "!admin:localhost",
      sender: "@alice:localhost"
    }),
    true
  );
  assert.equal(
    await handler.handle({
      body: "!threema status",
      roomId: "!admin:localhost",
      sender: "@alice:localhost"
    }),
    true
  );
  assert.equal(
    await handler.handle({
      body: "!threema stop-pairing",
      roomId: "!admin:localhost",
      sender: "@alice:localhost"
    }),
    true
  );

  assert.match(messenger.notices[0]?.body ?? "", /Threema bridge commands/);
  assert.doesNotMatch(messenger.notices[0]?.body ?? "", /secondary|login|session|portal room/);
  assert.match(messenger.notices[1]?.body ?? "", /^Threema: Connected\.$/m);
  assert.match(messenger.notices[1]?.body ?? "", /Double puppeting: enabled/);
  assert.equal(messenger.notices[2]?.body, "Threema pairing was stopped.");
  assert.equal(stopPairingCalled, true);
});

for (const [doublePuppet, line] of [
  ["enabled", "Double puppeting: enabled"],
  ["failed", "Double puppeting: enabled, but the homeserver does not let the bridge act as you (see the bridge log)"],
  [
    "disabled",
    "Double puppeting: disabled (messages, reactions and read receipts from your own phone do not appear in Matrix)"
  ],
  [undefined, undefined]
] as const) {
  void test(`status shows the state of double puppeting (${doublePuppet})`, async () => {
    const messenger = new RecordingMessenger();
    const handler = new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
      commandPrefix: "!threema",
      messenger,
      statusForUser: () => Promise.resolve({ loginStatus: "paired", sessionStatus: "running", doublePuppet })
    });
    await handler.handle({ body: "!threema status", roomId: "!admin:localhost", sender: "@bob:localhost" });
    const lines = (messenger.notices[0]?.body ?? "").split("\n");
    assert.equal(
      lines.find((l) => l.startsWith("Double puppeting")),
      line
    );
  });
}

for (const [state, line] of [
  [{ loginStatus: "paired", sessionStatus: "running", connection: "connected" }, "Connected."],
  [
    { loginStatus: "paired", sessionStatus: "running", connection: "interrupted" },
    "Interrupted, the bridge is reconnecting. You do not have to do anything."
  ],
  [
    { loginStatus: "paired", sessionStatus: "running", connection: "failing" },
    "The connection keeps failing, so messages can be missing in both directions. If this does not end within a few " +
      "minutes, ask your bridge administrator to restart the bridge. After that, a notice in the chat names the " +
      "messages from Matrix that Threema never confirmed."
  ],
  [
    { loginStatus: "paired", sessionStatus: "running" },
    "The session is running, but the bridge does not know the state of the connection. Try again in a moment."
  ],
  [{ loginStatus: "paired", sessionStatus: "starting" }, "Still starting, please wait a moment."],
  [
    { loginStatus: "paired", sessionStatus: "error", reconnecting: true },
    "Interrupted, the bridge is reconnecting. You do not have to do anything."
  ],
  [
    { loginStatus: "paired", sessionStatus: "error", reconnecting: false },
    "Stopped. Ask your bridge administrator: the bridge log has the reason."
  ],
  [
    { loginStatus: "error", sessionStatus: "error", endReason: "The device was removed. Send `!bridge pair`." },
    "Stopped. The device was removed. Send `!bridge pair`."
  ],
  [
    { loginStatus: "error", sessionStatus: "stopped" },
    "Stopped. Threema ended this session. Send `!bridge pair` to link it again."
  ],
  [
    { loginStatus: "created", sessionStatus: "stopped" },
    "Not linked yet. Send `!bridge pair` to link your Threema account."
  ]
] as const) {
  void test(`status says in one sentence: ${line}`, async () => {
    const messenger = new RecordingMessenger();
    const handler = new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
      commandPrefix: "!bridge",
      messenger,
      statusForUser: () => Promise.resolve(state)
    });
    await handler.handle({ body: "!bridge status", roomId: "!admin:localhost", sender: "@bob:localhost" });
    assert.deepEqual(
      messenger.notices.map(({ body }) => body),
      [`Bridge version: dev\nThreema: ${line}`]
    );
  });
}

void test("a pairing reports the transfer once, and no internal states", async () => {
  const messenger = new RecordingMessenger();
  const client = new FakeThreemaBridgeClient();
  client.startPairing = async ({ onPairingState }) => {
    for (const phase of ["receiving", "loading", "encrypting"] as const) {
      await onPairingState?.({ state: "syncing", phase });
    }
    await onPairingState?.({ state: "registered" });
    return { profileDir: "", states: [] };
  };
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(client),
    commandPrefix: "!threema",
    messenger
  });
  await handler.handle({ body: "!threema pair", roomId: "!admin:localhost", sender: "@bob:localhost" });
  assert.deepEqual(
    messenger.notices.slice(1).map(({ body }) => body),
    ["Phone connected, transferring data…", "✅ Threema pairing successful! Session is now active."]
  );
});

void test("reports missing status and that no pairing is running", async () => {
  const messenger = new RecordingMessenger();
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger
  });

  await handler.handle({
    body: "!threema status",
    roomId: "!admin:localhost",
    sender: "@alice:localhost"
  });
  await handler.handle({
    body: "!threema stop-pairing",
    roomId: "!admin:localhost",
    sender: "@alice:localhost"
  });

  assert.equal(
    messenger.notices[0]?.body,
    "Bridge version: dev\nThreema: Not linked yet. Send `!threema pair` to link your Threema account."
  );
  assert.equal(messenger.notices[1]?.body, "No Threema pairing is running, or it is already being completed.");
});

void test("repairs portal rooms and reports the repaired count", async () => {
  const messenger = new RecordingMessenger();
  let repairedForUser: string | undefined;
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger,
    repairRoomsForUser: (matrixUserId) => {
      repairedForUser = matrixUserId;
      return Promise.resolve({ repairedCount: 2 });
    }
  });

  assert.equal(
    await handler.handle({
      body: "!threema repair-rooms",
      roomId: "!portal:localhost",
      sender: "@alice:localhost"
    }),
    true
  );

  assert.equal(repairedForUser, "@alice:localhost");
  assert.equal(messenger.notices[0]?.body, "✅ Repaired 2 portal room(s) and ensured the bridge bot is present.");
});

void test("reset-portal in an owned portal room drops the mapping and confirms", async () => {
  const messenger = new RecordingMessenger();
  const calls: { matrixUserId: string; roomId: string }[] = [];
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger,
    resetPortalForRoom: (matrixUserId, roomId) => {
      calls.push({ matrixUserId, roomId });
      return Promise.resolve(true);
    }
  });

  assert.equal(
    await handler.handle({ body: "reset-portal", roomId: "!portal:localhost", sender: "@alice:localhost" }),
    true
  );

  assert.deepEqual(calls, [{ matrixUserId: "@alice:localhost", roomId: "!portal:localhost" }]);
  assert.match(messenger.notices[0]?.body ?? "", /Portal reset/);
});

void test("reset-portal outside an owned portal room reports usage", async () => {
  const messenger = new RecordingMessenger();
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger,
    resetPortalForRoom: () => Promise.resolve(false)
  });

  await handler.handle({ body: "reset-portal", roomId: "!mgmt:localhost", sender: "@alice:localhost" });

  assert.match(messenger.notices[0]?.body ?? "", /^Run `!threema reset-portal` inside one of your own portal rooms/);
});

const UPSTREAM_STACK = "Error: WebSocket error event fired\n    at WebSocket.onerror (/app/runtime/backend.mjs:1:2)";
const QR_CODE_STATE: PairingState = {
  state: "waiting-for-handshake",
  joinUri: "threema://secret-join-uri",
  qrCode: { payload: "threema://secret-join-uri", svg: "<svg>qr</svg>", terminal: "terminal qr" }
};

/** What the user and the log get if the pairing reports these states and then fails. */
async function failPairing(states: readonly PairingState[], error: Error) {
  const messenger = new RecordingMessenger();
  const logged: unknown[] = [];
  const client = new FakeThreemaBridgeClient();
  let attempts = 0;
  client.startPairing = async (options) => {
    attempts++;
    for (const state of states) await options.onPairingState?.(state);
    throw error;
  };
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(client),
    commandPrefix: "!bridge",
    messenger,
    logger: { error: (fields: { readonly err: unknown }) => void logged.push(fields.err) }
  });
  const pair = () => handler.handle({ body: "!bridge pair", roomId: "!admin:localhost", sender: "@alice:localhost" });
  await pair();
  const [, ...reports] = messenger.notices.map(({ body }) => body); // the first one is the start text
  return { reports, logged, pair, attempts: () => attempts };
}

function pairingError(kind: string): PairingState {
  return { state: "error", type: { kind, cause: "unknown" }, message: `Upstream text: ${UPSTREAM_STACK}` };
}

void test("a pairing that cannot reach the Threema server is reported once, and can be tried again", async () => {
  const error = new Error(`Could not instantiate RendezvousConnection: ${UPSTREAM_STACK}`);
  const { reports, logged, pair, attempts } = await failPairing([pairingError("connection-error")], error);
  assert.deepEqual(reports, [
    "❌ Could not reach the Threema server for pairing. Please try `!bridge pair` again in a moment. " +
      "If it keeps failing, check the bridge's outbound HTTPS/WebSocket connection."
  ]);
  assert.deepEqual(logged, [error]);
  await pair();
  assert.equal(attempts(), 2);
});

for (const [kind, text] of [
  ["connection-error", /connection to the Threema server was lost during the pairing\. Send `!bridge pair`/],
  ["rendezvous-error", /could not connect to your phone\. Send `!bridge pair` and scan the new QR code/],
  ["identity-transfer-prohibited", /not with Threema Work/],
  ["invalid-identity", /does not know your Threema ID, or it was revoked/],
  ["join-error", /The Threema pairing failed\. Send `!bridge pair` to try again.*administrator/],
  ["toString", /The Threema pairing failed\./]
] as const) {
  void test(`after the QR code, the pairing error ${kind} is reported once, without a stack`, async () => {
    const error = new Error(`Upstream text: ${UPSTREAM_STACK}`);
    const { reports, logged } = await failPairing([QR_CODE_STATE, pairingError(kind)], error);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, text);
    assert.doesNotMatch(reports[0]!, /Upstream|Error:|\n|backend\.mjs/);
    assert.deepEqual(logged, [error]);
  });
}

void test("pairing failures without a state of the pairing", async () => {
  const text = async (error: Error) => (await failPairing([], error)).reports;
  assert.deepEqual(await text(new PairingTimeoutError()), [
    "❌ The Threema pairing was not completed in time. Send `!bridge pair` to start a new one."
  ]);
  assert.deepEqual(await text(new PairingStoppedError()), []);
  assert.deepEqual(await text(new UserFacingError("Written for the user.")), ["❌ Written for the user."]);
  // This is how an error of the worker arrives.
  const fromWorker = Object.assign(new Error("No access to the Threema profile /data/x"), {
    name: "ProfileAccessError"
  });
  assert.match((await text(fromWorker))[0]!, /cannot access your Threema data.*administrator/);
  assert.match((await text(new Error("Pairing worker fatal error: /app/x")))[0]!, /^❌ The Threema pairing failed\./);
});

void test("a session that does not start after the pairing is not reported as a failed pairing", async () => {
  const noticesAfterPairing = async (statusForUser: () => Promise<ManagementUserStatus | undefined>) => {
    const messenger = new RecordingMessenger();
    const handler = new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
      commandPrefix: "!bridge",
      messenger,
      statusForUser,
      onPairingComplete: () => Promise.reject(new Error("ChildWorkerClient: worker for loginId=1 exited"))
    });
    await handler.handle({ body: "!bridge pair", roomId: "!admin:localhost", sender: "@alice:localhost" });
    const bodies = messenger.notices.map(({ body }) => body);
    assert.doesNotMatch(bodies.join(), /pairing failed|successful|loginId/i);
    return bodies.filter((body) => body.includes("linked"));
  };
  const stopped = { loginStatus: "paired", sessionStatus: "error" } as const;

  assert.deepEqual(await noticesAfterPairing(() => Promise.resolve({ ...stopped, reconnecting: true })), [
    "✅ Your Threema account is linked. The session did not start at the first attempt, and the bridge tries it again " +
      "on its own. You do not have to pair again. Send `!bridge status` to see when it is connected."
  ]);
  const notStarted = [
    "❌ Your Threema account is linked, but the session did not start. Send `!bridge status` to see why."
  ];
  assert.deepEqual(await noticesAfterPairing(() => Promise.resolve(stopped)), notStarted);
  assert.deepEqual(await noticesAfterPairing(() => Promise.reject(new Error("database gone"))), notStarted);
  assert.deepEqual(await noticesAfterPairing(() => Promise.resolve(undefined)), [], "unpaired during the start");
});
