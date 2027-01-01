import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementCommandHandler } from "../src/management/ManagementCommandHandler.js";
import { AppServiceTextMessageRouter, type ThreemaClientRegistry } from "../src/matrix/AppServiceTextMessageRouter.js";
import { createMatrixAppServiceBridgeOptions, toReadReceipts } from "../src/matrix/MatrixAppServiceBridgeServer.js";
import {
  createMatrixAppServiceRegistration,
  createMatrixAppServiceRegistrationYaml
} from "../src/matrix/MatrixAppServiceRegistration.js";
import {
  MatrixBridgeApplication,
  MatrixAppServiceMessenger,
  MatrixAppServiceRoomService,
  MatrixAppServiceRuntime,
  isBridgeGhostUser,
  type MatrixAppServiceRuntimeOptions,
  type MatrixAppServiceIntent,
  type MatrixAppServiceIntentProvider,
  type MatrixCreateRoomOptions,
  type MatrixEventContent,
  type MatrixUploadContentOptions,
  type RoomJoinPuppetService
} from "../src/matrix/MatrixAppServiceRuntime.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type {
  DeleteMessageOptions,
  EditMessageOptions,
  LoadedThreemaIdentity,
  MarkReadOptions,
  SendMediaMessageOptions,
  SendReactionOptions,
  SendTextMessageOptions,
  StartPairingOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";
import { jpegBytes } from "./_image-fixtures.js";
import { Request, type WeakEvent } from "matrix-appservice-bridge";

class RecordingIntent implements MatrixAppServiceIntent {
  public readonly sentEvents: Array<{
    readonly roomId: string;
    readonly eventType: string;
    readonly content: MatrixEventContent;
  }> = [];
  public readonly createdRooms: MatrixCreateRoomOptions[] = [];
  public readonly uploads: Array<{ readonly data: string; readonly options: MatrixUploadContentOptions }> = [];
  public readonly invites: Array<{ readonly roomId: string; readonly target: string }> = [];
  public readonly joins: string[] = [];
  /** Test-settable membership per `${roomId}\0${userId}`, read by getRoomMembership. */
  public readonly membership = new Map<string, string>();

  public sendEvent(
    roomId: string,
    eventType: string,
    content: MatrixEventContent
  ): Promise<{ readonly event_id: string }> {
    this.sentEvents.push({ roomId, eventType, content });
    return Promise.resolve({ event_id: `$${this.sentEvents.length}:${roomId}` });
  }

  public createRoom(options: MatrixCreateRoomOptions): Promise<{ readonly room_id: string }> {
    this.createdRooms.push(options);
    return Promise.resolve({ room_id: `!room-${this.createdRooms.length}:localhost` });
  }

  public uploadContent(data: string, options: MatrixUploadContentOptions): Promise<{ readonly content_uri: string }> {
    this.uploads.push({ data, options });
    return Promise.resolve({ content_uri: `mxc://localhost/upload-${this.uploads.length}` });
  }

  public invite(roomId: string, target: string): Promise<void> {
    this.invites.push({ roomId, target });
    return Promise.resolve();
  }

  public join(roomIdOrAlias: string): Promise<void> {
    this.joins.push(roomIdOrAlias);
    return Promise.resolve();
  }

  public getRoomMembership(roomId: string, userId: string): Promise<string | undefined> {
    return Promise.resolve(this.membership.get(`${roomId}\0${userId}`));
  }
}

/** Records owner-join calls; joinResult controls success/failure per test (#26). */
class RecordingDoublePuppet implements RoomJoinPuppetService {
  public enabled = true;
  public joinResult: boolean | Error = true;
  public readonly joinCalls: Array<{ readonly ownerMatrixUserId: string; readonly roomId: string }> = [];

  public isEnabled(): boolean {
    return this.enabled;
  }

  public async joinRoomAsOwner(ownerMatrixUserId: string, roomId: string): Promise<boolean> {
    this.joinCalls.push({ ownerMatrixUserId, roomId });
    if (this.joinResult instanceof Error) throw this.joinResult;
    return this.joinResult;
  }
}

class RecordingIntentProvider implements MatrixAppServiceIntentProvider {
  readonly #intents = new Map<string, RecordingIntent>();

  public getIntent(matrixUserId = "@bridgebot:localhost"): RecordingIntent {
    const existing = this.#intents.get(matrixUserId);
    if (existing !== undefined) {
      return existing;
    }

    const intent = new RecordingIntent();
    this.#intents.set(matrixUserId, intent);
    return intent;
  }
}

class FakeTextClient implements ThreemaBridgeClient {
  public readonly pairingCalls: StartPairingOptions[] = [];
  public readonly sentTexts: SendTextMessageOptions[] = [];
  public readonly sentMedia: SendMediaMessageOptions[] = [];

  public hasIdentity(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public loadExistingIdentity(): Promise<LoadedThreemaIdentity> {
    return Promise.resolve({ profileDir: "profiles/fake" });
  }

  public async startPairing(options: StartPairingOptions) {
    this.pairingCalls.push(options);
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
    return { profileDir: "profiles/fake", states: [] };
  }

  public sendTextMessage(options: SendTextMessageOptions) {
    this.sentTexts.push(options);
    return Promise.resolve({ threemaMessageId: `threema-${this.sentTexts.length}` });
  }

  public sendMediaMessage(options: SendMediaMessageOptions) {
    this.sentMedia.push(options);
    return Promise.resolve({ threemaMessageId: `threema-media-${this.sentMedia.length}` });
  }

  public readonly sentReactions: SendReactionOptions[] = [];
  public readonly markedRead: MarkReadOptions[] = [];
  public readonly edits: EditMessageOptions[] = [];
  public readonly deletes: DeleteMessageOptions[] = [];

  public sendReaction(options: SendReactionOptions) {
    this.sentReactions.push(options);
    return Promise.resolve();
  }

  public markRead(options: MarkReadOptions) {
    this.markedRead.push(options);
    return Promise.resolve();
  }

  public editMessage(options: EditMessageOptions) {
    this.edits.push(options);
    return Promise.resolve();
  }

  public deleteMessage(options: DeleteMessageOptions) {
    this.deletes.push(options);
    return Promise.resolve();
  }
}

class FakeClientRegistry implements ThreemaClientRegistry {
  readonly #clients = new Map<string, ThreemaBridgeClient>();

  public setClient(ownerMatrixUserId: string, loginId: string, client: ThreemaBridgeClient): void {
    this.#clients.set(`${ownerMatrixUserId}\0${loginId}`, client);
  }

  public getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient> {
    const client = this.#clients.get(`${ownerMatrixUserId}\0${loginId}`);
    if (client === undefined) {
      return Promise.reject(new Error(`Missing client for ${ownerMatrixUserId}/${loginId}`));
    }
    return Promise.resolve(client);
  }
}

void test("dispatches management commands, Matrix text, and incoming Threema text through AppService adapters", async () => {
  const intents = new RecordingIntentProvider();
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "contact:ECHOECHO",
    conversationType: "direct"
  });
  const messenger = new MatrixAppServiceMessenger({ botUserId: "@bridgebot:localhost", intents });
  const managementCommands = new ManagementCommandHandler({
    clientForUser: (matrixUserId) => {
      assert.equal(matrixUserId, "@alice:localhost");
      return Promise.resolve(client);
    },
    commandPrefix: "!threema",
    messenger
  });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands,
    outgoingText: new AppServiceTextMessageRouter({
      clients,
      events,
      portals,
      downloadMatrixContent: () => Promise.resolve({ data: Buffer.from("img"), contentType: "image/jpeg" })
    })
  });
  const incoming = new ThreemaIncomingTextRouter({
    events,
    matrixRooms: new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" }),
    portals,
    remoteUsers
  });

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$pair",
      roomId: "!admin:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "!threema pair" }
    }),
    { kind: "management-command" }
  );

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$outgoing",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello threema" }
    }),
    { kind: "matrix-to-threema" }
  );

  await incoming.routeIncomingText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-incoming",
    threemaConversationId: "contact:NEWSENDER",
    senderThreemaIdentity: "NEWSENDER",
    text: "hello matrix"
  });

  assert.deepEqual(client.sentTexts, [{ conversationId: "contact:ECHOECHO", text: "hello threema" }]);
  assert.deepEqual(client.sentMedia, []);

  const botIntent = intents.getIntent("@bridgebot:localhost");
  assert.deepEqual(botIntent.uploads, [
    {
      data: "<svg>qr</svg>",
      options: { name: "Threema pairing QR code.svg", type: "image/svg+xml" }
    }
  ]);
  assert.deepEqual(
    botIntent.sentEvents.map((event) => ({
      roomId: event.roomId,
      msgtype: event.content["msgtype"],
      body: event.content["body"],
      url: event.content["url"]
    })),
    [
      {
        roomId: "!admin:localhost",
        msgtype: "m.notice",
        body: "Starting Threema pairing. Scan the QR code in the Threema app on your phone: Settings → Threema 2.0 for Desktop (Beta) → Add device. On Android, open Settings from the main menu (⋮).",
        url: undefined
      },
      {
        roomId: "!admin:localhost",
        msgtype: "m.image",
        body: "Threema pairing QR code.svg",
        url: "mxc://localhost/upload-1"
      },
      {
        roomId: "!admin:localhost",
        msgtype: "m.notice",
        body: "Select the matching emoji set on the phone: 🐵 🐶 👣",
        url: undefined
      },
      {
        roomId: "!admin:localhost",
        msgtype: "m.notice",
        body: "✅ Threema pairing successful! Session is now active.",
        url: undefined
      }
    ]
  );
  assert.doesNotMatch(JSON.stringify(botIntent.sentEvents), /secret-join-uri/);

  const ghostIntent = intents.getIntent("@threema_newsender:localhost");
  assert.deepEqual(ghostIntent.createdRooms, [
    {
      invite: ["@alice:localhost", "@bridgebot:localhost"],
      is_direct: true,
      preset: "trusted_private_chat",
      name: "NEWSENDER",
      creation_content: ghostIntent.createdRooms[0]?.creation_content
    }
  ]);
  assert.deepEqual(ghostIntent.sentEvents, [
    {
      roomId: "!room-1:localhost",
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "hello matrix" }
    }
  ]);
  assert.deepEqual(
    (await events.listEvents()).map((event) => ({
      direction: event.direction,
      matrixEventId: event.matrixEventId,
      threemaMessageId: event.threemaMessageId
    })),
    [
      {
        direction: "matrix-to-threema",
        matrixEventId: "$outgoing",
        threemaMessageId: "threema-1"
      },
      {
        direction: "threema-to-matrix",
        matrixEventId: "$1:!room-1:localhost",
        threemaMessageId: "threema-incoming"
      }
    ]
  );
});

void test("G7: AppService routing dispatches Matrix text to fake ThreemaBridgeClient and routes incoming Threema to Matrix", async () => {
  const intents = new RecordingIntentProvider();
  const portals = new InMemoryPortalStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "contact:ECHOECHO",
    conversationType: "direct"
  });
  const messenger = new MatrixAppServiceMessenger({ botUserId: "@bridgebot:localhost", intents });
  const app = new MatrixBridgeApplication({
    runtime: new MatrixAppServiceRuntime({
      bridgeState: new InMemoryBridgeStateStore(),
      botUserId: "@bridgebot:localhost",
      isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
      managementCommands: new ManagementCommandHandler({
        clientForUser: (matrixUserId) => {
          assert.equal(matrixUserId, "@alice:localhost");
          return Promise.resolve(client);
        },
        commandPrefix: "!threema",
        messenger
      }),
      outgoingText: new AppServiceTextMessageRouter({ clients, events, portals })
    }),
    incomingText: new ThreemaIncomingTextRouter({
      events,
      matrixRooms: new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" }),
      portals,
      remoteUsers
    })
  });

  assert.deepEqual(
    await app.handleMatrixEvent({
      eventId: "$outgoing-g7",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello threema" }
    }),
    { kind: "matrix-to-threema" }
  );
  assert.deepEqual(client.sentTexts, [{ conversationId: "contact:ECHOECHO", text: "hello threema" }]);

  await app.handleIncomingThreemaText({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaMessageId: "threema-incoming-g7",
    threemaConversationId: "contact:NEWSENDER",
    senderThreemaIdentity: "NEWSENDER",
    text: "hello matrix"
  });

  const ghostIntent = intents.getIntent("@threema_newsender:localhost");
  assert.deepEqual(ghostIntent.createdRooms, [
    {
      invite: ["@alice:localhost", "@bridgebot:localhost"],
      is_direct: true,
      preset: "trusted_private_chat",
      name: "NEWSENDER",
      creation_content: ghostIntent.createdRooms[0]?.creation_content
    }
  ]);
  assert.deepEqual(ghostIntent.sentEvents, [
    {
      roomId: "!room-1:localhost",
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "hello matrix" }
    }
  ]);
  assert.deepEqual(
    (await events.listEvents()).map((event) => ({
      direction: event.direction,
      matrixEventId: event.matrixEventId,
      threemaMessageId: event.threemaMessageId
    })),
    [
      {
        direction: "matrix-to-threema",
        matrixEventId: "$outgoing-g7",
        threemaMessageId: "threema-1"
      },
      {
        direction: "threema-to-matrix",
        matrixEventId: "$1:!room-1:localhost",
        threemaMessageId: "threema-incoming-g7"
      }
    ]
  );
});

void test("ignores bridge bot and ghost events before outgoing routing", async () => {
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => {
        return Promise.reject(new Error("not used"));
      },
      commandPrefix: "!threema",
      messenger: new MatrixAppServiceMessenger({
        botUserId: "@bridgebot:localhost",
        intents: new RecordingIntentProvider()
      })
    }),
    outgoingText: new AppServiceTextMessageRouter({
      clients: new FakeClientRegistry(),
      events: new InMemoryBridgeEventStore(),
      portals: new InMemoryPortalStore()
    })
  });

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$bot",
      roomId: "!room:localhost",
      sender: "@bridgebot:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "ignored" }
    }),
    { kind: "ignored", reason: "bridge-sender" }
  );
  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$ghost",
      roomId: "!room:localhost",
      sender: "@threema_alice_echo:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "ignored" }
    }),
    { kind: "ignored", reason: "ghost-sender" }
  );
});

void test("rejects unauthorized users and reports outgoing delivery failures", async () => {
  const intents = new RecordingIntentProvider();
  const messenger = new MatrixAppServiceMessenger({ botUserId: "@bridgebot:localhost", intents });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    failureMessenger: messenger,
    isAllowedUser: (matrixUserId) => matrixUserId === "@alice:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(new FakeTextClient()),
      commandPrefix: "!threema",
      messenger
    }),
    outgoingText: new AppServiceTextMessageRouter({
      clients: new FakeClientRegistry(),
      events: new InMemoryBridgeEventStore(),
      portals: new InMemoryPortalStore()
    })
  });

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$mallory",
      roomId: "!room:localhost",
      sender: "@mallory:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hello" }
    }),
    { kind: "ignored", reason: "unauthorized-user" }
  );
  await runtime.handleMatrixEvent({
    eventId: "$missing-portal",
    roomId: "!missing:localhost",
    sender: "@alice:localhost",
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hello" }
  });

  const notices = intents.getIntent("@bridgebot:localhost").sentEvents.map((event) => event.content["body"]);
  assert.deepEqual(notices, [
    "You are not authorized to use this Threema bridge.",
    "This room is not linked to a Threema chat. To use a command here, send `!threema help`."
  ]);
});

void test("routes Matrix m.image events to Threema media sending", async () => {
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "contact:ECHOECHO",
    conversationType: "direct"
  });

  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(client),
      commandPrefix: "!threema",
      messenger: {
        sendNotice: () => Promise.resolve(),
        sendImage: () => Promise.resolve()
      }
    }),
    outgoingText: new AppServiceTextMessageRouter({
      clients,
      events,
      portals,
      downloadMatrixContent: () => Promise.resolve({ data: jpegBytes(4, 3), contentType: "image/jpeg" })
    })
  });

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$image",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: {
        msgtype: "m.image",
        body: "photo.jpg",
        url: "mxc://localhost/photo",
        info: { mimetype: "image/jpeg" }
      }
    }),
    { kind: "matrix-to-threema" }
  );
  assert.deepEqual(client.sentMedia, [
    {
      conversationId: "contact:ECHOECHO",
      media: {
        type: "image",
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
        bytes: jpegBytes(4, 3),
        dimensions: { width: 4, height: 3 }
      }
    }
  ]);
});

void test("consumes management command failures instead of forwarding them to Threema", async () => {
  const forbiddenMessenger = {
    sendNotice(): Promise<void> {
      return Promise.reject(
        Object.assign(new Error("You are not invited to this room."), {
          errcode: "M_FORBIDDEN",
          statusCode: 403
        })
      );
    },
    sendImage(): Promise<void> {
      return Promise.reject(new Error("not used"));
    }
  };
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!portal:localhost",
    threemaConversationId: "contact:ECHOECHO",
    conversationType: "direct"
  });

  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    failureMessenger: forbiddenMessenger,
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(client),
      commandPrefix: "!threema",
      messenger: forbiddenMessenger
    }),
    outgoingText: new AppServiceTextMessageRouter({ clients, events, portals })
  });

  assert.deepEqual(
    await runtime.handleMatrixEvent({
      eventId: "$help-in-portal",
      roomId: "!portal:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      content: { msgtype: "m.text", body: "!threema help" }
    }),
    { kind: "management-command" }
  );
  assert.deepEqual(client.sentTexts, []);
});

void test("creates a Matrix AppService registration template for bridge bot and ghost users", () => {
  const registration = createMatrixAppServiceRegistration({
    id: "matrix-threema-bridge",
    homeserverToken: "hs-secret",
    appserviceToken: "as-secret",
    senderLocalpart: "threemabridge",
    homeserverDomain: "example.org",
    url: "http://bridge:29335",
    ghostUserLocalpartPrefix: "threema_"
  });

  assert.deepEqual(registration, {
    id: "matrix-threema-bridge",
    hs_token: "hs-secret",
    as_token: "as-secret",
    url: "http://bridge:29335",
    sender_localpart: "threemabridge",
    rate_limited: false,
    receive_ephemeral: true,
    "de.sorunome.msc2409.push_ephemeral": true,
    namespaces: {
      users: [
        // Anchored to the homeserver domain and end ($) so the bridge only
        // claims MXIDs on its own homeserver, with the domain dots escaped (SEC-04).
        { regex: "@threema_.*:example\\.org$", exclusive: true },
        { regex: "@threemabridge:example\\.org$", exclusive: false }
      ],
      aliases: [],
      rooms: []
    }
  });
  assert.match(createMatrixAppServiceRegistrationYaml(registrationFromOptions()), /sender_localpart: threemabridge/);
});

void test("emits both the stable and the MSC2409 ephemeral keys, and disables both when pushEphemeral is false", () => {
  const registration = createMatrixAppServiceRegistration({ ...registrationFromOptions(), pushEphemeral: false });
  assert.equal(registration.receive_ephemeral, false);
  assert.equal(registration["de.sorunome.msc2409.push_ephemeral"], false);
  const yaml = createMatrixAppServiceRegistrationYaml(registrationFromOptions());
  assert.match(yaml, /^receive_ephemeral: true$/m);
  assert.match(yaml, /^de\.sorunome\.msc2409\.push_ephemeral: true$/m);
});

void test("anchors the AppService namespaces to the homeserver domain (SEC-04)", () => {
  const registration = createMatrixAppServiceRegistration(registrationFromOptions());
  const [ghostNamespace, botNamespace] = registration.namespaces.users;
  const ghost = new RegExp(ghostNamespace.regex);
  const bot = new RegExp(botNamespace.regex);

  // Claims ghosts/bot only on its own homeserver…
  assert.ok(ghost.test("@threema_abcd1234:example.org"));
  assert.ok(bot.test("@threemabridge:example.org"));
  // …and not the same localparts on a foreign homeserver.
  assert.ok(!ghost.test("@threema_abcd1234:evil.example"));
  assert.ok(!bot.test("@threemabridge:evil.example"));
  // The domain dot is escaped, so it is not a wildcard.
  assert.ok(!ghost.test("@threema_abcd1234:exampleXorg"));
});

void test("adapts matrix-appservice-bridge events into the runtime controller", async () => {
  const intents = new RecordingIntentProvider();
  const messenger = new MatrixAppServiceMessenger({ botUserId: "@bridgebot:localhost", intents });
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const client = new FakeTextClient();
  const clients = new FakeClientRegistry();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    threemaConversationId: "contact:ECHOECHO",
    matrixRoomId: "!room:localhost",
    conversationType: "direct"
  });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: () => false,
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(new FakeTextClient()),
      commandPrefix: "!threema",
      messenger
    }),
    outgoingText: new AppServiceTextMessageRouter({ clients, events, portals })
  });
  const options = createMatrixAppServiceBridgeOptions({
    registration: "registration.yaml",
    homeserverUrl: "http://synapse:8008",
    domain: "localhost",
    runtime
  });
  const request = new Request<WeakEvent>({
    data: {
      event_id: "$event",
      room_id: "!room:localhost",
      sender: "@alice:localhost",
      type: "m.room.message",
      origin_server_ts: Date.now(),
      content: { msgtype: "m.text", body: "hello" }
    }
  });

  options.controller.onEvent(request);
  await request.getPromise();

  assert.deepEqual(client.sentTexts, [{ conversationId: "contact:ECHOECHO", text: "hello" }]);
  assert.equal(options.disableStores, true);
  assert.deepEqual(options.queue, { type: "per_room", perRequest: true });
});

function registrationFromOptions() {
  return {
    id: "matrix-threema-bridge",
    homeserverToken: "hs-secret",
    appserviceToken: "as-secret",
    senderLocalpart: "threemabridge",
    homeserverDomain: "example.org",
    url: "http://bridge:29335"
  };
}

// --- Reaction / read-receipt routing + feature gating at the runtime level ---

async function makeReactionRuntime(
  features?: { reactions: boolean; readReceipts: boolean },
  options?: Pick<MatrixAppServiceRuntimeOptions, "logger" | "isMirroredReadReceipt">
): Promise<{
  runtime: MatrixAppServiceRuntime;
  client: FakeTextClient;
  clients: FakeClientRegistry;
  portals: InMemoryPortalStore;
}> {
  const intents = new RecordingIntentProvider();
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const reactions = new InMemoryReactionStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "contact-ECHOECHO",
    conversationType: "direct"
  });
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "matrix-to-threema",
    matrixEventId: "$orig-1",
    threemaMessageId: "tmid-1"
  });
  const messenger = new MatrixAppServiceMessenger({ botUserId: "@bridgebot:localhost", intents });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.resolve(client),
      commandPrefix: "!threema",
      messenger
    }),
    outgoingText: new AppServiceTextMessageRouter({ clients, events, portals, reactions }),
    ...(features !== undefined ? { features } : {}),
    ...options
  });
  return { runtime, client, clients, portals };
}

void test("runtime routes an m.reaction to Threema when reactions are enabled", async () => {
  const { runtime, client } = await makeReactionRuntime();

  const result = await runtime.handleMatrixEvent({
    eventId: "$reaction-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    type: "m.reaction",
    content: { relatesTo: { rel_type: "m.annotation", event_id: "$orig-1", key: "👍" } }
  });

  assert.deepEqual(result, { kind: "matrix-to-threema" });
  assert.deepEqual(client.sentReactions, [
    { conversationId: "contact-ECHOECHO", targetMessageId: "tmid-1", emoji: "👍", action: "apply" }
  ]);
});

void test("runtime ignores m.reaction when reactions are disabled", async () => {
  const { runtime, client } = await makeReactionRuntime({ reactions: false, readReceipts: true });

  const result = await runtime.handleMatrixEvent({
    eventId: "$reaction-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    type: "m.reaction",
    content: { relatesTo: { rel_type: "m.annotation", event_id: "$orig-1", key: "👍" } }
  });

  assert.deepEqual(result, { kind: "ignored", reason: "unsupported-event" });
  assert.equal(client.sentReactions.length, 0);
});

void test("runtime read receipt: owner marks read; ghost is ignored; disabled is ignored", async () => {
  const enabled = await makeReactionRuntime();
  const ownerResult = await enabled.runtime.handleReadReceipt({
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    eventIds: ["$read"]
  });
  assert.deepEqual(ownerResult, { kind: "matrix-to-threema" });
  assert.deepEqual(enabled.client.markedRead, [{ conversationId: "contact-ECHOECHO" }]);

  // A ghost's own read receipt must never bounce back to Threema.
  const ghost = await makeReactionRuntime();
  const ghostResult = await ghost.runtime.handleReadReceipt({
    roomId: "!alice-threema:localhost",
    sender: "@threema_echoecho:localhost",
    eventIds: ["$read"]
  });
  assert.deepEqual(ghostResult, { kind: "ignored", reason: "ghost-sender" });
  assert.equal(ghost.client.markedRead.length, 0);

  // Disabled feature: ignored before doing anything.
  const disabled = await makeReactionRuntime({ reactions: true, readReceipts: false });
  const disabledResult = await disabled.runtime.handleReadReceipt({
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    eventIds: ["$read"]
  });
  assert.deepEqual(disabledResult, { kind: "ignored", reason: "unsupported-event" });
  assert.equal(disabled.client.markedRead.length, 0);
});

const ALICE_RECEIPT = { roomId: "!alice-threema:localhost", sender: "@alice:localhost", eventIds: ["$read"] };
const ALICE_NEXT_RECEIPT = { ...ALICE_RECEIPT, eventIds: ["$read-next"] };

/** Lets the delayed call, which nobody awaits, run to its end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

void test("a single read receipt leads to exactly one markRead", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { runtime, client } = await makeReactionRuntime();

  await runtime.handleReadReceipt(ALICE_RECEIPT);
  assert.equal(client.markedRead.length, 1, "passed on immediately");

  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(client.markedRead.length, 1);
});

void test("read receipts within the interval lead to exactly one more markRead at its end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { runtime, client } = await makeReactionRuntime();

  await runtime.handleReadReceipt(ALICE_RECEIPT);
  t.mock.timers.tick(500);
  assert.deepEqual(await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT), { kind: "deferred" });
  t.mock.timers.tick(500);
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: ["$read-third"] });
  t.mock.timers.tick(499);
  await settle();
  assert.equal(client.markedRead.length, 1, "nothing before the end of the interval");

  t.mock.timers.tick(1);
  await settle();
  assert.equal(client.markedRead.length, 2);

  // The delayed call starts an interval of its own, so there is never more than one call per interval.
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: ["$read-fourth"] });
  assert.equal(client.markedRead.length, 2);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(client.markedRead.length, 3);

  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(client.markedRead.length, 3);
});

void test("a repeated receipt for an event that was already passed on causes no further markRead", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { runtime, client } = await makeReactionRuntime();
  const duplicate = { kind: "ignored", reason: "duplicate-event" };

  // Clients can send a threaded and an unthreaded receipt for the same event.
  await runtime.handleReadReceipt(ALICE_RECEIPT);
  assert.deepEqual(await runtime.handleReadReceipt(ALICE_RECEIPT), duplicate);

  await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(client.markedRead.length, 2);

  // Also in the interval after the delayed call, for the delayed event and for the older one.
  assert.deepEqual(await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT), duplicate);
  assert.deepEqual(await runtime.handleReadReceipt(ALICE_RECEIPT), duplicate);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(client.markedRead.length, 2);
});

void test("the echo of the bridge's own read receipts never causes a markRead", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // One markRead covers all unread messages, and each of them is mirrored with its own event ID.
  const mirrored = new Set(["$older-1", "$older-2", "$read"]);
  const { runtime, client } = await makeReactionRuntime(undefined, {
    isMirroredReadReceipt: (sender, eventId) => sender === "@alice:localhost" && mirrored.has(eventId)
  });

  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: ["$genuine"] });
  for (const eventId of mirrored) await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: [eventId] });
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(client.markedRead.length, 1);

  // Read on the phone: the echo arrives without a genuine receipt before it.
  await runtime.handleReadReceipt(ALICE_RECEIPT);
  assert.equal(client.markedRead.length, 1);

  // The homeserver can put an echo and a genuine receipt into one event.
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: ["$older-1", "$genuine-2"] });
  assert.equal(client.markedRead.length, 2);
});

void test("toReadReceipts groups the events of an m.receipt by user", () => {
  const ts = { ts: 1 };
  assert.deepEqual(
    toReadReceipts({
      type: "m.receipt",
      room_id: "!room:localhost",
      content: {
        $a: { "m.read": { "@alice:localhost": ts, "@bob:localhost": ts } },
        $b: { "m.read": { "@alice:localhost": ts }, "m.read.private": { "@bob:localhost": ts } }
      }
    } as unknown as Parameters<typeof toReadReceipts>[0]),
    [
      { roomId: "!room:localhost", sender: "@alice:localhost", eventIds: ["$a", "$b"] },
      { roomId: "!room:localhost", sender: "@bob:localhost", eventIds: ["$a"] }
    ]
  );
});

void test("read receipts of other rooms and senders are independent, also when delayed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { runtime, client: alice, clients, portals } = await makeReactionRuntime();
  const bob = new FakeTextClient();
  clients.setClient("@bob:localhost", "bob-login", bob);
  const portal = { conversationType: "direct" } as const;
  await portals.createPortal({
    ...portal,
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-second:localhost",
    threemaConversationId: "contact-SECOND01"
  });
  await portals.createPortal({
    ...portal,
    ownerMatrixUserId: "@bob:localhost",
    loginId: "bob-login",
    matrixRoomId: "!bob-threema:localhost",
    threemaConversationId: "contact-ECHOECHO"
  });

  await runtime.handleReadReceipt(ALICE_RECEIPT);
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, roomId: "!alice-second:localhost" });
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, roomId: "!bob-threema:localhost", sender: "@bob:localhost" });
  await runtime.handleReadReceipt({
    ...ALICE_NEXT_RECEIPT,
    roomId: "!bob-threema:localhost",
    sender: "@bob:localhost"
  });
  // Bob is in Alice's room, but does not own it.
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, sender: "@bob:localhost" });
  await runtime.handleReadReceipt({ ...ALICE_NEXT_RECEIPT, sender: "@bob:localhost" });
  assert.deepEqual(alice.markedRead, [{ conversationId: "contact-ECHOECHO" }, { conversationId: "contact-SECOND01" }]);
  assert.equal(bob.markedRead.length, 1);

  t.mock.timers.tick(1500);
  await settle();
  assert.equal(alice.markedRead.length, 2, "Alice sent no second receipt");
  assert.deepEqual(bob.markedRead, [{ conversationId: "contact-ECHOECHO" }, { conversationId: "contact-ECHOECHO" }]);
});

void test("a failing delayed markRead is logged and does not stop later ones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const warnings: unknown[] = [];
  const { runtime, client } = await makeReactionRuntime(undefined, {
    logger: { warn: (...args) => void warnings.push(args) }
  });

  await runtime.handleReadReceipt(ALICE_RECEIPT);
  await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT);
  const failure = t.mock.method(client, "markRead", () => Promise.reject(new Error("worker gone")));
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(warnings.length, 1);

  failure.mock.restore();
  await runtime.handleReadReceipt({ ...ALICE_RECEIPT, eventIds: ["$read-third"] });
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(client.markedRead.length, 2);
});

void test("a delayed read receipt is cancelled on shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { runtime, client } = await makeReactionRuntime();
  await runtime.handleReadReceipt(ALICE_RECEIPT);
  await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT);

  runtime.cancelDelayedReadReceipts();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(client.markedRead.length, 1);
});

void test("a delayed read receipt does not keep the process alive", async () => {
  const { runtime } = await makeReactionRuntime();
  const activeTimers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  const before = activeTimers();
  await runtime.handleReadReceipt(ALICE_RECEIPT);
  await runtime.handleReadReceipt(ALICE_NEXT_RECEIPT);
  assert.equal(activeTimers(), before);
  runtime.cancelDelayedReadReceipts();
});

void test("editTextAsGhost sends an m.replace with m.new_content from the ghost", async () => {
  const intents = new RecordingIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" });

  const sent = await rooms.editTextAsGhost({
    roomId: "!room:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    targetEventId: "$orig",
    newText: "edited text"
  });

  assert.equal(sent.matrixEventId, "$1:!room:localhost");
  assert.deepEqual(intents.getIntent("@threema_echoecho:localhost").sentEvents, [
    {
      roomId: "!room:localhost",
      eventType: "m.room.message",
      content: {
        msgtype: "m.text",
        body: "* edited text",
        "m.new_content": { msgtype: "m.text", body: "edited text" },
        "m.relates_to": { rel_type: "m.replace", event_id: "$orig" }
      }
    }
  ]);
});

void test("runtime routes an m.replace edit to a Threema edit on the mapped message", async () => {
  const { runtime, client } = await makeReactionRuntime();

  const result = await runtime.handleMatrixEvent({
    eventId: "$edit-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    type: "m.room.message",
    content: {
      msgtype: "m.text",
      body: "* edited text",
      newContentBody: "edited text",
      relatesTo: { rel_type: "m.replace", event_id: "$orig-1" }
    }
  });

  assert.deepEqual(result, { kind: "matrix-to-threema" });
  assert.deepEqual(client.edits, [
    { conversationId: "contact-ECHOECHO", threemaMessageId: "tmid-1", newText: "edited text" }
  ]);
  // An edit is not a management command nor a plain send.
  assert.equal(client.sentTexts.length, 0);
});

void test("runtime routes a redaction of a bridged message to a Threema delete", async () => {
  const { runtime, client } = await makeReactionRuntime();

  const result = await runtime.handleMatrixEvent({
    eventId: "$del-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    type: "m.room.redaction",
    redacts: "$orig-1",
    content: {}
  });

  assert.deepEqual(result, { kind: "matrix-to-threema" });
  assert.deepEqual(client.deletes, [{ conversationId: "contact-ECHOECHO", threemaMessageId: "tmid-1" }]);
});

void test("outgoing Matrix rich reply strips the fallback and sends a Threema quote", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.setClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "contact:ECHOECHO",
    conversationType: "direct"
  });
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$original",
    threemaMessageId: "threema-original"
  });
  const runtime = new MatrixAppServiceRuntime({
    bridgeState: new InMemoryBridgeStateStore(),
    botUserId: "@bridgebot:localhost",
    isGhostUser: (matrixUserId) => isBridgeGhostUser("localhost", matrixUserId),
    managementCommands: new ManagementCommandHandler({
      clientForUser: () => Promise.reject(new Error("not used")),
      commandPrefix: "!threema",
      messenger: new MatrixAppServiceMessenger({
        botUserId: "@bridgebot:localhost",
        intents: new RecordingIntentProvider()
      })
    }),
    outgoingText: new AppServiceTextMessageRouter({ clients, events, portals })
  });

  await runtime.handleMatrixEvent({
    eventId: "$reply",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    type: "m.room.message",
    content: {
      msgtype: "m.text",
      body: "> <@bob:localhost> original text\n\nmy reply",
      relatesTo: { inReplyToEventId: "$original" }
    }
  });

  assert.deepEqual(client.sentTexts, [
    { conversationId: "contact:ECHOECHO", text: "my reply", quotedMessageId: "threema-original" }
  ]);
});

// --- Owner auto-join via double puppeting (#26, WP5) ---

void test("ensureDirectRoom/ensureGroupRoom/ensureSpaceRoom trigger a best-effort owner auto-join on creation", async () => {
  const intents = new RecordingIntentProvider();
  const doublePuppet = new RecordingDoublePuppet();
  const rooms = new MatrixAppServiceRoomService({
    intents,
    botMatrixUserId: "@bridgebot:localhost",
    doublePuppet
  });

  const directRoomId = await rooms.ensureDirectRoom({
    portalKey: "alice|echo",
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    suggestedName: "Echo Echo"
  });
  const groupRoomId = await rooms.ensureGroupRoom({
    portalKey: "alice|echo",
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    roomName: "Group Chat"
  });
  const spaceRoomId = await rooms.ensureSpaceRoom({ name: "Alice's Threema", ownerMatrixUserId: "@alice:localhost" });

  assert.deepEqual(doublePuppet.joinCalls, [
    { ownerMatrixUserId: "@alice:localhost", roomId: directRoomId },
    { ownerMatrixUserId: "@alice:localhost", roomId: groupRoomId },
    { ownerMatrixUserId: "@alice:localhost", roomId: spaceRoomId }
  ]);
  // The invite from createRoom is untouched — join lands on top of it, not instead of it.
  assert.equal(
    intents.getIntent("@threema_echoecho:localhost").createdRooms[0]?.invite?.includes("@alice:localhost"),
    true
  );
});

void test("owner auto-join is best-effort: a failing join never throws out of room creation", async () => {
  const intents = new RecordingIntentProvider();
  const doublePuppet = new RecordingDoublePuppet();
  doublePuppet.joinResult = new Error("homeserver unreachable");
  const rooms = new MatrixAppServiceRoomService({
    intents,
    botMatrixUserId: "@bridgebot:localhost",
    doublePuppet
  });

  const roomId = await rooms.ensureDirectRoom({
    portalKey: "alice|echo",
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    suggestedName: "Echo Echo"
  });

  assert.equal(typeof roomId, "string");
  assert.equal(doublePuppet.joinCalls.length, 1, "join was attempted");
});

void test("ensureOwnerInvited prefers an owner join over a ghost invite, falling back to invite on join failure", async () => {
  const intents = new RecordingIntentProvider();
  const doublePuppet = new RecordingDoublePuppet();
  const rooms = new MatrixAppServiceRoomService({
    intents,
    botMatrixUserId: "@bridgebot:localhost",
    doublePuppet
  });
  const ghost = intents.getIntent("@threema_echoecho:localhost");

  // Join succeeds → no ghost invite needed.
  await rooms.ensureOwnerInvited("!room-a:localhost", "@threema_echoecho:localhost", "@alice:localhost");
  assert.deepEqual(doublePuppet.joinCalls, [{ ownerMatrixUserId: "@alice:localhost", roomId: "!room-a:localhost" }]);
  assert.equal(ghost.invites.length, 0, "no invite fired when the owner join succeeded");

  // Join fails → falls back to the existing ghost-invite path.
  doublePuppet.joinResult = false;
  await rooms.ensureOwnerInvited("!room-b:localhost", "@threema_echoecho:localhost", "@alice:localhost");
  assert.deepEqual(ghost.invites, [{ roomId: "!room-b:localhost", target: "@alice:localhost" }]);
});

void test("without a doublePuppet dependency, room creation and owner invites are byte-identical to today (invite-only)", async () => {
  const intents = new RecordingIntentProvider();
  const rooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: "@bridgebot:localhost" });
  const ghost = intents.getIntent("@threema_echoecho:localhost");

  const roomId = await rooms.ensureDirectRoom({
    portalKey: "alice|echo",
    ownerMatrixUserId: "@alice:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    suggestedName: "Echo Echo"
  });
  assert.deepEqual(ghost.createdRooms[0]?.invite, ["@alice:localhost", "@bridgebot:localhost"]);

  await rooms.ensureOwnerInvited(roomId, "@threema_echoecho:localhost", "@alice:localhost");
  assert.deepEqual(ghost.invites, [{ roomId, target: "@alice:localhost" }]);
});
