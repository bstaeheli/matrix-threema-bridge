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
import type {
  SendMediaMessageOptions,
  LoadedThreemaIdentity,
  SendTextMessageOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";

class FakeTextClient implements ThreemaBridgeClient {
  public readonly sentTexts: SendTextMessageOptions[] = [];
  public readonly sentMedia: SendMediaMessageOptions[] = [];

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
