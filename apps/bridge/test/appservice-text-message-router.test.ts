import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AppServiceTextMessageRouter,
  MatrixEventOwnershipError,
  MatrixPortalNotFoundError,
  UnsupportedMatrixMessageError,
  type MatrixTextMessageEvent,
  type ThreemaClientRegistry
} from "../src/matrix/AppServiceTextMessageRouter.js";
import { WorkerInterruptedError } from "../src/worker/ipc-protocol.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import type {
  DeleteMessageOptions,
  EditMessageOptions,
  MarkReadOptions,
  SendMediaMessageOptions,
  LoadedThreemaIdentity,
  SendReactionOptions,
  SendTextMessageOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";
import { avifBytes, heicBytes, jpegBytes, pngBytes, webpBytes } from "./_image-fixtures.js";

class FakeTextClient implements ThreemaBridgeClient {
  public readonly sentTexts: SendTextMessageOptions[] = [];
  public readonly sentMedia: SendMediaMessageOptions[] = [];
  public readonly sentReactions: SendReactionOptions[] = [];
  public readonly markedRead: MarkReadOptions[] = [];
  public readonly edits: EditMessageOptions[] = [];
  public readonly deletes: DeleteMessageOptions[] = [];

  public hasIdentity(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public loadExistingIdentity(): Promise<LoadedThreemaIdentity> {
    return Promise.resolve({ profileDir: "profiles/fake" });
  }

  public startPairing() {
    return Promise.resolve({ profileDir: "profiles/fake", states: [] });
  }

  public sendTextMessage(options: SendTextMessageOptions) {
    this.sentTexts.push(options);
    return Promise.resolve({ threemaMessageId: `threema-${this.sentTexts.length}` });
  }

  public sendMediaMessage(options: SendMediaMessageOptions) {
    this.sentMedia.push(options);
    return Promise.resolve({ threemaMessageId: `threema-media-${this.sentMedia.length}` });
  }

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
  public readonly lookups: { readonly ownerMatrixUserId: string; readonly loginId: string }[] = [];
  readonly #clients = new Map<string, ThreemaBridgeClient>();

  public addClient(ownerMatrixUserId: string, loginId: string, client: ThreemaBridgeClient): void {
    this.#clients.set(`${ownerMatrixUserId}\0${loginId}`, client);
  }

  public getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient> {
    this.lookups.push({ ownerMatrixUserId, loginId });
    const client = this.#clients.get(`${ownerMatrixUserId}\0${loginId}`);
    if (client === undefined) {
      return Promise.reject(new Error(`Missing fake client for ${ownerMatrixUserId}/${loginId}`));
    }
    return Promise.resolve(client);
  }
}

void test("routes Matrix text only through the owning login client and records event mapping", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const aliceClient = new FakeTextClient();
  const bobClient = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", aliceClient);
  clients.addClient("@bob:localhost", "bob-login", bobClient);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  const result = await router.routeMatrixEvent({
    eventId: "$matrix-event-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "hello threema" }
  });

  assert.equal(result.sentMessage.threemaMessageId, "threema-1");
  assert.deepEqual(aliceClient.sentTexts, [{ conversationId: "ECHOECHO", text: "hello threema" }]);
  assert.deepEqual(bobClient.sentTexts, []);
  assert.deepEqual(clients.lookups, [{ ownerMatrixUserId: "@alice:localhost", loginId: "alice-login" }]);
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
        matrixEventId: "$matrix-event-1",
        threemaMessageId: "threema-1"
      }
    ]
  );
});

void test("rejects cross-user Matrix events before reaching any Threema client", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const aliceClient = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", aliceClient);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$matrix-event-2",
      roomId: "!alice-threema:localhost",
      sender: "@bob:localhost",
      content: { msgtype: "m.text", body: "cross route attempt" }
    }),
    MatrixEventOwnershipError
  );
  assert.deepEqual(aliceClient.sentTexts, []);
  assert.deepEqual(clients.lookups, []);
  assert.deepEqual(await events.listEvents(), []);
});

void test("rejects Matrix text events for unknown rooms", async () => {
  const router = new AppServiceTextMessageRouter({
    clients: new FakeClientRegistry(),
    events: new InMemoryBridgeEventStore(),
    portals: new InMemoryPortalStore()
  });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$matrix-event-3",
      roomId: "!unknown:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.text", body: "hello" }
    }),
    MatrixPortalNotFoundError
  );
});

void test("routes Matrix image messages to Threema media sending", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events,
    portals,
    downloadMatrixContent: () =>
      Promise.resolve({
        data: jpegBytes(4, 3),
        contentType: "image/jpeg"
      })
  });

  const result = await router.routeMatrixEvent({
    eventId: "$matrix-event-4",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: {
      msgtype: "m.image",
      body: "photo.jpg",
      url: "mxc://localhost/photo",
      info: { mimetype: "image/jpeg" }
    }
  });

  assert.equal(result.sentMessage.threemaMessageId, "threema-media-1");
  assert.deepEqual(client.sentMedia, [
    {
      conversationId: "ECHOECHO",
      media: {
        type: "image",
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
        bytes: jpegBytes(4, 3),
        dimensions: { width: 4, height: 3 }
      }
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
        matrixEventId: "$matrix-event-4",
        threemaMessageId: "threema-media-1"
      }
    ]
  );
});

void test("rejects unsupported Matrix message types", async () => {
  const portals = new InMemoryPortalStore();
  const clients = new FakeClientRegistry();
  clients.addClient("@alice:localhost", "alice-login", new FakeTextClient());
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals
  });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$matrix-event-5",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.location", body: "not supported" }
    }),
    UnsupportedMatrixMessageError
  );
});

void test("routes Matrix m.file messages to Threema file sending", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events,
    portals,
    downloadMatrixContent: () =>
      Promise.resolve({
        data: Buffer.from("pdfcontent"),
        contentType: "application/pdf"
      })
  });

  const result = await router.routeMatrixEvent({
    eventId: "$file-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: {
      msgtype: "m.file",
      body: "document.pdf",
      url: "mxc://localhost/doc",
      info: { mimetype: "application/pdf", size: 12345 }
    }
  });

  assert.equal(result.sentMessage.threemaMessageId, "threema-media-1");
  assert.deepEqual(client.sentMedia[0]?.media.type, "file");
  assert.deepEqual(client.sentMedia[0]?.media.mimeType, "application/pdf");
  assert.deepEqual(client.sentMedia[0]?.media.fileName, "document.pdf");
});

void test("routes Matrix m.video messages to Threema file sending", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events,
    portals,
    downloadMatrixContent: () =>
      Promise.resolve({
        data: Buffer.from("videodata"),
        contentType: "video/mp4"
      })
  });

  const result = await router.routeMatrixEvent({
    eventId: "$video-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: {
      msgtype: "m.video",
      body: "clip.mp4",
      url: "mxc://localhost/vid",
      info: { mimetype: "video/mp4" }
    }
  });

  assert.equal(result.sentMessage.threemaMessageId, "threema-media-1");
  assert.deepEqual(client.sentMedia[0]?.media.type, "file");
  assert.deepEqual(client.sentMedia[0]?.media.mimeType, "video/mp4");
});

void test("routes Matrix m.audio messages to Threema file sending", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events,
    portals,
    downloadMatrixContent: () =>
      Promise.resolve({
        data: Buffer.from("audiodata"),
        contentType: "audio/ogg"
      })
  });

  const result = await router.routeMatrixEvent({
    eventId: "$audio-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: {
      msgtype: "m.audio",
      body: "voice.ogg",
      url: "mxc://localhost/aud",
      info: { mimetype: "audio/ogg" }
    }
  });

  assert.equal(result.sentMessage.threemaMessageId, "threema-media-1");
  assert.deepEqual(client.sentMedia[0]?.media.type, "file");
  assert.deepEqual(client.sentMedia[0]?.media.mimeType, "audio/ogg");
});

void test("includes caption when filename differs from body in image messages", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events,
    portals,
    downloadMatrixContent: () =>
      Promise.resolve({
        data: Buffer.from("img"),
        contentType: "image/png"
      })
  });

  await router.routeMatrixEvent({
    eventId: "$captioned",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: {
      msgtype: "m.image",
      body: "Look at this sunset!",
      filename: "sunset.png",
      url: "mxc://localhost/sunset",
      info: { mimetype: "image/png" }
    }
  });

  assert.equal(client.sentMedia[0]?.media.caption, "Look at this sunset!");
  assert.equal(client.sentMedia[0]?.media.fileName, "sunset.png");
});

void test("rejects media messages without an mxc URL", async () => {
  const portals = new InMemoryPortalStore();
  const clients = new FakeClientRegistry();
  clients.addClient("@alice:localhost", "alice-login", new FakeTextClient());
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals,
    downloadMatrixContent: () => Promise.resolve({ data: Buffer.from("x"), contentType: "image/jpeg" })
  });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$no-url",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.image", body: "no-url.jpg" }
    }),
    (err: Error) => err.name === "MatrixMediaUrlMissingError"
  );
});

void test("rejects media messages when downloader is not configured", async () => {
  const portals = new InMemoryPortalStore();
  const clients = new FakeClientRegistry();
  clients.addClient("@alice:localhost", "alice-login", new FakeTextClient());
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals
    // no downloadMatrixContent
  });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$no-download",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.image", body: "img.jpg", url: "mxc://localhost/img" }
    }),
    (err: Error) => err.name === "MatrixMediaDownloadUnavailableError"
  );
});

void test("routes text message to a group portal via conversationId", async () => {
  const fakeClient = new FakeTextClient();
  const clients = new FakeClientRegistry();
  clients.addClient("@alice:localhost", "login-1", fakeClient);

  const portals = new InMemoryPortalStore();
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "login-1",
    threemaConversationId: "group-OWNER001-ab12cd34ef567890",
    matrixRoomId: "!group-room:localhost",
    conversationType: "group"
  });

  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals
  });

  const result = await router.routeMatrixEvent({
    eventId: "$group-msg-1",
    roomId: "!group-room:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "Hello group!" }
  });

  assert.equal(result.portal.conversationType, "group");
  assert.equal(fakeClient.sentTexts.length, 1);
  assert.equal(fakeClient.sentTexts[0]!.conversationId, "group-OWNER001-ab12cd34ef567890");
  assert.equal(fakeClient.sentTexts[0]!.text, "Hello group!");
});

void test("redelivery with the same eventId is deduplicated and sends to Threema exactly once", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  const matrixEvent = {
    eventId: "$dup-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "hello once" }
  };

  const first = await router.routeMatrixEvent(matrixEvent);
  assert.equal(first.deduplicated, undefined);
  assert.equal(first.sentMessage?.threemaMessageId, "threema-1");

  const second = await router.routeMatrixEvent(matrixEvent);
  assert.equal(second.deduplicated, true);
  assert.equal(second.sentMessage, undefined);

  assert.equal(client.sentTexts.length, 1, "Threema send happens exactly once across redeliveries");
});

void test("a send failure releases the claim so a subsequent delivery re-sends", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();

  let failNext = true;
  const flakyClient: ThreemaBridgeClient = {
    hasIdentity() {
      return Promise.resolve(true);
    },
    loadExistingIdentity() {
      return Promise.resolve({ profileDir: "profiles/fake" } as LoadedThreemaIdentity);
    },
    startPairing() {
      return Promise.resolve({ profileDir: "profiles/fake", states: [] });
    },
    sentTexts: [] as SendTextMessageOptions[],
    sendTextMessage(options: SendTextMessageOptions) {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("threema offline"));
      }
      (this.sentTexts as SendTextMessageOptions[]).push(options);
      return Promise.resolve({ threemaMessageId: "threema-retry" });
    },
    sendMediaMessage() {
      return Promise.reject(new Error("unused"));
    }
  } as unknown as ThreemaBridgeClient & { sentTexts: SendTextMessageOptions[] };
  clients.addClient("@alice:localhost", "alice-login", flakyClient);

  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  const matrixEvent = {
    eventId: "$retry-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "retry me" }
  };

  await assert.rejects(router.routeMatrixEvent(matrixEvent), /threema offline/);
  // The failed claim must have been released, so no row persists yet.
  assert.equal((await events.listEvents()).length, 0, "claim released after send failure");

  const retried = await router.routeMatrixEvent(matrixEvent);
  assert.equal(retried.deduplicated, undefined);
  assert.equal(retried.sentMessage?.threemaMessageId, "threema-retry");
  assert.equal((await events.listEvents()).length, 1, "successful retry recorded once");
});

void test("the claim stays if Threema may have the message, so that it does not come back as an own one", async () => {
  for (const [error, stays] of [
    [new WorkerInterruptedError("worker gone"), true],
    [new Error("Sent media message could not be located"), true],
    [new Error("Contact not found"), false]
  ] as const) {
    const portals = new InMemoryPortalStore();
    const events = new InMemoryBridgeEventStore();
    const clients = new FakeClientRegistry();
    const client = { sendTextMessage: () => Promise.reject(error) } as unknown as ThreemaBridgeClient;
    clients.addClient("@alice:localhost", "alice-login", client);
    await portals.createPortal({
      ownerMatrixUserId: "@alice:localhost",
      loginId: "alice-login",
      matrixRoomId: "!alice-threema:localhost",
      threemaConversationId: "contact-ECHOECHO",
      conversationType: "direct"
    });
    const router = new AppServiceTextMessageRouter({ clients, events, portals });
    const content = { msgtype: "m.text", body: "hi" };
    const event = { eventId: "$1", roomId: "!alice-threema:localhost", sender: "@alice:localhost", content };
    await assert.rejects(router.routeMatrixEvent(event), error);
    assert.equal((await events.listEvents()).length, stays ? 1 : 0, error.message);
  }
});

void test("an owner-token double-puppet own-message mirror is suppressed, not re-sent to Threema (WP8/#60)", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  // Simulate the router.routeOwnMessage() side: a threema-to-matrix mirror row keyed by the Matrix
  // event id the owner-token send produced.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$own-msg-mirror-1",
    threemaMessageId: "tmid-own-1"
  });

  // That owner-attributed event isn't covered by AS suppressEcho, so it comes back through the AS
  // transaction as if the owner had typed it directly in Matrix.
  const routed = await router.routeMatrixEvent({
    eventId: "$own-msg-mirror-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "hi from my phone" }
  });

  assert.equal(routed.deduplicated, true);
  assert.equal(routed.sentMessage, undefined);
  assert.equal(client.sentTexts.length, 0, "must not loop the own-message mirror back to Threema");
});

void test("a genuine fresh Matrix message is unaffected by the own-message mirror guard", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  const routed = await router.routeMatrixEvent({
    eventId: "$fresh-matrix-event",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "typed directly in Matrix" }
  });

  assert.equal(routed.deduplicated, undefined);
  assert.equal(routed.sentMessage?.threemaMessageId, "threema-1");
  assert.equal(client.sentTexts.length, 1);
});

// --- Outgoing reactions / redactions / read receipts (Matrix → Threema) ---

interface OutgoingReactionFixture {
  router: AppServiceTextMessageRouter;
  client: FakeTextClient;
  reactions: InMemoryReactionStore;
  events: InMemoryBridgeEventStore;
  readonly portals: InMemoryPortalStore;
}

async function outgoingReactionFixture(): Promise<OutgoingReactionFixture> {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const reactions = new InMemoryReactionStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  // Seed a bridged message so the annotated event resolves to a Threema message.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "matrix-to-threema",
    matrixEventId: "$orig-1",
    threemaMessageId: "tmid-1"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals, reactions });
  return { router, client, reactions, events, portals };
}

void test("routes a Matrix reaction to a Threema apply on the annotated message", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixReaction({
    eventId: "$reaction-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$orig-1",
    emoji: "👍"
  });

  assert.equal(routed.deduplicated, undefined);
  assert.equal(routed.unknownTarget, undefined);
  assert.deepEqual(client.sentReactions, [
    { conversationId: "ECHOECHO", targetMessageId: "tmid-1", emoji: "👍", action: "apply" }
  ]);
});

void test("a redelivered Matrix reaction is deduplicated", async () => {
  const { router, client } = await outgoingReactionFixture();
  const event = {
    eventId: "$reaction-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$orig-1",
    emoji: "👍"
  };

  await router.routeMatrixReaction(event);
  const second = await router.routeMatrixReaction(event);

  assert.equal(second.deduplicated, true);
  assert.equal(client.sentReactions.length, 1, "Threema reaction applied exactly once");
});

void test("a Matrix reaction on an unmapped message is a no-op", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixReaction({
    eventId: "$reaction-x",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$unmapped",
    emoji: "👍"
  });

  assert.equal(routed.unknownTarget, true);
  assert.equal(client.sentReactions.length, 0);
});

void test("an owner-token double-puppet reaction mirror is suppressed, not re-sent to Threema (#22/#23)", async () => {
  const { router, client, reactions } = await outgoingReactionFixture();

  // Simulate the router.routeOwnReaction() side: a threema-to-matrix mirror row keyed by the
  // owner's own reaction, with the Matrix event id it produced when it sent as the owner.
  await reactions.recordReaction({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    targetThreemaMessageId: "tmid-1",
    senderIdentity: "MYOWNID1",
    emoji: "👍",
    direction: "threema-to-matrix",
    matrixReactionEventId: "$own-mirror-1"
  });

  // That owner-attributed event isn't covered by AS suppressEcho, so it comes back through the
  // AS transaction as if the owner had reacted directly in Matrix.
  const routed = await router.routeMatrixReaction({
    eventId: "$own-mirror-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$orig-1",
    emoji: "👍"
  });

  assert.equal(routed.deduplicated, true);
  assert.equal(client.sentReactions.length, 0, "must not loop the mirror back to Threema");
});

void test("a cross-user Matrix reaction is rejected", async () => {
  const { router } = await outgoingReactionFixture();

  await assert.rejects(
    router.routeMatrixReaction({
      eventId: "$reaction-1",
      roomId: "!alice-threema:localhost",
      sender: "@mallory:localhost",
      targetEventId: "$orig-1",
      emoji: "👍"
    }),
    MatrixEventOwnershipError
  );
});

void test("redacting a bridged Matrix reaction withdraws it on Threema", async () => {
  const { router, client } = await outgoingReactionFixture();

  await router.routeMatrixReaction({
    eventId: "$reaction-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$orig-1",
    emoji: "👍"
  });

  const routed = await router.routeMatrixRedaction({
    eventId: "$redact-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    redactsEventId: "$reaction-1"
  });

  assert.equal(routed.handled, true);
  assert.deepEqual(client.sentReactions[1], {
    conversationId: "ECHOECHO",
    targetMessageId: "tmid-1",
    emoji: "👍",
    action: "withdraw"
  });
});

void test("redacting an unrelated event is not handled", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixRedaction({
    eventId: "$redact-x",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    redactsEventId: "$some-message"
  });

  assert.equal(routed.handled, false);
  assert.equal(client.sentReactions.length, 0);
});

void test("a Matrix read receipt from the owner marks the Threema conversation read", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixReadReceipt({
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost"
  });

  assert.equal(routed.handled, true);
  assert.deepEqual(client.markedRead, [{ conversationId: "ECHOECHO" }]);
});

void test("a read receipt waits while a message of its conversation is not in Matrix yet", async () => {
  const { client, portals } = await outgoingReactionFixture();
  const clients = new FakeClientRegistry();
  clients.addClient("@alice:localhost", "alice-login", client);
  const asked: unknown[] = [];
  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals,
    holdReadReceipt: ({ ownerMatrixUserId, loginId }, conversationId) =>
      asked.push({ ownerMatrixUserId, loginId, conversationId }) > 0
  });
  await router.routeMatrixReadReceipt({ roomId: "!alice-threema:localhost", sender: "@alice:localhost" });
  assert.deepEqual(asked, [
    { ownerMatrixUserId: "@alice:localhost", loginId: "alice-login", conversationId: "ECHOECHO" }
  ]);
  assert.deepEqual(client.markedRead, []);
});

void test("a read receipt from a non-owner (e.g. a ghost) does not mark Threema read", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixReadReceipt({
    roomId: "!alice-threema:localhost",
    sender: "@threema_echoecho:localhost"
  });

  assert.equal(routed.handled, false);
  assert.equal(client.markedRead.length, 0);
});

void test("Matrix rich reply → Threema quote when the original is mapped", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const aliceClient = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", aliceClient);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  // Seed the mapping from the Matrix event being replied to → its Threema message id.
  await events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    direction: "threema-to-matrix",
    matrixEventId: "$original-matrix-event",
    threemaMessageId: "threema-original"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  await router.routeMatrixEvent({
    eventId: "$matrix-reply",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "my reply", inReplyToEventId: "$original-matrix-event" }
  });

  assert.deepEqual(aliceClient.sentTexts, [
    { conversationId: "ECHOECHO", text: "my reply", quotedMessageId: "threema-original" }
  ]);
});

// --- Outgoing edits / deletes (Matrix → Threema) ---

void test("routes a Matrix m.replace edit to a Threema edit on the mapped message", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixEdit({
    eventId: "$edit-1",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$orig-1",
    newText: "edited text"
  });

  assert.equal(routed.unknownTarget, undefined);
  assert.deepEqual(client.edits, [{ conversationId: "ECHOECHO", threemaMessageId: "tmid-1", newText: "edited text" }]);
});

void test("a Matrix edit of an unmapped message is a no-op", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixEdit({
    eventId: "$edit-x",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    targetEventId: "$unmapped",
    newText: "edited text"
  });

  assert.equal(routed.unknownTarget, true);
  assert.equal(client.edits.length, 0);
});

void test("a cross-user Matrix edit is rejected", async () => {
  const { router, client } = await outgoingReactionFixture();

  await assert.rejects(
    router.routeMatrixEdit({
      eventId: "$edit-1",
      roomId: "!alice-threema:localhost",
      sender: "@mallory:localhost",
      targetEventId: "$orig-1",
      newText: "hijack"
    }),
    MatrixEventOwnershipError
  );
  assert.equal(client.edits.length, 0);
});

void test("redacting a bridged Matrix message deletes it on Threema", async () => {
  const { router, client } = await outgoingReactionFixture();

  const routed = await router.routeMatrixRedaction({
    eventId: "$redact-msg",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    redactsEventId: "$orig-1"
  });

  assert.equal(routed.handled, true);
  assert.deepEqual(client.deletes, [{ conversationId: "ECHOECHO", threemaMessageId: "tmid-1" }]);
});

void test("Matrix rich reply to an unmapped original degrades to a plain Threema message", async () => {
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const clients = new FakeClientRegistry();
  const aliceClient = new FakeTextClient();
  clients.addClient("@alice:localhost", "alice-login", aliceClient);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({ clients, events, portals });

  await router.routeMatrixEvent({
    eventId: "$matrix-reply",
    roomId: "!alice-threema:localhost",
    sender: "@alice:localhost",
    content: { msgtype: "m.text", body: "my reply", inReplyToEventId: "$unmapped-history" }
  });

  assert.deepEqual(aliceClient.sentTexts, [{ conversationId: "ECHOECHO", text: "my reply" }]);
});

async function routeImage(options: {
  readonly data: Buffer;
  readonly content?: Partial<MatrixTextMessageEvent["content"]>;
  readonly contentType?: string;
  readonly thumbnail?: () => Promise<Buffer>;
}) {
  const portals = new InMemoryPortalStore();
  const clients = new FakeClientRegistry();
  const client = new FakeTextClient();
  const warnings: unknown[][] = [];
  let downloads = 0;
  clients.addClient("@alice:localhost", "alice-login", client);
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients,
    events: new InMemoryBridgeEventStore(),
    portals,
    logger: { warn: (...args: unknown[]) => void warnings.push(args), info: () => {} },
    thumbnailTimeoutMs: 20,
    downloadMatrixContent: () => {
      downloads += 1;
      return Promise.resolve({ data: options.data, contentType: options.contentType ?? "application/octet-stream" });
    },
    ...(options.thumbnail !== undefined && { downloadMatrixThumbnail: options.thumbnail })
  });
  const send = () =>
    router.routeMatrixEvent({
      eventId: "$image",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.image", body: "photo.jpg", url: "mxc://localhost/photo", ...options.content }
    });
  return { send, client, warnings, media: () => client.sentMedia[0]?.media, downloads: () => downloads };
}

void test("forwards thumbnail and dimensions with a Matrix image (#92)", async () => {
  const thumbnail = jpegBytes(800, 533);
  const image = await routeImage({
    data: jpegBytes(2400, 1600),
    content: { info: { mimetype: "image/jpeg", w: 1200, h: 800 } },
    thumbnail: () => Promise.resolve(thumbnail)
  });
  await image.send();

  assert.deepEqual(image.media()?.thumbnail, { mimeType: "image/jpeg", bytes: thumbnail });
  assert.deepEqual(image.media()?.dimensions, { width: 1200, height: 800 });
  assert.deepEqual(image.warnings, []);
});

void test("falls back to the size in the image bytes when the event dimensions are invalid (#92)", async () => {
  for (const info of [
    undefined,
    { w: 0, h: 10 },
    { w: 1.5, h: 10 },
    { w: -1, h: 10 },
    { w: "9" as never, h: 10 },
    { w: 70000, h: 10 }
  ]) {
    const image = await routeImage({ data: pngBytes(640, 480), content: { ...(info && { info }) } });
    await image.send();
    assert.deepEqual(image.media()?.dimensions, { width: 640, height: 480 });
  }
});

void test("swaps byte dimensions when the thumbnail shows an EXIF-rotated image (#92)", async () => {
  const image = await routeImage({
    data: jpegBytes(4000, 3000),
    thumbnail: () => Promise.resolve(jpegBytes(600, 800))
  });
  await image.send();
  assert.deepEqual(image.media()?.dimensions, { width: 3000, height: 4000 });
});

void test("sends the image without a thumbnail when fetching it fails, hangs or yields junk (#92)", async () => {
  const cases: Record<string, () => Promise<Buffer>> = {
    failure: () => Promise.reject(new Error("HTTP 404")),
    timeout: () => new Promise(() => {}),
    html: () => Promise.resolve(Buffer.from("<html></html>")),
    webp: () => Promise.resolve(webpBytes),
    "too many pixels": () => Promise.resolve(jpegBytes(801, 10)),
    "too many bytes": () => Promise.resolve(Buffer.concat([jpegBytes(512, 512), Buffer.alloc(2 * 1024 * 1024)]))
  };
  for (const [name, thumbnail] of Object.entries(cases)) {
    const image = await routeImage({ data: jpegBytes(2400, 1600), thumbnail });
    await image.send();
    assert.equal(image.client.sentMedia.length, 1, name);
    assert.equal(image.media()?.thumbnail, undefined, name);
    assert.deepEqual(image.media()?.dimensions, { width: 2400, height: 1600 }, name);
    assert.equal(image.warnings.length, 1, name);
  }
});

void test("corrects mislabelled, missing and image/jpg types from the image bytes (#92)", async () => {
  const cases = [
    { data: webpBytes, declared: "image/jpeg", expected: "image/webp" },
    { data: pngBytes(1, 1), declared: undefined, expected: "image/png" },
    { data: jpegBytes(1, 1), declared: "image/jpg", expected: "image/jpeg" },
    // Bytes that contradict a JPEG, PNG, GIF or WebP label must not be sent under that label.
    { data: heicBytes, declared: "image/jpeg", expected: "image/heic" },
    { data: avifBytes, declared: "IMAGE/PNG", expected: "image/avif" },
    { data: Buffer.from("img"), declared: "image/jpg", expected: "application/octet-stream" },
    { data: Buffer.from("img"), declared: "image/webp", expected: "application/octet-stream" },
    // Any other declared type is kept.
    { data: heicBytes, declared: "image/heic", expected: "image/heic" },
    { data: Buffer.from("img"), declared: "image/tiff", expected: "image/tiff" }
  ];
  for (const { data, declared, expected } of cases) {
    const image = await routeImage({ data, content: { info: { ...(declared && { mimetype: declared }) } } });
    await image.send();
    assert.equal(image.media()?.mimeType, expected);
    assert.equal(image.media()?.type, "image");
  }
});

void test("adds a file extension only when the image name has none (#92)", async () => {
  for (const [body, expected] of [
    ["image", "image.jpg"],
    ["", "image.jpg"],
    ["v1.2 draft", "v1.2 draft.jpg"],
    ["photo.JPEG", "photo.JPEG"]
  ] as const) {
    const image = await routeImage({ data: jpegBytes(1, 1), content: { body } });
    await image.send();
    assert.equal(image.media()?.fileName, expected);
    assert.equal(image.media()?.caption, undefined);
  }
});

void test("does not add an extension when the image format was not recognised (#92)", async () => {
  for (const data of [heicBytes, Buffer.from("img")]) {
    const image = await routeImage({ data, content: { body: "image", info: { mimetype: "image/jpeg" } } });
    await image.send();
    assert.equal(image.media()?.fileName, "image");
  }
});

void test("rejects an HTML page sent as m.image (#92)", async () => {
  const image = await routeImage({
    data: Buffer.from("<!DOCTYPE html><html>502 Bad Gateway</html>"),
    content: { info: { mimetype: "image/jpeg" } }
  });
  await assert.rejects(image.send(), { name: "MatrixMediaNotAnImageError" });
  assert.equal(image.client.sentMedia.length, 0);
});

void test("still sends HEIC unchanged and does not request a thumbnail for it (#92)", async () => {
  const image = await routeImage({
    data: heicBytes,
    content: { body: "IMG_1.HEIC", info: { mimetype: "image/heic" } },
    thumbnail: () => assert.fail("must not be called")
  });
  await image.send();
  assert.deepEqual(image.media(), {
    type: "image",
    mimeType: "image/heic",
    fileName: "IMG_1.HEIC",
    bytes: heicBytes
  });
});

void test("refuses what is too large for Threema before it gets into the queue", async () => {
  const tooLarge = "The file is too large for Threema (at most 100 MiB). Please send a smaller file.";
  const tooLongText = "The text is too long for Threema. Please shorten it, or split it into several messages.";
  const tooLongCaption =
    "The caption or the file name is too long for Threema. Please shorten it, or send the caption as a separate message.";
  const file = (content: Partial<MatrixTextMessageEvent["content"]>, size = 1) =>
    routeImage({ data: Buffer.alloc(size), content: { msgtype: "m.file", ...content } });
  const maxFile = 100 * 1024 * 1024 - 16; // the encryption adds 16 bytes

  const refused = [
    [tooLongText, await file({ msgtype: "m.text", body: "x".repeat(7001) })],
    [tooLongText, await file({ msgtype: "m.text", body: "ü".repeat(3501) })],
    [tooLarge, await file({}, maxFile + 1)],
    [tooLarge, await file({ info: { size: maxFile + 1 } })],
    [tooLongCaption, await file({ filename: "a.pdf", body: "x".repeat(7000) })],
    [tooLongCaption, await file({ filename: "a.pdf", body: "\n".repeat(3500) })],
    [tooLongCaption, await file({ body: "x".repeat(7000) })],
    [tooLongCaption, await file({ info: { mimetype: `a/${"b".repeat(7000)}` } })]
  ] as const;
  for (const [message, { send, client }] of refused) {
    await assert.rejects(send(), { name: "UserFacingError", message });
    assert.deepEqual([client.sentTexts, client.sentMedia], [[], []]);
  }

  const accepted = [
    await file({ msgtype: "m.text", body: "x".repeat(7000) }),
    await file({ info: { size: maxFile } }, maxFile),
    await file({ filename: "a.pdf", body: "x".repeat(6900) })
  ];
  for (const { send, client } of accepted) {
    await send();
    assert.equal(client.sentTexts.length + client.sentMedia.length, 1);
  }
});

void test("a declared size saves the download of a file that is too large", async () => {
  const image = await routeImage({ data: Buffer.alloc(1), content: { info: { size: 200 * 1024 * 1024 } } });
  await assert.rejects(image.send(), /too large for Threema/);
  assert.equal(image.downloads(), 0);
});
