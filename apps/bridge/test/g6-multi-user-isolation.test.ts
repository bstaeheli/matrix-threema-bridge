import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter, MatrixEventOwnershipError } from "../src/matrix/AppServiceTextMessageRouter.js";
import {
  MatrixAppServiceMessenger,
  MatrixAppServiceRoomService,
  MatrixAppServiceRuntime,
  MatrixBridgeApplication,
  isBridgeGhostUser,
  type MatrixAppServiceIntent,
  type MatrixAppServiceIntentProvider,
  type MatrixCreateRoomOptions,
  type MatrixEventContent,
  type MatrixUploadContentOptions
} from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { BridgeSessionManager, BridgeSessionOwnershipError } from "../src/session/BridgeSessionManager.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type {
  LoadedThreemaIdentity,
  LoadExistingIdentityOptions,
  SendMediaMessageOptions,
  SendTextMessageOptions,
  StartPairingOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";

class RecordingIntent implements MatrixAppServiceIntent {
  public readonly sentEvents: Array<{
    readonly roomId: string;
    readonly eventType: string;
    readonly content: MatrixEventContent;
  }> = [];
  public readonly createdRooms: MatrixCreateRoomOptions[] = [];
  public readonly uploads: Array<{ readonly data: string; readonly options: MatrixUploadContentOptions }> = [];

  public constructor(private readonly counters: { eventId: number; roomId: number; uploadId: number }) {}

  public sendEvent(
    roomId: string,
    eventType: string,
    content: MatrixEventContent
  ): Promise<{ readonly event_id: string }> {
    this.sentEvents.push({ roomId, eventType, content });
    return Promise.resolve({ event_id: `$${this.counters.eventId++}:${roomId}` });
  }

  public createRoom(options: MatrixCreateRoomOptions): Promise<{ readonly room_id: string }> {
    this.createdRooms.push(options);
    return Promise.resolve({ room_id: `!room-${this.counters.roomId++}:localhost` });
  }

  public uploadContent(data: string, options: MatrixUploadContentOptions): Promise<{ readonly content_uri: string }> {
    this.uploads.push({ data, options });
    return Promise.resolve({ content_uri: `mxc://localhost/upload-${this.counters.uploadId++}` });
  }
}

class RecordingIntentProvider implements MatrixAppServiceIntentProvider {
  #counters = { eventId: 1, roomId: 1, uploadId: 1 };
  #intents = new Map<string, RecordingIntent>();

  public getIntent(matrixUserId = "@bridgebot:localhost"): RecordingIntent {
    const existing = this.#intents.get(matrixUserId);
    if (existing !== undefined) {
      return existing;
    }

    const intent = new RecordingIntent(this.#counters);
    this.#intents.set(matrixUserId, intent);
    return intent;
  }
}

class FakeSessionClient implements ThreemaBridgeClient {
  public readonly loadCalls: LoadExistingIdentityOptions[] = [];
  public readonly sentTexts: SendTextMessageOptions[] = [];
  public readonly sentMedia: SendMediaMessageOptions[] = [];

  public constructor(
    private readonly profileDir: string,
    private readonly messagePrefix: string
  ) {}

  public hasIdentity(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity> {
    this.loadCalls.push(options);
    return Promise.resolve({ profileDir: this.profileDir });
  }

  public startPairing(_options: StartPairingOptions) {
    return Promise.resolve({ profileDir: this.profileDir, states: [] });
  }

  public sendTextMessage(options: SendTextMessageOptions) {
    this.sentTexts.push(options);
    return Promise.resolve({ threemaMessageId: `${this.messagePrefix}-${this.sentTexts.length}` });
  }

  public sendMediaMessage(options: SendMediaMessageOptions) {
    this.sentMedia.push(options);
    return Promise.resolve({ threemaMessageId: `${this.messagePrefix}-media-${this.sentMedia.length}` });
  }
}

void test("proves G6 multi-user isolation across session ownership, portal routing, incoming ghosts, and event recording", async () => {
  const logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  const aliceLogin = await logins.createUserLogin({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login"
  });
  const bobLogin = await logins.createUserLogin({
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login"
  });
  await logins.updateUserLoginStatus(aliceLogin.loginId, "paired");
  await logins.updateUserLoginStatus(bobLogin.loginId, "paired");

  const sessionClients = new Map<string, FakeSessionClient>();
  const sessions = new BridgeSessionManager({
    logins,
    clientFactory: (login) => {
      const client = new FakeSessionClient(login.profileDir, login.loginId);
      sessionClients.set(login.loginId, client);
      return client;
    },
    keyStoragePasswordForLogin: (login) => Promise.resolve(`password:${login.loginId}`)
  });

  const startedSessions = await sessions.startStoredSessions();
  assert.deepEqual(
    startedSessions.map((status) => ({
      ownerMatrixUserId: status.ownerMatrixUserId,
      loginId: status.loginId,
      profileDir: status.profileDir,
      loginStatus: status.loginStatus,
      sessionStatus: status.sessionStatus
    })),
    [
      {
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        profileDir: aliceLogin.profileDir,
        loginStatus: "paired",
        sessionStatus: "running"
      },
      {
        ownerMatrixUserId: "@bob:localhost",
        loginId: "bob-login",
        profileDir: bobLogin.profileDir,
        loginStatus: "paired",
        sessionStatus: "running"
      }
    ]
  );

  const aliceClient = sessionClients.get("alice-login");
  const bobClient = sessionClients.get("bob-login");
  assert.ok(aliceClient);
  assert.ok(bobClient);
  assert.deepEqual(aliceClient.loadCalls, [{ keyStoragePassword: "password:alice-login" }]);
  assert.deepEqual(bobClient.loadCalls, [{ keyStoragePassword: "password:bob-login" }]);
  await assert.rejects(sessions.getClient("@bob:localhost", "alice-login"), BridgeSessionOwnershipError);

  const portals = new InMemoryPortalStore();
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-portal:localhost",
    threemaConversationId: "contact:ALICE-OUTGOING",
    conversationType: "direct"
  });
  await portals.createPortal({
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login",
    matrixRoomId: "!bob-portal:localhost",
    threemaConversationId: "contact:BOB-OUTGOING",
    conversationType: "direct"
  });

  const events = new InMemoryBridgeEventStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const intents = new RecordingIntentProvider();
  const messenger = new MatrixAppServiceMessenger({
    botUserId: "@bridgebot:localhost",
    intents
  });
  const clientForUser = async (matrixUserId: string) => {
    if (matrixUserId === "@alice:localhost") {
      return await sessions.getClient(matrixUserId, "alice-login");
    }
    if (matrixUserId === "@bob:localhost") {
      return await sessions.getClient(matrixUserId, "bob-login");
    }
    throw new Error(`Unexpected Matrix user: ${matrixUserId}`);
  };

  const application = new MatrixBridgeApplication({
    runtime: new MatrixAppServiceRuntime({
      botUserId: "@bridgebot:localhost",
      isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
      managementCommands: new ManagementCommandHandler({
        clientForUser,
        commandPrefix: "!threema",
        messenger
      }),
      outgoingText: new AppServiceTextMessageRouter({ clients: sessions, events, portals })
    }),
    incomingText: new ThreemaIncomingTextRouter({
      events,
      matrixRooms: new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" }),
      portals,
      remoteUsers
    })
  });

  assert.deepEqual(
    await application.handleMatrixEvent({
      eventId: "$alice-outgoing",
      roomId: "!alice-portal:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello from alice" }
    }),
    { kind: "matrix-to-threema" }
  );
  assert.deepEqual(
    await application.handleMatrixEvent({
      eventId: "$bob-outgoing",
      roomId: "!bob-portal:localhost",
      sender: "@bob:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello from bob" }
    }),
    { kind: "matrix-to-threema" }
  );
  assert.deepEqual(aliceClient.sentTexts, [{ conversationId: "contact:ALICE-OUTGOING", text: "hello from alice" }]);
  assert.deepEqual(bobClient.sentTexts, [{ conversationId: "contact:BOB-OUTGOING", text: "hello from bob" }]);

  await assert.rejects(
    application.handleMatrixEvent({
      eventId: "$cross-route",
      roomId: "!alice-portal:localhost",
      sender: "@bob:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "should fail" }
    }),
    MatrixEventOwnershipError
  );
  assert.deepEqual(aliceClient.sentTexts, [{ conversationId: "contact:ALICE-OUTGOING", text: "hello from alice" }]);
  assert.deepEqual(bobClient.sentTexts, [{ conversationId: "contact:BOB-OUTGOING", text: "hello from bob" }]);
  assert.equal((await events.listEvents()).length, 2);

  await application.handleIncomingThreemaText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "alice-incoming-1",
    threemaConversationId: "contact:ALICE-INCOMING",
    senderThreemaIdentity: "ALICEIN",
    text: "alice says hi"
  });
  await application.handleIncomingThreemaText({
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login",
    threemaMessageId: "bob-incoming-1",
    threemaConversationId: "contact:BOB-INCOMING",
    senderThreemaIdentity: "BOBIN",
    text: "bob says hi"
  });

  const aliceOutgoingPortal = await portals.getPortalByMatrixRoomId("!alice-portal:localhost");
  const bobOutgoingPortal = await portals.getPortalByMatrixRoomId("!bob-portal:localhost");
  assert.ok(aliceOutgoingPortal);
  assert.ok(bobOutgoingPortal);
  assert.deepEqual(
    {
      ownerMatrixUserId: aliceOutgoingPortal.ownerMatrixUserId,
      loginId: aliceOutgoingPortal.loginId,
      matrixRoomId: aliceOutgoingPortal.matrixRoomId,
      threemaConversationId: aliceOutgoingPortal.threemaConversationId,
      conversationType: aliceOutgoingPortal.conversationType
    },
    {
      ownerMatrixUserId: "@alice:localhost",
      loginId: "alice-login",
      matrixRoomId: "!alice-portal:localhost",
      threemaConversationId: "contact:ALICE-OUTGOING",
      conversationType: "direct"
    }
  );
  assert.deepEqual(
    {
      ownerMatrixUserId: bobOutgoingPortal.ownerMatrixUserId,
      loginId: bobOutgoingPortal.loginId,
      matrixRoomId: bobOutgoingPortal.matrixRoomId,
      threemaConversationId: bobOutgoingPortal.threemaConversationId,
      conversationType: bobOutgoingPortal.conversationType
    },
    {
      ownerMatrixUserId: "@bob:localhost",
      loginId: "bob-login",
      matrixRoomId: "!bob-portal:localhost",
      threemaConversationId: "contact:BOB-OUTGOING",
      conversationType: "direct"
    }
  );
  assert.equal(
    (await portals.getPortalByConversation("@alice:localhost", "alice-login", "contact:ALICE-INCOMING"))?.matrixRoomId,
    "!room-1:localhost"
  );
  assert.equal(
    (await portals.getPortalByConversation("@bob:localhost", "bob-login", "contact:BOB-INCOMING"))?.matrixRoomId,
    "!room-2:localhost"
  );

  assert.equal(
    (await remoteUsers.getRemoteUser("@alice:localhost", "alice-login", "ALICEIN"))?.matrixUserId,
    "@threema_alicein:localhost"
  );
  assert.equal(
    (await remoteUsers.getRemoteUser("@bob:localhost", "bob-login", "BOBIN"))?.matrixUserId,
    "@threema_bobin:localhost"
  );

  const aliceGhostIntent = intents.getIntent("@threema_alicein:localhost");
  const bobGhostIntent = intents.getIntent("@threema_bobin:localhost");
  assert.deepEqual(aliceGhostIntent.createdRooms, [
    {
      invite: ["@alice:localhost", "@bridgebot:localhost"],
      is_direct: true,
      preset: "trusted_private_chat",
      name: "ALICEIN",
      power_level_content_override: {
        users: {
          "@threema_alicein:localhost": 100,
          "@alice:localhost": 100,
          "@bridgebot:localhost": 100
        }
      }
    }
  ]);
  assert.deepEqual(bobGhostIntent.createdRooms, [
    {
      invite: ["@bob:localhost", "@bridgebot:localhost"],
      is_direct: true,
      preset: "trusted_private_chat",
      name: "BOBIN",
      power_level_content_override: {
        users: {
          "@threema_bobin:localhost": 100,
          "@bob:localhost": 100,
          "@bridgebot:localhost": 100
        }
      }
    }
  ]);
  assert.deepEqual(aliceGhostIntent.sentEvents, [
    {
      roomId: "!room-1:localhost",
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "alice says hi" }
    }
  ]);
  assert.deepEqual(bobGhostIntent.sentEvents, [
    {
      roomId: "!room-2:localhost",
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "bob says hi" }
    }
  ]);

  assert.deepEqual(
    (await events.listEvents()).map((event) => ({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: event.direction,
      matrixEventId: event.matrixEventId,
      threemaMessageId: event.threemaMessageId
    })),
    [
      {
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "matrix-to-threema",
        matrixEventId: "$alice-outgoing",
        threemaMessageId: "alice-login-1"
      },
      {
        ownerMatrixUserId: "@bob:localhost",
        loginId: "bob-login",
        direction: "matrix-to-threema",
        matrixEventId: "$bob-outgoing",
        threemaMessageId: "bob-login-1"
      },
      {
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice-login",
        direction: "threema-to-matrix",
        matrixEventId: "$1:!room-1:localhost",
        threemaMessageId: "alice-incoming-1"
      },
      {
        ownerMatrixUserId: "@bob:localhost",
        loginId: "bob-login",
        direction: "threema-to-matrix",
        matrixEventId: "$2:!room-2:localhost",
        threemaMessageId: "bob-incoming-1"
      }
    ]
  );

  assert.equal((await sessions.listStatuses("@alice:localhost")).length, 1);
  assert.equal((await sessions.listStatuses("@bob:localhost")).length, 1);
});
