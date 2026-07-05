import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ManagementCommandHandler,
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
        textFallback: "Scan this QR code with: ⋮ → Threema 2.0 für Desktop (Beta) → Gerät hinzufügen"
      }
    }
  ]);
  assert.match(messenger.notices[0]?.body ?? "", /Scan the QR code with/);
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
        loginId: "alice-login",
        loginStatus: "paired",
        sessionStatus: "running",
        doublePuppetEnabled: true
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
  assert.match(messenger.notices[1]?.body ?? "", /Session status: running/);
  assert.match(messenger.notices[1]?.body ?? "", /Double puppeting: enabled/);
  assert.equal(messenger.notices[2]?.body, "Threema pairing was stopped.");
  assert.equal(stopPairingCalled, true);
});

void test("status shows double puppeting disabled and omits the line when unset", async () => {
  const messenger = new RecordingMessenger();
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger,
    statusForUser: () =>
      Promise.resolve({
        loginId: "bob-login",
        loginStatus: "paired",
        sessionStatus: "running",
        doublePuppetEnabled: false
      })
  });

  await handler.handle({ body: "!threema status", roomId: "!admin:localhost", sender: "@bob:localhost" });
  assert.match(messenger.notices[0]?.body ?? "", /Double puppeting: disabled/);

  // A caller that omits doublePuppetEnabled must not render the line at all (backward compatible).
  const messenger2 = new RecordingMessenger();
  const legacyHandler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(new FakeThreemaBridgeClient()),
    commandPrefix: "!threema",
    messenger: messenger2,
    statusForUser: () => Promise.resolve({ loginId: "carol-login", loginStatus: "paired", sessionStatus: "running" })
  });
  await legacyHandler.handle({ body: "!threema status", roomId: "!admin:localhost", sender: "@carol:localhost" });
  assert.doesNotMatch(messenger2.notices[0]?.body ?? "", /Double puppeting/);
});

void test("reports missing status and absent cancellable pairing attempts", async () => {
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

  assert.equal(messenger.notices[0]?.body, "No Threema login exists for your Matrix user yet.");
  assert.equal(messenger.notices[1]?.body, "No active cancellable Threema pairing attempt is running.");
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

  assert.match(messenger.notices[0]?.body ?? "", /inside one of your own portal rooms/);
});

void test("reports pairing errors to the management room", async () => {
  const messenger = new RecordingMessenger();
  const errorState: PairingState = {
    state: "error",
    type: { kind: "rendezvous-error" },
    message: "Rendezvous failed"
  };
  const client: ThreemaBridgeClient = {
    hasIdentity() {
      return Promise.resolve(false);
    },
    loadExistingIdentity() {
      return Promise.reject(new Error("not used"));
    },
    async startPairing(options) {
      await options.onPairingState?.(errorState);
      throw new Error("Rendezvous failed");
    },
    sendTextMessage() {
      return Promise.reject(new Error("not used"));
    },
    sendMediaMessage() {
      return Promise.reject(new Error("not used"));
    }
  };
  const handler = new ManagementCommandHandler({
    clientForUser: () => Promise.resolve(client),
    commandPrefix: "!threema",
    messenger
  });

  await handler.handle({
    body: "!threema pair",
    roomId: "!admin:localhost",
    sender: "@alice:localhost"
  });

  assert.match(messenger.notices.at(-1)?.body ?? "", /Rendezvous failed/);
});
