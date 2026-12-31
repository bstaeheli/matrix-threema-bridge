import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { createDeferredIntentProvider, type BridgeInstance } from "../src/matrix/createDeferredIntentProvider.js";
import { HomeserverWatch } from "../src/matrix/HomeserverWatch.js";
import { CREATION_ID_CONTENT_KEY, MatrixAppServiceRoomService } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { ContactMessageDelivery } from "../src/session/ContactMessageDelivery.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { UserLogin } from "../src/storage/user-logins.js";
import type { BackfillMessage, ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

// Repeating the delivery of a message (#124) must not leave a second event or a second room.

const bot = "@bot:localhost";
const forbidden = () => Object.assign(new Error("M_FORBIDDEN"), { errcode: "M_FORBIDDEN", statusCode: 403 });
const notFound = () => Object.assign(new Error("M_UNKNOWN"), { errcode: "M_UNKNOWN", statusCode: 404 });
const noAnswer = () => new Error("Headers Timeout Error");

/** What the bridge library and the homeserver do, as far as sending a contact's message needs it. */
class FakeHomeserver {
  public readonly rooms = new Map<string, { creation: Record<string, unknown>; members: Set<string> }>();
  /** Event IDs by request path, like Synapse remembers transaction IDs. */
  public readonly events = new Map<string, string>();
  public readonly librarySends: string[] = [];
  /** What the next requests do instead of answering; the request itself is carried out for "lost". */
  public createOutcomes: ("lost" | "broken-off" | "slow" | "refused" | "down" | "unreachable")[] = [];
  /** Finishes the creation with the outcome "slow". */
  public finishCreation = () => {};
  /** Rooms the homeserver does not have any more. */
  public readonly deleted = new Set<string>();
  /** Paths of sends that are always refused. */
  public refused: RegExp | undefined;
  public joinsDown = false;
  public registeringDown = false;
  public joinIsCached = false;
  public sendOutcomes: ("lost" | "forbidden")[] = [];
  public joinedRoomsDown = false;
  /** What reading the state of a room throws instead of an answer. */
  public stateError: unknown;
  public stateReads = 0;
  /** A room whose state can never be read. */
  public brokenRoom: string | undefined;
  public uploads = 0;

  public roomService(): MatrixAppServiceRoomService {
    const intents = createDeferredIntentProvider(
      () => ({ getIntent: (userId = bot) => this.#intent(userId) }) as unknown as BridgeInstance
    );
    return new MatrixAppServiceRoomService({ intents, botMatrixUserId: bot });
  }

  #intent(userId: string) {
    return {
      userId,
      ensureRegistered: async () => {
        if (this.registeringDown) throw noAnswer();
      },
      // The library hides why a join failed. Its cache does not know rooms from before the last restart.
      join: async (roomId: string) => {
        if (!this.joinIsCached && (this.joinsDown || this.deleted.has(roomId))) throw new Error("Failed to join room");
      },
      invite: async (roomId: string) => {
        if (this.deleted.has(roomId)) throw notFound();
      },
      uploadContent: async () => `mxc://localhost/${++this.uploads}`,
      createRoom: async ({ options }: { options: { invite: string[]; creation_content: Record<string, unknown> } }) => {
        const outcome = this.createOutcomes.shift();
        if (outcome === "down") throw noAnswer();
        if (outcome === "unreachable") throw Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
        if (outcome === "refused") throw forbidden();
        const roomId = `!room-${this.rooms.size + 1}:localhost`;
        const invited = outcome === "broken-off" ? [] : options.invite;
        if (outcome === "slow") {
          this.finishCreation = () =>
            void this.rooms.set(roomId, { creation: options.creation_content, members: new Set([userId, ...invited]) });
          throw noAnswer();
        }
        this.rooms.set(roomId, { creation: options.creation_content, members: new Set([userId, ...invited]) });
        if (outcome !== undefined) throw noAnswer();
        return { room_id: roomId };
      },
      sendEvent: async (roomId: string) => {
        this.librarySends.push(roomId);
        if (this.joinsDown || this.deleted.has(roomId)) throw new Error("Failed to join room");
        if (this.refused !== undefined) throw forbidden();
        if (this.sendOutcomes.shift() === "forbidden") throw forbidden();
        return { event_id: "$library" };
      },
      botSdkIntent: {
        underlyingClient: {
          joinRoom: async (roomId: string) => {
            if (this.joinsDown) throw noAnswer();
            if (this.deleted.has(roomId)) throw notFound();
          },
          getJoinedRooms: async () => {
            if (this.joinedRoomsDown) throw noAnswer();
            return [...this.rooms.keys()];
          },
          getRoomStateEvent: async (roomId: string, type: string, key: string) => {
            this.stateReads++;
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- like the library
            if (this.stateError !== undefined) throw this.stateError;
            if (roomId === this.brokenRoom) {
              throw Object.assign(new Error("M_UNKNOWN"), { errcode: "M_UNKNOWN", statusCode: 500 });
            }
            const room = this.rooms.get(roomId)!;
            if (type === "m.room.create") return room.creation;
            if (type === "m.room.member" && room.members.has(key)) return { membership: "invite" };
            throw Object.assign(new Error("M_NOT_FOUND"), { errcode: "M_NOT_FOUND" });
          },
          doRequest: async (_method: string, path: string) => {
            const outcome = this.sendOutcomes.shift();
            if (outcome === "forbidden" || this.refused?.test(path) === true) throw forbidden();
            if ([...this.deleted].some((roomId) => path.includes(encodeURIComponent(roomId)))) throw forbidden();
            const eventId = this.events.get(path) ?? `$event-${this.events.size + 1}`;
            this.events.set(path, eventId);
            if (outcome === "lost") throw noAnswer();
            return { event_id: eventId };
          }
        }
      }
    };
  }

  public router(events = new InMemoryBridgeEventStore()): {
    router: ThreemaIncomingTextRouter;
    portals: InMemoryPortalStore;
  } {
    const portals = new InMemoryPortalStore();
    const router = new ThreemaIncomingTextRouter({
      events,
      matrixRooms: this.roomService(),
      portals,
      remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" })
    });
    return { router, portals };
  }
}

const text = {
  ownerMatrixUserId: "@alice:localhost",
  loginId: "alice",
  threemaMessageId: "4711",
  threemaConversationId: "contact-ECHOECHO",
  senderThreemaIdentity: "ECHOECHO",
  text: "hello"
};
const media = { type: "image" as const, mimeType: "image/png", bytes: Buffer.from("image") };

void test("a repeated send after a lost answer is the same request, so there is one event", async () => {
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.sendOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  const sent = await router.routeIncomingText(text);
  assert.equal(sent?.matrixEventId, "$event-1");
  assert.equal(hs.events.size, 1);
  assert.equal(hs.rooms.size, 1, "the room of the first attempt is used");
  assert.match([...hs.events.keys()][0]!, /\/send\/m\.room\.message\/threema-ECHOECHO-4711$/);
});

void test("other messages and senders get transaction IDs of their own, media too", async () => {
  const hs = new FakeHomeserver();
  const rooms = hs.roomService();
  const target = { roomId: "!r:localhost", ghostMatrixUserId: "@threema_echoecho:localhost" };
  await rooms.sendTextAsGhost({ ...target, text: "a", transactionId: "threema-ECHOECHO-1" });
  await rooms.sendTextAsGhost({ ...target, text: "a", transactionId: "threema-OTHER001-1" });
  await rooms.uploadAndSendMediaAsGhost({ ...target, media, transactionId: "threema-ECHOECHO-2" });
  await rooms.uploadAndSendMediaAsGhost({ ...target, media, transactionId: "threema-ECHOECHO-2" });
  assert.equal(hs.events.size, 3);
  assert.deepEqual(hs.librarySends, []);
  await rooms.sendTextAsGhost({ ...target, text: "a" });
  assert.equal(hs.librarySends.length, 1, "without an ID the library sends as before");
});

void test("a ghost that is not in its room any more joins again, and the same request is repeated", async () => {
  const hs = new FakeHomeserver();
  const rooms = hs.roomService();
  hs.sendOutcomes = ["forbidden"];
  const sent = await rooms.sendTextAsGhost({
    roomId: "!r:localhost",
    ghostMatrixUserId: "@threema_echoecho:localhost",
    text: "a",
    transactionId: "t"
  });
  assert.equal(sent.matrixEventId, "$event-1");
  assert.deepEqual(hs.librarySends, [], "the library would use a transaction ID of its own");
});

void test("a new contact gets one room, even if the answer to its creation is lost", async () => {
  const hs = new FakeHomeserver();
  const { router, portals } = hs.router();
  hs.createOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  hs.joinedRoomsDown = true;
  await assert.rejects(router.routeIncomingText(text), /Timeout/, "do not guess while the homeserver is away");
  hs.joinedRoomsDown = false;
  const sent = await router.routeIncomingText(text);
  assert.equal(hs.rooms.size, 1);
  assert.equal(sent?.portal.matrixRoomId, "!room-1:localhost");
  assert.equal((await portals.listPortalsForLogin("@alice:localhost", "alice")).length, 1);
});

void test("a room that the homeserver is still creating is waited for", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["slow"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(30_000);
  await assert.rejects(router.routeIncomingText(text), /may still be creating/);
  hs.finishCreation();
  const sent = await router.routeIncomingText(text);
  assert.equal(hs.rooms.size, 1);
  assert.equal(sent?.portal.matrixRoomId, "!room-1:localhost");
});

void test("a room is not created again because a proxy answers while it is looked for", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(3 * 60_000);
  for (const statusCode of [404, 502]) {
    hs.stateError = { statusCode }; // the library throws the response itself if it has no Matrix error code
    await assert.rejects(router.routeIncomingText(text), (err) => err === hs.stateError);
  }
  hs.stateError = undefined;
  assert.equal((await router.routeIncomingText(text))?.portal.matrixRoomId, "!room-1:localhost");
  assert.equal(hs.rooms.size, 1);
});

void test("a room is found even if the state of another one cannot be read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  hs.brokenRoom = "!broken:localhost";
  hs.rooms.set(hs.brokenRoom, { creation: {}, members: new Set() });
  const { router } = hs.router();
  hs.createOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(3 * 60_000);
  assert.equal((await router.routeIncomingText(text))?.portal.matrixRoomId, "!room-2:localhost");
  assert.equal(hs.rooms.size, 2);
});

void test("a room is not created again if the state of any room cannot be read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  const other = { creation: {}, members: new Set<string>() };
  hs.rooms.set("!other-1:localhost", other);
  hs.brokenRoom = "!broken:localhost";
  hs.rooms.set(hs.brokenRoom, other);
  hs.rooms.set("!other-2:localhost", other);
  const { router } = hs.router();
  hs.createOutcomes = ["down"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(3 * 60_000);
  await assert.rejects(router.routeIncomingText(text), /M_UNKNOWN/);
  assert.equal(hs.rooms.size, 3);
});

void test("a chat does not wait for ever for a room that can never be read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  hs.brokenRoom = "!broken:localhost";
  hs.rooms.set(hs.brokenRoom, { creation: {}, members: new Set() });
  const { router } = hs.router();
  hs.createOutcomes = ["down"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  const search = async (error: RegExp) => {
    await assert.rejects(router.routeIncomingText(text), error);
    t.mock.timers.tick(60_000);
  };
  t.mock.timers.tick(3 * 60_000);
  await search(/M_UNKNOWN/);
  hs.joinedRoomsDown = true;
  await search(/Timeout/);
  hs.joinedRoomsDown = false;
  await search(/M_UNKNOWN/); // the time starts again after an outage
  await search(/M_UNKNOWN/);
  assert.equal(hs.rooms.size, 1);
  assert.equal((await router.routeIncomingText(text))?.portal.matrixRoomId, "!room-2:localhost");
});

void test("a chat whose room cannot be looked up waits, and the other chats go on", async (t) => {
  const hs = new FakeHomeserver();
  const eventStore = new InMemoryBridgeEventStore();
  const { router } = hs.router(eventStore);
  const delivery = new ContactMessageDelivery({
    getIncomingText: () => router,
    eventStore,
    bridgeState: new InMemoryBridgeStateStore(),
    changes: { add: async () => {}, delete: async () => {}, list: async () => [] },
    logger: pino({ level: "silent" }),
    notifyOwner: async () => {},
    homeserver: new HomeserverWatch({ ask: () => Promise.resolve("ok"), logger: pino({ level: "silent" }) }),
    retryDelayMs: 5
  });
  const stored: BackfillMessage[] = [];
  const client = {
    waitForBacklogProcessed: async () => {},
    listBackfillCandidates: async () => ({ candidates: stored, complete: true }),
    fetchBackfillMessage: async (_tag: string, id: string) => ({
      status: "ok",
      message: stored.find(({ messageId }) => messageId === id)!
    })
  } as unknown as ThreemaBridgeClient;
  const login = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
  const stop = (await delivery.onSessionStarting(login as UserLogin))(client);
  t.after(stop);
  const receive = (contact: string, messageId: string) => {
    const message = {
      conversationTag: `contact-${contact}`,
      senderIdentity: contact,
      messageId,
      body: messageId,
      receivedAt: new Date()
    };
    stored.push(message);
    return delivery.deliver(login, message);
  };
  const isSent = (messageId: string) => [...hs.events.keys()].some((path) => path.endsWith(`-${messageId}`));

  const until = async (isDone: () => boolean) => {
    for (let i = 0; !isDone(); i++) {
      assert.ok(i < 1_000, "waited too long");
      await delay(1);
    }
  };

  hs.createOutcomes = ["lost"];
  hs.stateError = { statusCode: 404 };
  await receive("ECHOECHO", "1");
  await until(() => hs.rooms.size > 0);
  t.mock.method(Date, "now", () => performance.timeOrigin + performance.now() + 3 * 60_000);
  await receive("OTHER001", "2");
  await until(() => isSent("2"));
  const reads = hs.stateReads;
  await until(() => hs.stateReads >= reads + 5); // it is tried again and again
  assert.equal(isSent("1"), false);
  assert.equal(hs.rooms.size, 2, "one room for each contact");

  hs.stateError = undefined;
  await until(() => isSent("1"));
  assert.ok([...hs.events.keys()].some((path) => path.includes("room-1") && path.endsWith("-1")));
  assert.equal(hs.rooms.size, 2);
});

void test("a room that the homeserver does not know is created again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(3 * 60_000);
  hs.stateError = Object.assign(new Error("M_NOT_FOUND"), { errcode: "M_NOT_FOUND", statusCode: 404 });
  assert.equal((await router.routeIncomingText(text))?.portal.matrixRoomId, "!room-2:localhost");
});

void test("without a connection there is no room to wait for", async () => {
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["unreachable"];
  await assert.rejects(router.routeIncomingText(text), AggregateError);
  assert.ok(await router.routeIncomingText(text));
  assert.equal(hs.rooms.size, 1);
});

void test("a room that was not asked for is not waited for", async () => {
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.registeringDown = true;
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  hs.registeringDown = false;
  assert.ok(await router.routeIncomingText(text));
  assert.equal(hs.rooms.size, 1);
});

void test("a room whose creation broke off before the invitations is not used", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["broken-off", "refused"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  t.mock.timers.tick(2 * 60_000);
  await assert.rejects(router.routeIncomingText(text), /M_FORBIDDEN/);
  const sent = await router.routeIncomingText(text);
  assert.equal(sent?.portal.matrixRoomId, "!room-2:localhost");
});

void test("another contact never gets the room of a lost creation", async () => {
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  hs.createOutcomes = ["lost"];
  await assert.rejects(router.routeIncomingText(text), /Timeout/);
  const other = await router.routeIncomingText({
    ...text,
    threemaMessageId: "4712",
    threemaConversationId: "contact-OTHER001",
    senderThreemaIdentity: "OTHER001"
  });
  assert.equal(other?.portal.matrixRoomId, "!room-2:localhost");
  const ids = [...hs.rooms.values()].map(({ creation }) => creation[CREATION_ID_CONTENT_KEY]);
  assert.equal(new Set(ids).size, 2);
});

void test("a refused message does not create one more room with every attempt", async () => {
  for (const route of ["text", "media"] as const) {
    const hs = new FakeHomeserver();
    const { router, portals } = hs.router();
    await portals.createPortal({
      ownerMatrixUserId: "@alice:localhost",
      loginId: "alice",
      threemaConversationId: "contact-ECHOECHO",
      matrixRoomId: "!old:localhost",
      conversationType: "direct"
    });
    hs.rooms.set("!old:localhost", { creation: {}, members: new Set() });
    const { text: _text, ...base } = text;
    const uploads = { ...base, media };
    for (let i = 0; i < 5; i++) {
      hs.sendOutcomes = Array.from({ length: 4 }, () => "forbidden" as const);
      await assert.rejects(
        route === "text" ? router.routeIncomingText(text) : router.routeIncomingMedia(uploads),
        /M_FORBIDDEN/
      );
    }
    assert.equal(hs.rooms.size, 2, "one new room in place of the old one");
  }
});

void test("a portal room that was deleted on the homeserver is replaced", async () => {
  for (const cached of [true, false]) {
    const hs = new FakeHomeserver();
    const { router, portals } = hs.router();
    await router.routeIncomingText(text);
    hs.deleted.add("!room-1:localhost");
    // Without the cache, as after a restart, the join before the send already fails.
    if (cached) hs.joinIsCached = true;
    const next = { ...text, threemaMessageId: "4712" };

    hs.joinsDown = true;
    await assert.rejects(router.routeIncomingText(next), /Timeout/, "an outage does not mean that the room is gone");
    assert.equal(
      (await portals.listPortalsForLogin("@alice:localhost", "alice"))[0]!.matrixRoomId,
      "!room-1:localhost"
    );
    hs.joinsDown = false;

    const sent = await router.routeIncomingText(next);
    assert.equal(sent?.portal.matrixRoomId, "!room-2:localhost");
    // The new room was used, so it can be replaced like any other.
    hs.deleted.add("!room-2:localhost");
    const later = await router.routeIncomingText({ ...text, threemaMessageId: "4713" });
    assert.equal(later?.portal.matrixRoomId, "!room-3:localhost");
  }
});

void test("a message that is always refused replaces the room once, whatever arrives in between", async () => {
  const hs = new FakeHomeserver();
  const { router } = hs.router();
  await router.routeIncomingText(text);
  for (let i = 0; i < 5; i++) {
    hs.refused = /-refused$/;
    await assert.rejects(router.routeIncomingText({ ...text, threemaMessageId: "refused" }), /M_FORBIDDEN/);
    hs.refused = undefined;
    await router.routeIncomingText({ ...text, threemaMessageId: `good-${i}` });
  }
  assert.equal(hs.rooms.size, 2);
});

void test("the bridge can tell a refusal from a missing answer when it changes a group", async () => {
  const hs = new FakeHomeserver();
  const rooms = hs.roomService();
  const ghost = "@threema_echoecho:localhost";
  hs.rooms.set("!r:localhost", { creation: {}, members: new Set() });
  const hash = () => rooms.getRoomAvatarHash("!r:localhost", ghost);
  hs.stateError = Object.assign(new Error("M_NOT_FOUND"), { errcode: "M_NOT_FOUND", statusCode: 404 });
  assert.equal(await hash(), undefined);
  hs.stateError = noAnswer();
  await assert.rejects(hash(), /Timeout/);

  const join = () => rooms.inviteGhostToRoom("!r:localhost", ghost);
  hs.deleted.add("!r:localhost");
  await assert.rejects(join(), { errcode: "M_FORBIDDEN" });
  hs.joinsDown = true;
  await assert.rejects(join(), /Timeout/);
});
