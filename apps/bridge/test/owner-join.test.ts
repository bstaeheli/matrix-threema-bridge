import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AppServiceRegistration, Bridge } from "matrix-appservice-bridge";
import { createDeferredIntentProvider } from "../src/matrix/createDeferredIntentProvider.js";
import { DoublePuppetService } from "../src/matrix/DoublePuppet.js";
import { MatrixAppServiceRoomService } from "../src/matrix/MatrixAppServiceRuntime.js";
import { ThreemaIncomingTextRouter } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import { OwnEventQueue } from "../src/session/OwnEventQueue.js";

const BOT = "@bot:localhost";
const OWNER = "@alice:localhost";
type Membership = "join" | "invite" | "leave" | "ban";

/** A private room of a homeserver. Like Synapse, it tells which membership the current one replaced. */
class Room {
  public readonly bodies: string[] = [];
  readonly #members = new Map<string, { membership: Membership; previous?: Membership }>();
  readonly #transactions = new Map<string, string>();

  public membership(user: string): Membership | undefined {
    return this.#members.get(user)?.membership;
  }

  public set(user: string, membership: Membership): void {
    const previous = this.membership(user);
    this.#members.set(user, { membership, ...(previous !== undefined && { previous }) });
  }

  public memberEvent(user: string): object | undefined {
    const member = this.#members.get(user);
    if (member === undefined) return undefined;
    const { membership, previous } = member;
    return {
      content: { membership },
      unsigned: {
        age: 1,
        ...(previous !== undefined && { replaces_state: "$previous", prev_content: { membership: previous } })
      }
    };
  }

  public send(transaction: string, body: string): string {
    let eventId = this.#transactions.get(transaction);
    if (eventId === undefined) {
      eventId = `$${this.bodies.push(body)}`;
      this.#transactions.set(transaction, eventId);
    }
    return eventId;
  }
}

/** Real Matrix library, router, queue and double puppeting in front of a simulated homeserver. */
async function setup(options: { failedOwnerJoins?: number; ownerJoinMs?: number } = {}) {
  const rooms = new Map<string, Room>();
  const ownerJoins: number[] = [];
  const bridges: Bridge[] = [];
  let memberReads = 0;
  let failures = options.failedOwnerJoins ?? 0;
  const handle = async (req: http.IncomingMessage): Promise<[number, unknown]> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url!, "http://x");
    const user = url.searchParams.get("user_id") ?? BOT;
    const path = url.pathname.split("/").slice(4).map(decodeURIComponent);
    const body = (chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : {}) as Record<string, unknown>;
    const forbidden: [number, unknown] = [403, { errcode: "M_FORBIDDEN", error: "" }];
    if (path[0] === "register" || path[1] === "whoami") return [200, { user_id: user }];
    if (path[0] === "profile") return [200, { displayname: "x" }];
    if (path[0] === "createRoom") {
      const roomId = `!room${rooms.size}:localhost`;
      const room = new Room();
      room.set(user, "join");
      for (const invited of body["invite"] as string[]) room.set(invited, "invite");
      rooms.set(roomId, room);
      return [200, { room_id: roomId }];
    }
    const [roomId, action] = path[0] === "join" ? [path[1]!, "join"] : [path[1]!, path[2]!];
    const room = rooms.get(roomId);
    if (room === undefined) return [404, { errcode: "M_NOT_FOUND", error: "" }];
    if (action === "join") {
      if (user === OWNER) {
        if (options.ownerJoinMs !== undefined) await delay(options.ownerJoinMs);
        if (failures > 0) {
          failures--;
          ownerJoins.push(502);
          return [502, "proxy"];
        }
      }
      const allowed = ["join", "invite"].includes(room.membership(user) ?? "");
      if (user === OWNER) ownerJoins.push(allowed ? 200 : 403);
      if (!allowed) return forbidden;
      if (room.membership(user) === "invite") room.set(user, "join");
      return [200, { room_id: roomId }];
    }
    if (room.membership(user) !== "join") return forbidden;
    if (action === "invite") {
      const invited = body["user_id"] as string;
      if (room.membership(invited) === "ban") return forbidden;
      room.set(invited, "invite");
      return [200, {}];
    }
    if (action === "send") return [200, { event_id: room.send(`${user}|${path[4]}`, body["body"] as string) }];
    if (req.method === "GET" && path[3] === "m.room.member") {
      const event = room.memberEvent(path[4]!) as { content: unknown } | undefined;
      if (event === undefined) return [404, { errcode: "M_NOT_FOUND", error: "" }];
      if (url.searchParams.get("format") !== "event") return [200, event.content];
      memberReads++;
      return [200, event];
    }
    return req.method === "PUT" ? [200, { event_id: "$state" }] : [404, { errcode: "M_NOT_FOUND", error: "" }];
  };
  const server = http.createServer((req, res) => {
    void handle(req).then(([status, answer]) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const homeserverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const portals = new InMemoryPortalStore();
  const events = new InMemoryBridgeEventStore();
  const remoteUsers = new InMemoryRemoteUserStore({ homeserverDomain: "localhost" });

  /** One run of the bridge; the rooms and the database stay. */
  const startBridge = async () => {
    const registration = AppServiceRegistration.fromObject({
      id: "test",
      hs_token: "hs",
      as_token: "as",
      url: "http://localhost:1",
      sender_localpart: "bot",
      namespaces: { users: [{ exclusive: true, regex: "@threema_.*" }], rooms: [], aliases: [] }
    });
    const bridge = new Bridge({
      registration,
      homeserverUrl,
      domain: "localhost",
      disableStores: true,
      controller: { onEvent: () => {} }
    });
    bridges.push(bridge);
    await bridge.initialise();
    const intents = createDeferredIntentProvider(() => bridge);
    const logger = { warn() {}, error() {}, info() {}, debug() {} } as never;
    const doublePuppet = new DoublePuppetService({
      enabled: true,
      botUserId: BOT,
      asToken: "dp",
      homeserverUrl,
      state: new InMemoryBridgeStateStore(),
      logger,
      isFirstInvitation: (owner, roomId) => intents.getIntent(BOT).isFirstInvitation(roomId, owner)
    });
    const matrixRooms = new MatrixAppServiceRoomService({ intents, botMatrixUserId: BOT, doublePuppet });
    const router = new ThreemaIncomingTextRouter({ events, matrixRooms, portals, remoteUsers, doublePuppet, logger });
    const queue = new OwnEventQueue({ logger, notifyOwner: () => Promise.resolve(), retryDelayMs: 20 });
    const chat = { ownerMatrixUserId: OWNER, loginId: "login", threemaConversationId: "contact-ECHOECHO" };
    /** Resolves when the queue is done with the message. */
    return (id: string) =>
      new Promise<void>((done) => {
        queue.add(OWNER, async () => {
          await router.routeOwnMessage({ ...chat, threemaMessageId: id, body: id, createdAt: new Date() });
        });
        queue.add(OWNER, () => Promise.resolve(done()));
      });
  };
  return {
    startBridge,
    ownerJoins,
    room: () => rooms.values().next().value!,
    memberReads: () => memberReads,
    close: async () => {
      for (const bridge of bridges) await bridge.close();
      server.closeAllConnections();
      server.close();
    }
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 500, "condition not met in time");
    await delay(10);
  }
}

void test("own messages of a new chat arrive, without extra requests once the owner is in the room", async (t) => {
  const s = await setup();
  t.after(s.close);
  const own = await s.startBridge();
  await own("1");
  await until(() => s.room().membership(OWNER) === "join");
  const before = [s.memberReads(), s.ownerJoins.length];
  await own("2");
  assert.deepEqual(s.room().bodies, ["1", "2"]);
  assert.deepEqual([s.memberReads(), s.ownerJoins.length], before);
});

for (const [cause, options] of [
  ["fails with a 502", { failedOwnerJoins: 1 }],
  ["fails several times", { failedOwnerJoins: 4 }],
  ["is slow", { ownerJoinMs: 300 }]
] as const) {
  void test(`own messages of a new chat arrive in order if the automatic join ${cause}`, async (t) => {
    const s = await setup(options);
    t.after(s.close);
    const own = await s.startBridge();
    await Promise.all([own("1"), own("2"), own("3")]);
    assert.deepEqual(s.room().bodies, ["1", "2", "3"]);
  });
}

for (const membership of ["leave", "ban"] as const) {
  void test(`an owner with the membership "${membership}" is not pulled back in, also after a restart`, async (t) => {
    const s = await setup();
    t.after(s.close);
    const own = await s.startBridge();
    await own("1");
    await until(() => s.room().membership(OWNER) === "join");
    s.room().set(OWNER, membership);
    await own("2");
    // The first message after leaving invites the owner again (#51), so the next ones find an invitation.
    if (membership === "leave") await until(() => s.room().membership(OWNER) === "invite");
    await own("3");
    const ownAfterRestart = await s.startBridge();
    await ownAfterRestart("4");
    await delay(50);
    assert.equal(s.room().membership(OWNER), membership === "leave" ? "invite" : "ban");
    assert.deepEqual(s.room().bodies, ["1"]);
  });
}
