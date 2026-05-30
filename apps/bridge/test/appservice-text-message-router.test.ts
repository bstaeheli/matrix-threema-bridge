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
  LoadedThreemaIdentity,
  SendTextMessageOptions,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";

class FakeTextClient implements ThreemaBridgeClient {
  public readonly sentTexts: SendTextMessageOptions[] = [];

  public async hasIdentity(): Promise<boolean> {
    return true;
  }

  public async loadExistingIdentity(): Promise<LoadedThreemaIdentity> {
    return { profileDir: "profiles/fake" };
  }

  public async startPairing() {
    return { profileDir: "profiles/fake", states: [] };
  }

  public async sendTextMessage(options: SendTextMessageOptions) {
    this.sentTexts.push(options);
    return { threemaMessageId: `threema-${this.sentTexts.length}` };
  }
}

class FakeClientRegistry implements ThreemaClientRegistry {
  public readonly lookups: { readonly ownerMatrixUserId: string; readonly loginId: string }[] = [];
  readonly #clients = new Map<string, ThreemaBridgeClient>();

  public addClient(ownerMatrixUserId: string, loginId: string, client: ThreemaBridgeClient): void {
    this.#clients.set(`${ownerMatrixUserId}\0${loginId}`, client);
  }

  public async getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient> {
    this.lookups.push({ ownerMatrixUserId, loginId });
    const client = this.#clients.get(`${ownerMatrixUserId}\0${loginId}`);
    if (client === undefined) {
      throw new Error(`Missing fake client for ${ownerMatrixUserId}/${loginId}`);
    }
    return client;
  }
}

test("routes Matrix text only through the owning login client and records event mapping", async () => {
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

test("rejects cross-user Matrix events before reaching any Threema client", async () => {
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

test("rejects Matrix text events for unknown rooms", async () => {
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

test("rejects non-text Matrix messages for the text MVP", async () => {
  const portals = new InMemoryPortalStore();
  await portals.createPortal({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice-login",
    matrixRoomId: "!alice-threema:localhost",
    threemaConversationId: "ECHOECHO",
    conversationType: "direct"
  });
  const router = new AppServiceTextMessageRouter({
    clients: new FakeClientRegistry(),
    events: new InMemoryBridgeEventStore(),
    portals
  });

  await assert.rejects(
    router.routeMatrixEvent({
      eventId: "$matrix-event-4",
      roomId: "!alice-threema:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.image", body: "not in MVP" }
    }),
    UnsupportedMatrixMessageError
  );
});
