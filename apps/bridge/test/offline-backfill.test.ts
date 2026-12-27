import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { ThreemaIncomingTextRouter, type MatrixRoomService } from "../src/matrix/ThreemaIncomingTextRouter.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { dispatchIncomingThreemaMessage } from "../src/session/liveDispatch.js";
import { createOfflineBackfill } from "../src/startup/backfill.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type { BackfillFetchResult, BackfillMessage, ThreemaBridgeClient } from "../src/threema/ThreemaBridgeClient.js";

const MINUTE = 60_000;
const logger = pino({ level: "silent" });

function ago(ms: number): Date {
  return new Date(Date.now() - ms);
}

function message(id: string, receivedAt: Date, contact = "ECHOECHO"): BackfillMessage {
  return { conversationTag: `contact-${contact}`, senderIdentity: contact, messageId: id, body: id, receivedAt };
}

/**
 * One login's worker as the parent sees it: a message store plus the reactive observer, which
 * drops messages older than 10 s before its own start (GRACE_MS in the headless runtime).
 */
class FakeWorker {
  public readonly client: ThreemaBridgeClient;
  public listComplete = true;
  /** Results other than "ok", by message id. */
  public readonly fetchResults = new Map<string, BackfillFetchResult>();
  readonly #stored: BackfillMessage[];
  readonly #onIncomingMessage: (message: BackfillMessage) => void;
  readonly #backlog = Promise.withResolvers<void>();
  readonly #startedAt = Date.now();

  public constructor(stored: BackfillMessage[], onIncomingMessage: (message: BackfillMessage) => void) {
    this.#stored = stored;
    this.#onIncomingMessage = onIncomingMessage;
    this.#backlog.promise.catch(() => {});
    this.client = {
      hasIdentity: async () => true,
      loadExistingIdentity: async () => ({ profileDir: "/fake" }),
      waitForBacklogProcessed: () => this.#backlog.promise,
      listBackfillCandidates: async (sinceMs: number) => {
        const candidates = this.#stored
          .filter((m) => m.receivedAt.getTime() > sinceMs)
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
        await delay(1); // IPC round trip
        return { candidates, complete: this.listComplete };
      },
      fetchBackfillMessage: async (_tag: string, messageId: string): Promise<BackfillFetchResult> => {
        const found = this.#stored.find((m) => m.messageId === messageId)!;
        return this.fetchResults.get(messageId) ?? { status: "ok", message: found };
      },
      disconnect: async () => this.die()
    } as unknown as ThreemaBridgeClient;
  }

  /** A reflected message is stored; the observer sees the addition. */
  public deliver(...messages: BackfillMessage[]): void {
    for (const m of messages) {
      this.#stored.push(m);
      if (m.receivedAt.getTime() >= this.#startedAt - 10_000) this.#onIncomingMessage(m);
    }
  }

  public backlogProcessed(): void {
    this.#backlog.resolve();
  }

  public die(): void {
    this.#backlog.reject(new Error("worker gone"));
  }
}

interface SentText {
  readonly roomId: string;
  readonly text: string;
  readonly inReplyToEventId?: string;
}

class Harness {
  public readonly logins = new InMemoryUserLoginStore({ profileRoot: "profiles" });
  public readonly state = new InMemoryBridgeStateStore();
  public readonly sent: SentText[] = [];
  /** Texts whose Matrix send fails. */
  public readonly failing = new Set<string>();
  public readonly workers = new Map<string, FakeWorker>();
  /** Each login's Threema profile database; survives worker and bridge restarts. */
  readonly #profiles = new Map<string, BackfillMessage[]>();
  /** Homeserver round trip: leaves the check-then-send window open. */
  public sendMs = 2;
  #clock: (() => Date) | undefined;
  public readonly events = new InMemoryBridgeEventStore({ now: () => this.#clock?.() ?? new Date() });

  public async addLogin(name: string, lastBridgedAt?: Date): Promise<void> {
    const ownerMatrixUserId = `@${name}:localhost`;
    await this.logins.createUserLogin({ ownerMatrixUserId, loginId: name });
    await this.logins.updateUserLoginStatus(name, "paired");
    if (lastBridgedAt === undefined) return;
    this.#clock = () => lastBridgedAt;
    await this.events.recordEvent({
      ownerMatrixUserId,
      loginId: name,
      direction: "threema-to-matrix",
      matrixEventId: `$previous-${name}`,
      threemaMessageId: `previous-${name}`
    });
    this.#clock = undefined;
  }

  /** Start a bridge process on top of the persisted stores. */
  public async startBridge(backlogTimeoutMs = 5_000): Promise<BridgeSessionManager> {
    let roomCount = 0;
    const matrixRooms = new Proxy(
      {
        ensureDirectRoom: async () => `!room-${++roomCount}:localhost`,
        sendTextAsGhost: async ({ roomId, text, inReplyToEventId }: SentText) => {
          await delay(this.sendMs);
          if (this.failing.has(text)) throw new Error("homeserver unavailable");
          this.sent.push({ roomId, text, inReplyToEventId });
          return { matrixEventId: `$${this.sent.length}` };
        }
      } as unknown as MatrixRoomService,
      { get: (target, key) => (target as unknown as Record<PropertyKey, unknown>)[key] ?? (async () => undefined) }
    );
    const incomingText = new ThreemaIncomingTextRouter({
      portals: new InMemoryPortalStore(),
      remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" }),
      matrixRooms,
      events: this.events
    });
    const manager: BridgeSessionManager = new BridgeSessionManager({
      logins: this.logins,
      clientFactory: ({ ownerMatrixUserId, loginId }) => {
        const stored = this.#profiles.get(loginId) ?? [];
        this.#profiles.set(loginId, stored);
        const worker = new FakeWorker(stored, (m) => {
          void dispatchIncomingThreemaMessage({ incomingText, ownerMatrixUserId, loginId, message: m }).catch(() => {});
        });
        this.workers.set(loginId, worker);
        return worker.client;
      },
      onSessionStarting: createOfflineBackfill({
        getIncomingText: () => incomingText,
        eventStore: this.events,
        bridgeState: this.state,
        logger,
        backlogTimeoutMs
      })
    });
    await manager.startStoredSessions();
    return manager;
  }

  public async anchor(name: string): Promise<string | undefined> {
    return await this.state.get(`@${name}:localhost`, name, "offline_backfill_since");
  }

  public texts(): string[] {
    return this.sent.map((s) => s.text);
  }
}

void test("bridges a backlog delivered after worker ready exactly once, in order", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();

  await delay(20); // worker is ready, the phone's backlog is still on its way
  const alice = h.workers.get("alice")!;
  const reply = { ...message("m2", ago(20 * MINUTE)), quotedMessageId: "m1" };
  alice.deliver(message("m1", ago(30 * MINUTE)), reply, message("other", ago(5000), "OTHER001"));
  alice.backlogProcessed();
  await delay(50);

  assert.deepEqual(h.texts().sort(), ["m1", "m2", "other"]);
  assert.ok(h.texts().indexOf("m1") < h.texts().indexOf("m2"));
  assert.equal(new Set(h.sent.map((s) => s.roomId)).size, 2, "one room per conversation");
  assert.ok(h.sent.find((s) => s.text === "m2")?.inReplyToEventId, "a backfilled reply keeps its quote");
});

void test("a newer live message bridged before the backfill does not hide older missed ones", async () => {
  for (const lastBridgedAt of [ago(60 * MINUTE), undefined]) {
    const h = new Harness();
    await h.addLogin("alice", lastBridgedAt);
    await h.startBridge();

    const alice = h.workers.get("alice")!;
    alice.deliver(message("live", new Date()));
    await delay(20);
    assert.deepEqual(h.texts(), ["live"], "live traffic does not wait for the backfill");
    alice.deliver(message("missed", ago(30 * MINUTE)));
    alice.backlogProcessed();
    await delay(50);

    assert.deepEqual(h.texts(), ["live", "missed"]);
  }
});

void test("observer and backfill racing on the same message send it once", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();

  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  alice.deliver(message("contested", ago(1000)));
  await delay(50);

  assert.deepEqual(h.texts(), ["contested"]);
});

void test("backfill recovers a message received just before the last bridged one was recorded", async () => {
  const h = new Harness();
  const lastBridgedAt = ago(60 * MINUTE);
  await h.addLogin("alice", lastBridgedAt);
  await h.startBridge();

  const alice = h.workers.get("alice")!;
  alice.deliver(message("cut-off", new Date(lastBridgedAt.getTime() - 2000)));
  alice.backlogProcessed();
  await delay(50);

  assert.deepEqual(h.texts(), ["cut-off"]);
});

void test("without a signal the backfill runs after the timeout, and again once the backlog arrives late", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(30);

  const alice = h.workers.get("alice")!;
  alice.deliver(message("early", ago(30 * MINUTE)));
  await delay(80);
  assert.deepEqual(h.texts(), ["early"]);

  alice.deliver(message("live", new Date()), message("late", ago(20 * MINUTE)));
  alice.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["early", "live", "late"]);
});

void test("a slow login does not delay another login", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.addLogin("bob", ago(60 * MINUTE));
  await h.startBridge();

  const bob = h.workers.get("bob")!;
  bob.deliver(message("for-bob", ago(30 * MINUTE)));
  bob.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["for-bob"]);

  const alice = h.workers.get("alice")!;
  alice.deliver(message("for-alice", ago(30 * MINUTE)));
  alice.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["for-bob", "for-alice"]);
});

void test("a worker reconnect backfills what arrived while the worker was down", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(20);

  await manager.reconnectSession("@alice:localhost", "alice");
  const alice = h.workers.get("alice")!;
  alice.deliver(message("during-downtime", ago(30_000)));
  alice.backlogProcessed();
  await delay(50);

  assert.deepEqual(h.texts(), ["during-downtime"]);
});

void test("an unfinished or failed backfill keeps its anchor for the next start", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));

  // First start: a live message advances the event log, then the worker dies before the backlog.
  await h.startBridge();
  h.workers.get("alice")!.deliver(message("live", new Date()));
  await delay(20);
  h.workers.get("alice")!.die();
  await delay(20);

  // Second start: the backlog arrives, but one message cannot be sent.
  h.failing.add("flaky");
  await h.startBridge();
  h.workers.get("alice")!.deliver(message("missed", ago(30 * MINUTE)), message("flaky", ago(20 * MINUTE)));
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["live", "missed"]);

  // Third start: only the failed message is still outstanding.
  h.failing.clear();
  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["live", "missed", "flaky"]);
});

void test("a long backlog is bridged completely, and one failing message does not hold up the rest", async () => {
  const h = new Harness();
  h.sendMs = 0;
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const alice = h.workers.get("alice")!;
  const busy = Array.from({ length: 600 }, (_, i) => message(`busy-${i}`, ago(30 * MINUTE - i), "BUSY0001"));
  h.failing.add("busy-0");
  alice.deliver(...busy, message("quiet", ago(20 * MINUTE)));
  alice.backlogProcessed();
  for (let i = 0; i < 200 && h.texts().length < 600; i++) await delay(20);
  await delay(50);

  assert.equal(new Set(h.texts()).size, 600);
  assert.ok(h.texts().includes("quiet"));
  assert.equal(await h.anchor("alice"), String(busy[0]!.receivedAt.getTime() - 1), "only the failed one is left");
});

void test("a message the worker cannot fetch now is retried at the next start", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const photo = message("photo", ago(30 * MINUTE));
  h.workers.get("alice")!.fetchResults.set("photo", { status: "failed", reason: "media could not be downloaded" });
  h.workers.get("alice")!.deliver(photo, message("text", ago(20 * MINUTE)));
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["text"]);

  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["text", "photo"]);
  assert.equal(await h.anchor("alice"), undefined);
});

void test("media that is gone for good is replaced by one notice and does not pin the anchor", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const alice = h.workers.get("alice")!;
  const photo = message("photo", ago(30 * MINUTE));
  alice.fetchResults.set("photo", {
    status: "media-gone",
    mediaType: "image",
    message: { ...photo, body: "my caption" }
  });
  alice.deliver(photo);
  alice.backlogProcessed();
  await delay(50);

  assert.deepEqual(h.texts(), ["[Media unavailable: this image is no longer on the Threema server]\nmy caption"]);
  assert.ok(await h.events.hasEventForThreemaMessage("@alice:localhost", "alice", "photo"));
  assert.equal(await h.anchor("alice"), undefined);
});

void test("an incomplete list keeps the anchor", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const pinned = await h.anchor("alice");
  h.workers.get("alice")!.listComplete = false;
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.ok(pinned);
  assert.equal(await h.anchor("alice"), pinned);
});

void test("a replaced session's backfill leaves the anchor to the new session", async () => {
  for (const restart of ["reconnectSession", "startSession"] as const) {
    const h = new Harness();
    h.sendMs = 30;
    await h.addLogin("alice", ago(60 * MINUTE));
    const manager = await h.startBridge();
    const old = h.workers.get("alice")!;
    old.deliver(message("m1", ago(30 * MINUTE)));
    old.backlogProcessed();
    await delay(15); // m1 is being sent
    if (restart === "startSession") old.client.waitForBacklogProcessed = () => new Promise(() => {});
    await manager[restart]("@alice:localhost", "alice");
    await delay(80);

    assert.deepEqual(h.texts(), ["m1"]);
    assert.ok(await h.anchor("alice"), `${restart}: the new session has not backfilled yet`);
  }
});

void test("stopping waits for the message being sent and starts no other, so none is sent twice", async () => {
  const h = new Harness();
  h.sendMs = 30;
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge();
  h.workers.get("alice")!.deliver(message("m1", ago(30 * MINUTE)), message("m2", ago(20 * MINUTE)));
  h.workers.get("alice")!.backlogProcessed();
  await delay(15); // m1 is being sent
  await manager.stopAllSessions();

  assert.ok(
    await h.events.hasEventForThreemaMessage("@alice:localhost", "alice", "m1"),
    "recorded before stop returns"
  );
  await delay(80);
  assert.deepEqual(h.texts(), ["m1"]);

  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(100);
  assert.deepEqual(h.texts(), ["m1", "m2"]);
});

void test("an interrupted backfill covers the same time as an uninterrupted one after a long downtime", async () => {
  const day = 24 * 60 * MINUTE;
  const h = new Harness();
  await h.addLogin("alice", ago(10 * day));
  await h.startBridge();
  h.workers.get("alice")!.deliver(message("old", ago(9 * day)));
  h.workers.get("alice")!.die();
  await delay(20);

  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["old"]);
});
