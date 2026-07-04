import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AppServiceTextMessageRouter,
  MatrixEventOwnershipError,
  MatrixPortalNotFoundError,
  UnsupportedMatrixMessageError,
  type ThreemaClientRegistry
} from "../src/matrix/AppServiceTextMessageRouter.js";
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
        data: Buffer.from("img"),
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
        bytes: Buffer.from("img")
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
  return { router, client, reactions, events };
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
