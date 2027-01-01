import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import {
  ThreemaIncomingTextRouter,
  type MatrixRoomService,
  type OwnerPuppetService
} from "../src/matrix/ThreemaIncomingTextRouter.js";
import { BridgeSessionManager } from "../src/session/BridgeSessionManager.js";
import { HomeserverRefusedError, HomeserverUnavailableError } from "../src/matrix/homeserverErrors.js";
import { HomeserverWatch, type HomeserverAnswer } from "../src/matrix/HomeserverWatch.js";
import { ContactMessageDelivery, type IncomingContactChange } from "../src/session/ContactMessageDelivery.js";
import { InMemoryBridgeStateStore } from "../src/storage/bridge-state.js";
import { InMemoryBridgeEventStore } from "../src/storage/events.js";
import type { ContactChange } from "../src/storage/SqlContactChangeStore.js";
import { InMemoryUserLoginStore } from "../src/storage/InMemoryUserLoginStore.js";
import { InMemoryPortalStore } from "../src/storage/portals.js";
import { InMemoryReactionStore } from "../src/storage/reactions.js";
import { InMemoryRemoteUserStore } from "../src/storage/remote-users.js";
import type {
  BackfillFetchResult,
  BackfillMessage,
  IncomingThreemaOwnMessageEvent,
  ThreemaBridgeClient
} from "../src/threema/ThreemaBridgeClient.js";

const MINUTE = 60_000;
const logged: string[] = [];
const logger = pino({ level: "warn" }, { write: (line: string) => void logged.push(line) });

function ago(ms: number): Date {
  return new Date(Date.now() - ms);
}

function message(id: string, receivedAt: Date, contact = "ECHOECHO"): BackfillMessage {
  return { conversationTag: `contact-${contact}`, senderIdentity: contact, messageId: id, body: id, receivedAt };
}

/** Written by the owner in the Threema app. */
function own(id: string, sentAt: Date, createdAt = sentAt): IncomingThreemaOwnMessageEvent & BackfillMessage {
  return { ...message(id, sentAt), own: { createdAt } };
}

/**
 * One login's worker as the parent sees it: a message store plus the reactive observer, which
 * drops messages of contacts older than 10 s before its own start (GRACE_MS in the headless runtime).
 */
class FakeWorker {
  public readonly client: ThreemaBridgeClient;
  public listComplete = true;
  /** Results other than "ok", by message id. */
  public readonly fetchResults = new Map<string, BackfillFetchResult>();
  /** Conversations reported as read to Threema. */
  public readonly read: string[] = [];
  public readonly fetched: string[] = [];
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
          .filter((m) => Math.max(m.receivedAt.getTime(), m.own?.createdAt.getTime() ?? 0) > sinceMs)
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
        await delay(1); // IPC round trip
        return { candidates, complete: this.listComplete };
      },
      fetchBackfillMessage: async (_tag: string, messageId: string): Promise<BackfillFetchResult> => {
        this.fetched.push(messageId);
        const found = this.#stored.find((m) => m.messageId === messageId)!;
        return this.fetchResults.get(messageId) ?? { status: "ok", message: found };
      },
      markRead: async ({ conversationId }: { conversationId: string }) => void this.read.push(conversationId),
      disconnect: async () => this.die()
    } as unknown as ThreemaBridgeClient;
  }

  /** A reflected message is stored; the observer sees the addition. */
  public deliver(...messages: BackfillMessage[]): void {
    for (const m of messages) {
      this.#stored.push(m);
      if (m.own !== undefined || m.receivedAt.getTime() >= this.#startedAt - 10_000) this.#onIncomingMessage(m);
    }
  }

  /** A message whose file is still being downloaded. */
  public deliverSlow(m: BackfillMessage): void {
    this.fetchResults.set(m.messageId, { status: "downloading" });
    this.#stored.push(m);
    this.#onIncomingMessage({ ...m, body: undefined, mediaPending: true });
  }

  /** Its download is over, and the observer delivers it. */
  public finishDownload(m: BackfillMessage): void {
    this.fetchResults.delete(m.messageId);
    this.#onIncomingMessage(m);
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
  /** The table of the changes that are not in Matrix yet. */
  public readonly changes: ContactChange[] = [];
  public readonly portals = new InMemoryPortalStore();
  readonly #reactions = new InMemoryReactionStore();
  /** Reactions by transaction ID, as the homeserver remembers them. */
  readonly #transactions = new Map<string, string>();
  /** The answer to the next change is lost, but it is carried out. */
  public loseAnswer = false;
  /** All attempts to bring a change to Matrix. */
  public changesTried = 0;
  public readonly sent: SentText[] = [];
  /** Double puppeting is on. */
  public puppeting = true;
  /** What was sent as the owner. */
  public readonly asOwner: string[] = [];
  /** Messages that the owner wrote in Matrix, by event ID. */
  public readonly fromMatrix = new Map<string, Record<string, unknown>>();
  /** Everything that arrived in Matrix, in this order. */
  public readonly inMatrix: string[] = [];
  /** Texts the homeserver refuses. */
  public readonly failing = new Set<string>();
  /** Texts whose send breaks off without an answer. */
  public readonly unanswered = new Set<string>();
  /** The homeserver does not answer at all. */
  public down = false;
  /** Texts for which it reports an internal error, with a Matrix error code. */
  public readonly broken = new Set<string>();
  /** It answers every send with 429. */
  public limited = false;
  public onNoAnswer?: () => void;
  /** The answer to the question whether it is there. */
  public answer = (): HomeserverAnswer => (this.down ? "none" : "ok");
  /** Number of these questions. */
  public asked = 0;
  public homeserver!: HomeserverWatch;
  public readonly notices: string[] = [];
  /** Number of attempts to send, including those not over yet. */
  public started = 0;
  /** Texts in the order of the attempts to send them. */
  public readonly tried: string[] = [];
  public readonly workers = new Map<string, FakeWorker>();
  /** Each login's Threema profile database; survives worker and bridge restarts. */
  readonly #profiles = new Map<string, BackfillMessage[]>();
  /** Homeserver round trip: leaves the check-then-send window open. */
  public sendMs = 2;
  public clock: (() => Date) | undefined;
  public logger = logger;
  public readonly events = new InMemoryBridgeEventStore({ now: () => this.clock?.() ?? new Date() });
  public delivery!: ContactMessageDelivery;
  public incomingText!: ThreemaIncomingTextRouter;
  public stop!: () => Promise<void>;
  public beforeStart?: (worker: FakeWorker) => void;

  public async addLogin(name: string, lastBridgedAt?: Date): Promise<void> {
    const ownerMatrixUserId = `@${name}:localhost`;
    await this.logins.createUserLogin({ ownerMatrixUserId, loginId: name });
    await this.logins.updateUserLoginStatus(name, "paired");
    if (lastBridgedAt === undefined) return;
    this.clock = () => lastBridgedAt;
    await this.events.recordEvent({
      ownerMatrixUserId,
      loginId: name,
      direction: "threema-to-matrix",
      matrixEventId: `$previous-${name}`,
      threemaMessageId: `previous-${name}`
    });
    this.clock = undefined;
  }

  /** Start a bridge process on top of the persisted stores. */
  public async startBridge(backlogTimeoutMs = 5_000, retryDelayMs = 5_000): Promise<BridgeSessionManager> {
    let roomCount = 0;
    /** Carries out a change, unless the homeserver is away or refuses it. */
    const change = async (text: string) => {
      this.changesTried++;
      await delay(this.sendMs);
      if (this.down || this.unanswered.has(text)) throw new Error("connect ECONNREFUSED");
      if (this.broken.has(text)) {
        throw Object.assign(new Error("M_UNKNOWN"), { errcode: "M_UNKNOWN", statusCode: 500 });
      }
      if (this.failing.has(text)) {
        throw Object.assign(new Error("M_FORBIDDEN"), { errcode: "M_FORBIDDEN", statusCode: 403 });
      }
      this.inMatrix.push(text);
      const { loseAnswer } = this;
      this.loseAnswer = false;
      if (loseAnswer) throw new Error("Headers Timeout Error");
    };
    const sendText = async ({ roomId, text, inReplyToEventId }: SentText) => {
      this.started++;
      await delay(this.sendMs);
      this.tried.push(text);
      if (this.down || this.unanswered.has(text)) {
        this.onNoAnswer?.();
        throw new Error("connect ECONNREFUSED");
      }
      if (this.broken.has(text)) {
        throw Object.assign(new Error("M_UNKNOWN"), { errcode: "M_UNKNOWN", statusCode: 500 });
      }
      if (this.limited) {
        throw Object.assign(new Error("M_LIMIT_EXCEEDED"), { errcode: "M_LIMIT_EXCEEDED", statusCode: 429 });
      }
      if (this.failing.has(text)) {
        throw Object.assign(new Error("M_TOO_LARGE"), { errcode: "M_TOO_LARGE", statusCode: 413 });
      }
      this.sent.push({ roomId, text, inReplyToEventId });
      this.inMatrix.push(text);
      return { matrixEventId: `$${this.sent.length}` };
    };
    const matrixRooms = new Proxy(
      {
        ensureDirectRoom: async () => `!room-${++roomCount}:localhost`,
        sendTextAsGhost: sendText,
        sendReactionAsGhost: async (reaction: { targetEventId: string; emoji: string; transactionId: string }) => {
          const { targetEventId, emoji, transactionId } = reaction;
          const known = this.#transactions.get(transactionId);
          if (known !== undefined && !this.down) return { matrixEventId: known };
          const matrixEventId = this.#transactions.size === 0 ? "$reaction" : `$reaction${this.#transactions.size + 1}`;
          if (!this.down) this.#transactions.set(transactionId, matrixEventId);
          await change(`${emoji} to ${targetEventId}`);
          return { matrixEventId };
        },
        editTextAsGhost: async ({ targetEventId, newText }: { targetEventId: string; newText: string }) =>
          await change(`${newText} for ${targetEventId}`),
        getEditsAsGhost: async ({ eventId }: { eventId: string }) => {
          if (this.down || this.unanswered.has("edits")) throw new Error("connect ECONNREFUSED");
          if (this.broken.has("edits")) {
            throw Object.assign(new Error("M_UNKNOWN"), { errcode: "M_UNKNOWN", statusCode: 500 });
          }
          return this.inMatrix.some((x) => x.endsWith(` for ${eventId}`)) ? ["$edit"] : [];
        },
        redactEventAsGhost: async ({ eventId }: { eventId: string }) => await change(`redacted ${eventId}`)
      } as unknown as MatrixRoomService,
      { get: (target, key) => (target as unknown as Record<PropertyKey, unknown>)[key] ?? (async () => undefined) }
    );
    const incomingText = new ThreemaIncomingTextRouter({
      portals: this.portals,
      remoteUsers: new InMemoryRemoteUserStore({ homeserverDomain: "localhost" }),
      matrixRooms,
      events: this.events,
      reactions: this.#reactions,
      redactionRetryDelayMs: 1,
      logger: this.logger,
      doublePuppet: {
        isEnabled: () => this.puppeting,
        // The errors of DoublePuppetService
        sendMessageAsOwner: async (_owner: string, roomId: string, options: Omit<SentText, "roomId">) => {
          const sent = await sendText({ ...options, roomId }).catch(
            (err: { statusCode?: number; errcode?: string }) => {
              if (err.statusCode === 413) throw new HomeserverRefusedError(413, err.errcode);
              throw new HomeserverUnavailableError("fetch failed", undefined, err.statusCode);
            }
          );
          this.asOwner.push(options.text);
          return sent;
        },
        sendMediaAsOwner: async (_owner: string, roomId: string, { fileName = "" }: { fileName?: string }) => {
          this.asOwner.push(fileName);
          return await sendText({ roomId, text: fileName });
        },
        getMessageContent: async (_owner: string, _roomId: string, eventId: string) => {
          if (this.down) throw new HomeserverUnavailableError("fetch failed");
          return this.fromMatrix.get(eventId);
        }
      } as unknown as OwnerPuppetService
    });
    this.incomingText = incomingText;
    this.homeserver = new HomeserverWatch({
      ask: () => {
        this.asked++;
        return Promise.resolve(this.answer());
      },
      logger: this.logger,
      intervalMs: 5
    });
    const delivery = new ContactMessageDelivery({
      getIncomingText: () => incomingText,
      eventStore: this.events,
      bridgeState: this.state,
      changes: {
        add: async (change) => void this.changes.push(change),
        delete: async (changeId) => {
          const index = this.changes.findIndex((change) => change.changeId === changeId);
          if (index !== -1) this.changes.splice(index, 1);
        },
        list: async () => this.changes.map((c) => ({ ...c, edit: undefined }))
      },
      logger: this.logger,
      sendsOwnMessages: this.puppeting,
      notifyOwner: async (_owner, body) => void this.notices.push(body),
      homeserver: this.homeserver,
      backlogTimeoutMs,
      retryDelayMs
    });
    this.delivery = delivery;
    this.stop = async () => await manager.stopAllSessions();
    const manager: BridgeSessionManager = new BridgeSessionManager({
      logins: this.logins,
      clientFactory: ({ ownerMatrixUserId, loginId }) => {
        const stored = this.#profiles.get(loginId) ?? [];
        this.#profiles.set(loginId, stored);
        const worker = new FakeWorker(stored, (m) => {
          void delivery.deliver({ ownerMatrixUserId, loginId }, m);
        });
        this.workers.set(loginId, worker);
        this.beforeStart?.(worker);
        return worker.client;
      },
      onSessionStarting: (login) => delivery.onSessionStarting(login)
    });
    await manager.startStoredSessions();
    return manager;
  }

  public async anchor(name: string): Promise<string | undefined> {
    return await this.state.get(`@${name}:localhost`, name, "offline_backfill_since");
  }

  /** One login whose backfill at the start is complete. */
  public static async running(retryDelayMs = 20): Promise<{ h: Harness; alice: FakeWorker }> {
    const h = new Harness();
    await h.addLogin("alice", ago(60 * MINUTE));
    const alice = await h.restart(retryDelayMs);
    await until(async () => (await h.anchor("alice")) === undefined, "backfill complete");
    return { h, alice };
  }

  /** A new bridge process, up to the end of its backfill. */
  public async restart(retryDelayMs = 20): Promise<FakeWorker> {
    await this.startBridge(5_000, retryDelayMs);
    const alice = this.workers.get("alice")!;
    alice.backlogProcessed();
    await delay(30);
    return alice;
  }

  /** A read receipt from the owner; the router passes it on unless it is held. */
  public readInMatrix(worker: FakeWorker, contact = "ECHOECHO"): void {
    const conversationId = `contact-${contact}`;
    if (!this.delivery.holdReadReceipt({ ownerMatrixUserId: "@alice:localhost", loginId: "alice" }, conversationId)) {
      worker.read.push(conversationId);
    }
  }

  public removeFromThreema(login: string, messageId: string): void {
    const stored = this.#profiles.get(login)!;
    stored.splice(
      stored.findIndex((m) => m.messageId === messageId),
      1
    );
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
  await until(() => h.texts().length >= 3, "all sent");
  await delay(10);

  assert.deepEqual(h.texts().sort(), ["m1", "m2", "other"]);
  assert.ok(h.texts().indexOf("m1") < h.texts().indexOf("m2"));
  assert.equal(new Set(h.sent.map((s) => s.roomId)).size, 2, "one room per conversation");
  assert.ok(h.sent.find((s) => s.text === "m2")?.inReplyToEventId, "a backfilled reply keeps its quote");
});

void test("a newer live message does not hide older missed ones, and comes after them", async () => {
  for (const lastBridgedAt of [ago(60 * MINUTE), undefined]) {
    const h = new Harness();
    await h.addLogin("alice", lastBridgedAt);
    await h.startBridge();

    const alice = h.workers.get("alice")!;
    alice.deliver(message("live", new Date()));
    await delay(20);
    assert.deepEqual(h.texts(), [], "live messages wait for the backfill");
    alice.deliver(message("missed", ago(30 * MINUTE)));
    alice.backlogProcessed();
    await delay(50);

    assert.deepEqual(h.texts(), ["missed", "live"]);
  }
});

void test("after a start, new messages do not overtake the ones received before", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const alice = h.workers.get("alice")!;
  alice.deliver(message("old1", ago(30 * MINUTE)), message("old2", ago(20 * MINUTE)));
  alice.deliver(message("just before the start", ago(5_000)), message("new", ago(0)));
  alice.backlogProcessed();
  await until(() => h.started > 0, "first pass is sending");
  alice.deliver(message("during the first pass", new Date()));
  await until(() => h.texts().length === 5, "all sent");
  assert.deepEqual(h.texts(), ["old1", "old2", "just before the start", "new", "during the first pass"]);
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
  assert.deepEqual(h.texts(), ["early", "late", "live"]);
});

void test("while the backlog is not reported, new messages share a pass", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  let passes = 0;
  h.beforeStart = ({ client }) => {
    const list = client.listBackfillCandidates!.bind(client);
    client.listBackfillCandidates = async (since) => {
      passes++;
      return await list(since);
    };
  };
  await h.startBridge(20, 300);
  await until(() => passes === 1, "first pass");
  const texts = Array.from({ length: 8 }, (_, i) => `live${i}`);
  for (const text of texts) {
    h.workers.get("alice")!.deliver(message(text, new Date()));
    await delay(10);
  }
  await until(() => h.texts().length === texts.length, "all sent");
  assert.deepEqual(h.texts(), texts);
  assert.equal(passes, 2);
  await h.stop();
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
  await until(() => h.texts().length > 0, "backfilled");

  assert.deepEqual(h.texts(), ["during-downtime"]);
});

void test("an unfinished or failed backfill keeps its anchor for the next start", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));

  // First start: a live message arrives, then the worker dies before the backlog.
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
  assert.deepEqual(h.texts(), ["missed", "live"]);

  // Third start: only the failed message is still outstanding.
  h.failing.clear();
  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await delay(50);
  assert.deepEqual(h.texts(), ["missed", "live", "flaky"]);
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
  await until(() => h.texts().length === 1, "text sent");
  assert.deepEqual(h.texts(), ["text"]);

  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  assert.deepEqual(h.texts(), ["text", "photo"]);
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

void test("a file that takes long to download arrives late, and nothing else waits for it", async () => {
  const { h, alice } = await Harness.running(200);
  const video = message("video", new Date());
  alice.deliverSlow(video);
  h.readInMatrix(alice);
  h.readInMatrix(alice, "OTHER001");
  assert.deepEqual(alice.read, ["contact-OTHER001"], "the owner has not seen the video yet");
  alice.deliver(message("text", new Date()));
  await delay(20);
  assert.deepEqual(h.texts(), ["text"]);
  assert.equal(await h.anchor("alice"), String(video.receivedAt.getTime() - 1));

  alice.finishDownload(video);
  await until(() => h.texts().length === 2, "video");
  await delay(5);
  assert.deepEqual(h.texts(), ["text", "video"]);
  assert.deepEqual([h.notices, alice.read], [[], ["contact-OTHER001"]], "the receipt was not about the video");
  h.readInMatrix(alice);
  assert.equal(alice.read.length, 2, "nothing is missing any more");
  assert.equal(await h.anchor("alice"), undefined);
});

void test("a file that comes during an outage of the homeserver is not overtaken after it", async () => {
  const { h, alice } = await Harness.running(100);
  const video = message("video", new Date(Date.now() - 1));
  alice.deliverSlow(video);
  h.down = true;
  alice.finishDownload(video);
  await until(() => h.tried.length > 0, "first attempt");
  await delay(5);
  h.down = false;
  alice.deliver(message("text", new Date()));
  await until(() => h.texts().length === 2, "both");
  assert.deepEqual(h.texts(), ["video", "text"]);
});

void test("later messages do not wait for the upload of a late file either", async () => {
  const { h, alice } = await Harness.running(1_000);
  const video = message("video", new Date());
  alice.deliverSlow(video);
  h.sendMs = 100;
  alice.finishDownload(video);
  alice.deliver(message("text", new Date()));
  await until(() => h.texts().length > 0, "first of both");
  await delay(50);
  assert.equal(h.texts().length, 2);
});

void test("a file whose delivery was interrupted is fetched as soon as it is there", async () => {
  const { h, alice } = await Harness.running(20);
  alice.deliverSlow(message("video", new Date()));
  await delay(700); // many passes
  alice.fetchResults.delete("video");
  const finishedAt = Date.now();
  await until(() => h.texts().length === 1, "video");
  assert.ok(Date.now() - finishedAt < 200, "without growing pauses");
});

void test("a message that takes long to send is found after a kill, and others do not wait for it", async () => {
  const { h, alice } = await Harness.running(5); // long is 30 ms
  h.sendMs = 100;
  const slow = message("slow", new Date());
  alice.deliver(slow, message("behind it", new Date(Date.now() + 1)));
  await delay(5);
  h.sendMs = 2;
  alice.deliver(message("other chat", new Date(Date.now() + 2), "OTHER001"));
  await delay(10);
  assert.deepEqual([h.texts(), await h.anchor("alice")], [["other chat"], undefined]);
  await delay(40);
  assert.equal(await h.anchor("alice"), String(slow.receivedAt.getTime() - 1));
  alice.deliver(message("other chat 2", new Date(Date.now() + 3), "OTHER001"));
  await delay(10);
  assert.deepEqual(h.texts(), ["other chat", "other chat 2"], "sent directly, as nothing failed");
  await until(() => h.texts().length === 4, "all");
  await delay(5);
  assert.deepEqual(h.texts().slice(2), ["slow", "behind it"]);
  assert.equal(await h.anchor("alice"), undefined);
});

void test("a chat goes on if the database fails after a message that took long", async () => {
  const { h, alice } = await Harness.running(5);
  h.sendMs = 60;
  h.state.delete = () => Promise.reject(new Error("no database"));
  await assert.rejects(h.delivery.deliver(ALICE, message("slow", new Date())), /no database/);
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, ["contact-ECHOECHO"], "nothing is being sent any more");
  let isDone = false;
  void h.delivery.afterMessage(ALICE, "slow", async () => void (isDone = true));
  await delay(5);
  assert.ok(isDone);
});

void test("a message that took long and then failed stays in the anchor", async () => {
  const { h, alice } = await Harness.running(5);
  h.sendMs = 50;
  h.down = true;
  const slow = message("slow", new Date());
  alice.deliver(slow);
  const anchors = new Set<string | undefined>();
  for (let i = 0; i < 60; i++) {
    await delay(2);
    anchors.add(await h.anchor("alice"));
  }
  assert.deepEqual([...anchors], [undefined, String(slow.receivedAt.getTime() - 1)]);
  await h.stop();
});

/** The end of a pass that looked for the file "video" once more. */
const fetchedAgain = async ({ fetched }: FakeWorker) => {
  const { length } = fetched;
  await until(() => fetched.indexOf("video", length) !== -1, "next pass");
  await delay(5);
};

void test("a file that can never be downloaded is given up while other messages get through", async () => {
  const { h, alice } = await Harness.running(5);
  alice.deliverSlow(message("video", new Date()));
  alice.fetchResults.set("video", { status: "failed", reason: "media could not be downloaded" });
  alice.deliver(message("only one", new Date()));
  await delay(600);
  assert.deepEqual(h.notices, [], "nothing else shows that Threema can be reached");
  for (let i = 0; h.notices.length === 0 && i < 200; i++) {
    alice.fetchResults.set("video", { status: "downloading" });
    await fetchedAgain(alice);
    alice.deliver(message(`text ${i}`, new Date()));
    await delay(10);
    alice.fetchResults.set("video", { status: "failed", reason: "media could not be downloaded" });
    await fetchedAgain(alice);
  }
  assert.equal(h.notices.length, 1);
  assert.ok(h.texts().length >= 5);
});

void test("once the file is there, its message keeps its place like any other", async () => {
  const { h, alice } = await Harness.running(100);
  alice.deliverSlow(message("video", new Date(Date.now() - 1)));
  await fetchedAgain(alice); // a pass that finds the download still running
  h.down = true;
  alice.fetchResults.delete("video");
  await until(() => h.tried.length > 0, "first attempt");
  await delay(10);
  h.down = false;
  alice.deliver(message("text", new Date()));
  await until(() => h.texts().length === 2, "both");
  assert.deepEqual(h.texts(), ["video", "text"]);
});

void test("a file that was being downloaded when the bridge stopped arrives after the restart", async () => {
  const { h, alice } = await Harness.running(20);
  alice.deliverSlow(message("video", new Date()));
  await delay(30);
  await h.stop();
  // Newer messages do not hide it.
  h.clock = () => new Date(Date.now() + 10 * MINUTE);
  await h.events.recordEvent({
    ownerMatrixUserId: "@alice:localhost",
    loginId: "alice",
    direction: "threema-to-matrix",
    matrixEventId: "$newer",
    threemaMessageId: "newer"
  });
  h.clock = undefined;
  h.beforeStart = (worker) => void worker.fetchResults.set("video", { status: "downloading" });
  const restarted = await h.restart(300);
  restarted.deliver(message("text", new Date()));
  await delay(30);
  assert.deepEqual(h.texts(), ["text"], "does not wait for the video");
  restarted.fetchResults.delete("video");
  await until(() => h.texts().length === 2, "video");
});

void test("the line at the end of a pass says what is missing, and warns only if something failed", async () => {
  /** Without repeats of the same line. */
  const passEnds: string[] = [];
  const write = (line: string): void => {
    const { level, msg } = JSON.parse(line) as { level: number; msg?: string };
    const end = `${pino.levels.labels[level]}: ${msg}`;
    if (msg?.startsWith("Backfill pass") && passEnds.at(-1) !== end) passEnds.push(end);
  };
  const h = new Harness();
  h.logger = pino({ level: "info" }, { write });
  await h.addLogin("alice", ago(60 * MINUTE));
  const alice = await h.restart(2);
  assert.deepEqual(passEnds.splice(0), ["info: Backfill pass complete"]);

  const video = message("video", new Date());
  alice.deliverSlow(video);
  await until(() => passEnds.length > 0, "a pass during the download");
  assert.deepEqual(passEnds.splice(0), ["info: Backfill pass ended, 1 message still missing"]);
  alice.finishDownload(video);
  await until(() => h.texts().includes("video"), "video");
  await delay(10);
  passEnds.length = 0;

  h.down = true;
  alice.deliver(message("m1", new Date()), message("m2", new Date(Date.now() + 1)));
  await until(() => passEnds.at(-1)?.includes("2 messages") ?? false, "a pass during the outage");
  assert.equal(passEnds.at(-1), "warn: Backfill pass ended, 2 messages still missing");
  h.down = false;
  await until(() => passEnds.at(-1) === "info: Backfill pass complete", "a pass after it");

  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  await until(() => h.notices.length > 0, "given up");
  await delay(5);
  assert.ok(passEnds.includes("warn: Backfill pass ended, gave up on 1 message"), passEnds.join("\n"));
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
    await until(() => h.started === 1, "m1 is being sent");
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
  await until(() => h.started === 1, "m1 is being sent");
  await manager.stopAllSessions();

  assert.ok(
    await h.events.hasEventForThreemaMessage("@alice:localhost", "alice", "m1"),
    "recorded before stop returns"
  );
  await delay(80);
  assert.deepEqual(h.texts(), ["m1"]);

  await h.startBridge();
  h.workers.get("alice")!.backlogProcessed();
  await until(() => h.texts().length === 2, "m2");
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

// --- Messages that cannot be sent to Matrix (#124) ---

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await delay(5);
  }
  assert.fail(`timeout: ${what}`);
}

void test("a failed live message is sent without a restart, before the ones after it", async () => {
  const { h, alice } = await Harness.running();
  h.down = true;
  alice.deliver(message("first", new Date()));
  await delay(10);
  alice.deliver(message("second", new Date(Date.now() + 1)), message("other", new Date(Date.now() + 2), "OTHER001"));
  await delay(60);
  assert.deepEqual(h.texts(), []);

  h.down = false;
  await until(() => h.texts().length === 3, "all sent");
  assert.deepEqual(h.texts(), ["first", "second", "other"]);
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  assert.deepEqual(h.notices, [], "an outage is never a reason to give up");

  alice.deliver(message("third", new Date()));
  await until(() => h.texts().at(-1) === "third", "live again");
});

void test("a failed live message is made up for after a restart, whatever was bridged later", async () => {
  for (const laterMs of [undefined, 30_000, 2 * MINUTE]) {
    const { h, alice } = await Harness.running(60_000);
    h.failing.add("refused");
    alice.deliver(message("refused", new Date()));
    await delay(20);
    h.failing.clear();
    if (laterMs !== undefined) {
      h.clock = () => new Date(Date.now() + laterMs);
      await h.events.recordEvent({
        ownerMatrixUserId: "@alice:localhost",
        loginId: "alice",
        direction: "threema-to-matrix",
        matrixEventId: "$later",
        threemaMessageId: "later"
      });
      h.clock = undefined;
    }
    await h.restart();
    assert.deepEqual(h.texts(), ["refused"], `later message after ${laterMs} ms`);
  }
});

void test("a message that fails while a pass runs is not forgotten when the pass ends", async () => {
  const h = new Harness();
  h.sendMs = 15;
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(5_000, 40);
  const alice = h.workers.get("alice")!;
  alice.deliver(message("m1", ago(30 * MINUTE)), message("m2", ago(20 * MINUTE)));
  alice.backlogProcessed();
  await delay(5); // m1 is being sent, the list is complete
  h.failing.add("live");
  const receivedAt = new Date();
  alice.deliver(message("live", receivedAt));
  await delay(50);
  assert.deepEqual(h.texts(), ["m1", "m2"]);
  assert.equal(await h.anchor("alice"), String(receivedAt.getTime() - 1));

  h.failing.clear();
  await until(() => h.texts().includes("live"), "live message sent");
});

void test("a refused message does not block others and is given up after five attempts, with one notice", async () => {
  const { h, alice } = await Harness.running(2);
  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  await delay(5);
  alice.deliver(message("good", new Date(Date.now() + 1)));
  await until(() => h.texts().includes("good"), "good message sent");
  await until(() => h.notices.length > 0, "notice");
  assert.match(h.notices[0]!, /- ECHOECHO, \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  assert.equal(await h.anchor("alice"), undefined);

  const attempts = h.tried.length;
  assert.ok(attempts >= 6, "five attempts and the good message");
  alice.deliver(message("next", new Date()));
  await delay(40);
  assert.deepEqual(h.texts(), ["good", "next"]);
  assert.equal(h.tried.length, attempts + 1, "not tried again");
  assert.equal(h.notices.length, 1);
});

void test("the notice about given-up messages does not depend on the database", async (t) => {
  const { h, alice } = await Harness.running(5);
  t.mock.method(h.state, "set", async (_owner: string, _login: string, key: string) => {
    if (key === "given_up_messages") throw new Error("database is locked");
  });
  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  await until(() => h.notices.length === 1, "notice");
});

void test("a message that was given up stays so in later passes", async () => {
  const { h, alice } = await Harness.running(2);
  alice.listComplete = false; // so later passes list the message again
  h.failing.add("refused").add("later");
  alice.deliver(message("refused", new Date()));
  await until(() => h.notices.length > 0, "notice");
  const attempts = () => h.tried.filter((text) => text === "refused").length;
  const before = attempts();
  alice.deliver(message("later", new Date()));
  await until(() => h.tried.filter((text) => text === "later").length > 2, "passes for the later message");
  assert.equal(attempts(), before);
});

void test("a message that was given up is not tried again after a restart", async () => {
  const { h, alice } = await Harness.running(2);
  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  await until(() => h.notices.length > 0, "notice");
  const attempts = h.tried.length;
  await h.restart(2);
  await delay(40);
  assert.equal(h.tried.length, attempts);
  assert.equal(h.notices.length, 1);
});

void test("a rate limit is an outage, not a refusal of the message", async () => {
  const { h, alice } = await Harness.running(1);
  h.limited = true;
  alice.deliver(message("missing", new Date()));
  await delay(600);
  assert.ok(h.tried.length > 8);
  h.limited = false;
  await until(() => h.texts().includes("missing"), "message sent");
  assert.deepEqual(h.notices, []);
});

void test("a missing message that is deleted in Threema is no longer missing", async () => {
  const { h, alice } = await Harness.running(5);
  h.down = true;
  alice.deliver(message("deleted", new Date()));
  await until(() => h.tried.length > 0, "first attempt");
  h.removeFromThreema("alice", "deleted");
  h.down = false;
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, ["contact-ECHOECHO"]);
  assert.deepEqual(h.texts(), []);
});

void test("a file that is deleted in Threema during its download is no longer missing", async () => {
  const { h, alice } = await Harness.running(5);
  alice.deliverSlow(message("deleted", new Date()));
  h.readInMatrix(alice);
  await until(async () => (await h.anchor("alice")) !== undefined, "file missing");
  assert.deepEqual(alice.read, [], "the receipt waits");
  h.removeFromThreema("alice", "deleted");
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  await until(() => alice.read.length > 0, "receipt passed on");
  assert.deepEqual([h.texts(), h.notices], [[], []]);
});

void test("nothing waits for ever for a backlog that is never reported as complete", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(5, 5);
  const alice = h.workers.get("alice")!;
  await delay(20);
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, [], "the backlog may still be coming in");
  logged.length = 0;
  const handled = refer(h, "unknown", "react");
  await until(() => alice.read.length > 0, "receipt passed on");
  await handled;
  assert.ok(!logged.some((line) => line.includes("what refers to it is lost")), "ends before its own time limit");
  h.readInMatrix(alice, "OTHER001");
  assert.deepEqual(alice.read, ["contact-ECHOECHO", "contact-OTHER001"]);
});

void test("a long outage never makes the bridge give up", async () => {
  const { h, alice } = await Harness.running(1);
  h.down = true;
  alice.deliver(message("missing", new Date()));
  await delay(600);
  assert.ok(h.tried.length > 8);
  h.down = false;
  await until(() => h.texts().includes("missing"), "message sent");
  assert.deepEqual(h.notices, []);
});

void test("live messages do not use up the attempts of a failing one faster", async () => {
  const { h, alice } = await Harness.running(10);
  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  for (let i = 0; i < 10; i++) {
    await delay(12);
    alice.deliver(message(`good-${i}`, new Date()));
  }
  await until(() => h.texts().length === 10, "good messages sent");
  assert.ok(h.tried.filter((text) => text === "refused").length > 5);
  assert.deepEqual(h.notices, []);
});

void test("messages that never get an answer do not block the ones after them", async () => {
  const { h, alice } = await Harness.running(2);
  h.unanswered.add("video-1").add("video-2");
  alice.deliver(message("video-1", new Date()));
  await delay(4);
  alice.deliver(message("video-2", new Date(Date.now() + 1)), message("good", new Date(Date.now() + 2)));
  await until(() => h.texts().includes("good"), "good message sent");
});

void test("a message is not overtaken if the homeserver returns right after an attempt, after a long outage", async () => {
  const { h, alice } = await Harness.running();
  h.down = true;
  for (const [i, text] of ["first", "second", "third"].entries()) {
    alice.deliver(message(text, new Date(Date.now() + i)));
    await delay(5);
  }
  let failures = 0;
  h.onNoAnswer = () => {
    if (++failures === 3) h.down = false;
  };
  await until(() => h.texts().length === 3, "all sent");
  assert.deepEqual(h.texts(), ["first", "second", "third"]);
});

void test("a single failure does not change the order in a chat, however close together the messages are", async () => {
  for (const gap of [0, 1, 3, 10]) {
    const { h, alice } = await Harness.running();
    h.down = true;
    h.onNoAnswer = () => void (h.down = false);
    const names = ["first", "second", "third", "fourth"];
    for (const [i, text] of names.entries()) {
      alice.deliver(message(text, new Date(Date.now() + i)));
      if (gap > 0) await delay(gap);
    }
    await until(() => h.texts().length === 4, "all sent");
    assert.deepEqual(h.texts(), names, `${gap} ms apart`);
  }
});

void test("messages of a chat are sent one after the other, those of another chat at the same time", async () => {
  const { h, alice } = await Harness.running();
  h.sendMs = 30;
  alice.deliver(message("a1", new Date()), message("a2", new Date()), message("b1", new Date(), "OTHER001"));
  h.readInMatrix(alice);
  await until(() => h.texts().length === 2, "one of each chat");
  assert.deepEqual(h.texts().sort(), ["a1", "b1"]);
  assert.deepEqual(alice.read, [], "a2 is not in Matrix yet");
  await until(() => alice.read.length === 1, "receipt");
  assert.equal(h.texts().at(-1), "a2");
});

void test("a pass ends at the first message without an answer, so none overtakes it", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(5_000, 30);
  h.down = true;
  const alice = h.workers.get("alice")!;
  alice.deliver(...Array.from({ length: 5 }, (_, i) => message(`m${i}`, ago((30 - i) * MINUTE))));
  alice.backlogProcessed();
  await until(() => h.tried.length > 0, "first attempt");
  await delay(10);
  assert.deepEqual(h.tried, ["m0"]);
  h.down = false;
  await until(() => h.texts().length === 5, "all sent");
  assert.deepEqual(h.texts(), ["m0", "m1", "m2", "m3", "m4"]);
});

void test("a chat with an unsent message is not reported as read", async () => {
  const { h, alice } = await Harness.running(30);
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, ["contact-ECHOECHO"], "nothing is missing");
  alice.read.length = 0;

  h.down = true;
  alice.deliver(message("missing", new Date()));
  await delay(10);
  h.readInMatrix(alice);
  h.readInMatrix(alice, "OTHER001");
  assert.deepEqual(alice.read, ["contact-OTHER001"], "other chats are not affected");
  h.down = false;
  await until(() => h.texts().includes("missing"), "message sent");
  await delay(20);
  assert.deepEqual(alice.read, ["contact-OTHER001"], "the user has not seen the recovered message");

  h.readInMatrix(alice);
  assert.deepEqual(alice.read, ["contact-OTHER001", "contact-ECHOECHO"]);
});

void test("a read receipt during the send of a live message is passed on after it", async () => {
  const { h, alice } = await Harness.running();
  h.sendMs = 20;
  alice.deliver(message("live", new Date()));
  await delay(5);
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, []);
  await delay(30);
  assert.deepEqual(alice.read, ["contact-ECHOECHO"]);
});

void test("read receipts wait for the backfill at the start, and are dropped where it finds messages", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const alice = h.workers.get("alice")!;
  h.readInMatrix(alice);
  h.readInMatrix(alice, "OTHER001");
  assert.deepEqual(alice.read, []);
  alice.deliver(message("missed", ago(30 * MINUTE)));
  alice.backlogProcessed();
  await until(() => alice.read.length > 0, "receipt passed on");
  assert.deepEqual(h.texts(), ["missed"]);
  assert.deepEqual(alice.read, ["contact-OTHER001"]);
});

const ALICE = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
type Change = "react" | "withdraw" | "edit" | "delete";

/** The contact does something with a message; ends after the first attempt to bring it to Matrix. */
const refer = async (h: Harness, messageId: string, what: Change, more: Partial<IncomingContactChange> = {}) => {
  await h.delivery.deliverChange(ALICE, {
    threemaConversationId: "contact-ECHOECHO",
    threemaMessageId: messageId,
    senderIdentity: "ECHOECHO",
    kind: ({ react: "apply", withdraw: "withdraw", edit: "edit", delete: "delete" } as const)[what],
    ...((what === "react" || what === "withdraw") && { emoji: "+1" }),
    ...(what === "edit" && { edit: { newText: "edited" } }),
    ...more
  });
};
const EVERYTHING = ["react", "withdraw", "edit"] as const;
const EVERYTHING_IN_MATRIX = ["+1 to $1", "redacted $reaction", "edited for $1"];

for (const when of [
  "while it is sent",
  "while it waits for the one before",
  "during a retry",
  "in the backlog"
] as const) {
  void test(`changes to a message come after it, in order: ${when}`, async () => {
    let h: Harness;
    const wanted = ["message", ...EVERYTHING_IN_MATRIX];
    let release = () => {};
    if (when === "in the backlog") {
      h = new Harness();
      await h.addLogin("alice", ago(60 * MINUTE));
      await h.startBridge();
      const alice = h.workers.get("alice")!;
      alice.deliver(message("message", ago(30 * MINUTE)));
      release = () => alice.backlogProcessed();
    } else {
      const running = await Harness.running(100);
      h = running.h;
      h.sendMs = 20;
      if (when === "during a retry") {
        h.down = true;
        release = () => void (h.down = false);
      }
      if (when === "while it waits for the one before") running.alice.deliver(message("before", new Date()));
      running.alice.deliver(message("message", new Date(Date.now() + 1)));
      if (when === "during a retry") await until(() => h.tried.length === 1, "first attempt");
    }
    const handled = Promise.all(EVERYTHING.map((what) => refer(h, "message", what)));
    await delay(10);
    assert.deepEqual(h.inMatrix, []);
    release();
    await handled;
    if (when === "while it waits for the one before") {
      wanted.splice(0, 4, "before", "message", ...EVERYTHING_IN_MATRIX.map((x) => x.replace("$1", "$2")));
    }
    assert.deepEqual(h.inMatrix, wanted);
    await h.stop();
  });
}

void test("during a long backlog, nothing waits longer than for its own message", async () => {
  const h = new Harness();
  h.sendMs = 20;
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge();
  const alice = h.workers.get("alice")!;
  for (let i = 0; i < 6; i++) alice.deliver(message(`m${i}`, ago((30 - i) * MINUTE)));
  const login = { ownerMatrixUserId: "@alice:localhost", loginId: "alice" };
  await h.delivery.afterMessage(login, "previous-alice", async () => {}); // in Matrix since before the stop
  alice.backlogProcessed();
  await refer(h, "m0", "react");
  assert.ok(h.texts().length < 6, "the backlog is not over yet");
  const unknown = refer(h, "unknown", "react").then(() => "ended");
  assert.equal(await Promise.race([unknown, delay(1_000, "still waiting")]), "ended", "it was not in the backlog");
  await h.stop();
});

void test("without a phone, a reaction right after a message that waited is not lost", async () => {
  const { h, alice } = await Harness.running(); // the backlog was empty, the chat server sends now
  h.sendMs = 60;
  const handled: Promise<void>[] = [];
  for (let i = 0; i < 3; i++) {
    alice.deliver(message(`m${i}`, ago(5_000 - i)));
    await delay(5);
    handled.push(refer(h, `m${i}`, "react"));
  }
  await Promise.all(handled);
  assert.deepEqual(h.inMatrix.filter((x) => x.startsWith("+1")).sort(), ["+1 to $1", "+1 to $2", "+1 to $3"]);
});

void test("what refers to a message that does not come ends with it, and holds up nothing else", async () => {
  const { h, alice } = await Harness.running(2);
  alice.deliver(message("older", new Date()));
  await until(() => h.texts().length === 1, "older message");
  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  let ended = false;
  const waiting = refer(h, "refused", "react").then(() => (ended = true));
  await refer(h, "older", "react");
  await refer(h, "unknown", "react");
  assert.equal(ended, false);
  await waiting;
  await until(() => h.changes.length === 0, "nothing to repeat");
  assert.equal(h.notices.length, 1, "given up");
  assert.deepEqual(h.inMatrix, ["older", "+1 to $1"]);
});

void test("what refers to a message waits for a limited time and does not change the repeats", async () => {
  const { h, alice } = await Harness.running(2);
  await h.stop();
  await h.startBridge(15, 100); // at most 200 ms
  h.workers.get("alice")!.backlogProcessed();
  await delay(20);
  h.down = true;
  h.workers.get("alice")!.deliver(message("missing", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  logged.length = 0;
  const startedAt = Date.now();
  const read = { count: 0 };
  await Promise.all(
    Array.from({ length: 4 }, () => h.delivery.afterMessage(ALICE, "missing", async () => void read.count++))
  );
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 190 && waited < 600, `${waited} ms, not once for each`);
  const lines = logged.filter((line) => line.includes("what refers to it is lost"));
  assert.ok(lines.length > 0);
  assert.ok(h.tried.length <= 3, "no attempts of its own");
  h.down = false;
  await until(() => h.texts().length === 1, "message sent");
  await h.stop();
  assert.equal(alice.read.length, 0);
});

void test("a stop does not wait for what refers to a missing message, and a new session goes on with it", async () => {
  const { h, alice } = await Harness.running(60_000);
  h.down = true;
  alice.deliver(message("missing", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  const handled = refer(h, "missing", "react");
  const startedAt = Date.now();
  await h.stop();
  assert.ok(Date.now() - startedAt < 1_000);
  h.down = false;
  await delay(30);
  assert.deepEqual(h.inMatrix, []);
  const client = alice.client;
  const attach = await h.delivery.onSessionStarting({ ownerMatrixUserId: "@alice:localhost", loginId: "alice" });
  client.waitForBacklogProcessed = async () => {};
  const detach = attach(client);
  await handled;
  assert.deepEqual(h.inMatrix, ["missing", "+1 to $1"]);
  await detach();
});

/** The owner reacts in the Threema app. Gives the texts that are in Matrix when the reaction can be sent. */
const textsBeforeOwn = async (h: Harness, messageId: string) => {
  let texts: string[] = [];
  await h.delivery.afterMessage(ALICE, messageId, async () => void (texts = h.texts()), Infinity);
  return texts;
};

void test("a reaction of the owner waits for a message that is still being sent for the first time", async () => {
  const { h, alice } = await Harness.running();
  h.sendMs = 20;
  alice.deliver(message("question", new Date()));
  assert.deepEqual(await textsBeforeOwn(h, "question"), ["question"]);
});

void test("after a start, a reaction of the owner waits for the messages received before", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const early: Promise<string[]>[] = [];
  h.beforeStart = ({ client }) => {
    client.loadExistingIdentity = async () => {
      early.push(textsBeforeOwn(h, "question")); // the worker can report it before it is ready
      return { profileDir: "/fake" };
    };
  };
  const manager = await h.startBridge();
  assert.deepEqual(await textsBeforeOwn(h, "previous-alice"), [], "this message is in Matrix since before the stop");
  h.workers.get("alice")!.deliver(message("question", ago(30 * MINUTE)));
  await manager.reconnectSession("@alice:localhost", "alice");
  await delay(20);
  assert.deepEqual(h.texts(), []);
  h.workers.get("alice")!.backlogProcessed();
  const sentBefore = await Promise.race([Promise.all(early), delay(2_000, "timeout", { ref: false })]);
  assert.deepEqual(sentBefore, [["question"], ["question"]], "also across a restart of the worker");
  await h.stop();
});

void test("after a start, a reaction of the owner does not wait for ever for the backlog", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(10);
  assert.deepEqual(await textsBeforeOwn(h, "unknown"), []);
  await h.stop();
});

void test("reactions of the owner wait during an outage and cause no requests", async () => {
  const { h } = await outage();
  const { length } = h.tried;
  const waiting = Array.from({ length: 10 }, () => textsBeforeOwn(h, "first"));
  await delay(20);
  assert.equal(h.tried.length, length);
  h.down = false;
  for (const texts of await Promise.all(waiting)) assert.equal(texts[0], "first");
});

void test("a reply of the owner to a message that is still being sent comes after it and keeps its link", async () => {
  const { h, alice } = await Harness.running();
  h.sendMs = 20;
  alice.deliver(message("question", new Date()), { ...own("answer", new Date()), quotedMessageId: "question" });
  await until(() => h.sent.length === 2, "both");
  assert.deepEqual(
    h.sent.map(({ text, inReplyToEventId }) => [text, inReplyToEventId]),
    [
      ["question", undefined],
      ["answer", "$1"]
    ]
  );
});

void test("a reaction of the owner waits for a file as long as it takes, but not once that is given up", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(3, 5); // other things that refer to a message wait for 40 ms
  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  await delay(20);
  alice.deliverSlow(message("video", new Date()));
  const before = textsBeforeOwn(h, "video");
  await delay(80);
  alice.fetchResults.delete("video");
  assert.deepEqual(await before, ["video"]);

  h.failing.add("refused");
  alice.deliver(message("refused", new Date()));
  assert.deepEqual(await textsBeforeOwn(h, "refused"), ["video"]);
  assert.equal(h.notices.length, 1, "given up");
  await h.stop();
});

void test("a reaction to a message that the owner wrote in Threema waits for it too", async () => {
  const { h, alice } = await Harness.running();
  h.sendMs = 20;
  alice.deliver(own("own", new Date()));
  await refer(h, "own", "react");
  assert.deepEqual(h.inMatrix, ["own", "+1 to $1"]);
});

void test("stopping during a pause ends the repeats at once and keeps what is missing", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge(5_000, 30);
  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  await delay(10);
  h.down = true;
  const receivedAt = new Date();
  alice.deliver(message("missing", receivedAt));
  await delay(10);
  const before = Date.now();
  await manager.stopAllSessions();
  assert.ok(Date.now() - before < 20);
  const { length } = h.tried;
  await delay(80);
  assert.equal(h.tried.length, length);
  assert.equal(await h.anchor("alice"), String(receivedAt.getTime() - 1));
});

void test("stopping waits until a failing live message is noted", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge();
  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  await delay(10);
  h.sendMs = 20;
  h.down = true;
  alice.deliver(message("missing", new Date()));
  await delay(5);
  await manager.stopAllSessions();
  assert.ok(await h.anchor("alice"));
});

void test("a failed session ends its repeats, the next one goes on", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge(5_000, 10);
  h.workers.get("alice")!.backlogProcessed();
  await delay(10);
  h.down = true;
  h.workers.get("alice")!.deliver(message("missing", new Date()));
  await delay(5);
  manager.failSession("alice", "worker gone");
  await delay(30);
  assert.equal(h.tried.length, 1);

  h.down = false;
  await manager.reconnectSession("@alice:localhost", "alice");
  h.workers.get("alice")!.backlogProcessed();
  await until(() => h.texts().includes("missing"), "message sent");
});

void test("once the backlog is reported as complete, read receipts wait for the first pass however long it takes", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.startBridge(5, 5); // so the limit is 50 ms
  h.sendMs = 10;
  const alice = h.workers.get("alice")!;
  alice.deliver(...Array.from({ length: 20 }, (_, i) => message(`m${i}`, ago((30 - i) * MINUTE))));
  alice.backlogProcessed();
  await until(() => h.texts().length >= 10, "half of the messages");
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, []);
  await until(() => h.texts().length === 20, "all messages");
  assert.deepEqual(alice.read, []);
});

void test("the time limit for read receipts of an ended session does not count for the next one", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  const manager = await h.startBridge(20, 10); // so the limit is 200 ms
  await delay(120);
  await manager.reconnectSession("@alice:localhost", "alice");
  await delay(120);
  const alice = h.workers.get("alice")!;
  h.readInMatrix(alice);
  assert.deepEqual(alice.read, []);
  await until(() => alice.read.length > 0, "receipt passed on");
});

void test("an error of the worker or the database does not end the repeats", async () => {
  const { h, alice } = await Harness.running(5);
  const list = alice.client.listBackfillCandidates.bind(alice.client);
  let errors = 2;
  alice.client.listBackfillCandidates = async (sinceMs) => {
    if (errors-- > 0) throw new Error("busy");
    return await list(sinceMs);
  };
  h.down = true;
  alice.deliver(message("missing", new Date()));
  await delay(3);
  h.down = false;
  await until(() => h.texts().includes("missing"), "message sent");
});

void test("runtime: a live message carries its receive time, so that a failure can be saved", async () => {
  // The headless runtime is bundled source text, not an importable module (see its file header).
  const source = readFileSync(
    new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
    "utf8"
  );
  const match = /^ {6}async function handleNewMessage\(.*?^ {6}}$/ms.exec(source);
  assert.ok(match);
  const dispatched: { receivedAt?: Date }[] = [];
  const scope: Record<string, unknown> = {
    wantsOwnMessages: false,
    startedAt: 0,
    GRACE_MS: 10_000,
    hlog: () => {},
    options: {},
    __dispatchInbound: (_options: unknown, payload: { receivedAt?: Date }) => void dispatched.push(payload)
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const handle = new Function(...Object.keys(scope), `${match[0]}\nreturn handleNewMessage;`)(
    ...Object.values(scope)
  ) as (tag: string, receiver: object, receiverType: number, message: object) => Promise<void>;
  const receivedAt = ago(MINUTE);
  await handle("contact-ECHOECHO", { view: { identity: "ECHOECHO" } }, 0, {
    get: () => ({ type: "text", view: { id: 1n, direction: 0, text: "hi", createdAt: ago(5 * MINUTE), receivedAt } })
  });
  assert.equal(dispatched[0]?.receivedAt, receivedAt);
});

// --- The homeserver returns after an outage (#176) ---

/** Messages that wait during an outage, while the next repeat is still far away. */
async function outage(retryDelayMs = 100): Promise<{ h: Harness; alice: FakeWorker }> {
  const { h, alice } = await Harness.running(retryDelayMs);
  h.down = true;
  for (const [i, text] of ["first", "second", "third"].entries()) {
    alice.deliver(message(text, new Date(Date.now() + i)));
  }
  await until(() => h.tried.length >= 4, "repeats"); // the next one is after 4 pauses or more
  return { h, alice };
}

void test("after an outage, waiting messages are sent at once, without a new message", async () => {
  const { h } = await outage();
  await delay(110); // in the middle of the pause
  const returned = Date.now();
  h.down = false;
  await until(() => h.texts().length === 3, "all sent");
  assert.ok(Date.now() - returned < 80, `${Date.now() - returned} ms`);
  await delay(450);
  assert.deepEqual(h.texts(), ["first", "second", "third"]);
});

void test("the pauses begin again after an outage", async () => {
  const { h } = await outage(20);
  await until(() => h.tried.length >= 6, "long pauses");
  h.unanswered.add("first");
  const before = h.tried.length;
  h.down = false;
  await delay(150); // at once, after 20 ms and after 40 ms; it was 320 ms
  assert.ok(h.tried.length >= before + 3, `${h.tried.length - before} attempts`);
});

void test("during an outage, users and messages cause no requests of their own", async () => {
  const h = new Harness();
  for (const name of ["alice", "bob", "carol"]) await h.addLogin(name, ago(60 * MINUTE));
  await h.startBridge(5_000, 10);
  const workers = [...h.workers.values()];
  for (const worker of workers) worker.backlogProcessed();
  await delay(30);
  h.down = true;
  for (const worker of workers) worker.deliver(message("first", new Date()));
  await until(() => h.tried.length >= 9, "each user's message and its first repeats");
  const [tried, asked] = [h.tried.length, h.asked];
  const startedAt = Date.now();
  for (let i = 0; i < 20; i++) {
    for (const worker of workers) worker.deliver(message(`${workers.indexOf(worker)}-${i}`, new Date()));
    await delay(5);
  }
  const intervals = (Date.now() - startedAt) / 5;
  assert.ok(h.tried.length - tried <= 9, `${h.tried.length - tried} attempts for 60 messages`);
  assert.ok(h.asked - asked <= intervals + 1, `${h.asked - asked} questions in ${intervals} intervals`);
  h.down = false;
  await until(() => h.texts().length === 63, "all sent");
});

void test("a refused message keeps its pauses when the homeserver returns", async () => {
  const h = new Harness();
  for (const name of ["alice", "bob"]) await h.addLogin(name, ago(60 * MINUTE));
  await h.startBridge(5_000, 50);
  for (const worker of h.workers.values()) worker.backlogProcessed();
  await delay(30);
  h.failing.add("refused");
  h.workers.get("alice")!.deliver(message("refused", new Date()));
  await until(() => h.tried.length === 4, "pause of 400 ms");
  h.unanswered.add("waiting");
  h.answer = () => "none";
  h.workers.get("bob")!.deliver(message("waiting", new Date()));
  await until(() => h.asked > 3, "outage noticed");
  h.unanswered.clear();
  h.answer = () => "ok";
  await until(() => h.texts().includes("waiting"), "sent");
  await delay(50);
  assert.equal(h.tried.filter((text) => text === "refused").length, 4);
});

void test("the pauses grow if the homeserver answers but takes no messages", async () => {
  const { h } = await Harness.running(10);
  h.unanswered.add("first");
  // Overloaded: it answers the question only now and then.
  h.answer = () => (h.asked % 3 === 0 ? "ok" : "none");
  h.workers.get("alice")!.deliver(message("first", new Date()));
  await delay(700);
  // 10, 20, 40 ms and so on, some of them twice. At once after each answer, it would be more than 40.
  assert.ok(h.tried.length <= 16, `${h.tried.length} attempts`);
  h.unanswered.clear();
  await until(() => h.texts().length === 1, "sent");
});

void test("a return during the pass that noticed the outage is not missed", async (t) => {
  const { h, alice } = await Harness.running(20);
  h.unanswered.add("first").add("second"); // at first, the homeserver only takes no messages, so the pauses grow
  alice.deliver(message("first", new Date()), message("second", new Date(Date.now() + 1)));
  await until(() => h.tried.length === 8, "long pauses");
  await delay(20); // now "first" is the next one
  const hasEvent = h.events.hasEventForThreemaMessage.bind(h.events);
  t.mock.method(h.events, "hasEventForThreemaMessage", async (...args: Parameters<typeof hasEvent>) => {
    if (h.homeserver.isAway) await delay(40);
    return await hasEvent(...args);
  });
  h.answer = () => "none";
  await until(() => h.homeserver.isAway, "outage noticed");
  h.unanswered.clear();
  h.answer = () => "ok";
  const returned = Date.now();
  await until(() => h.texts().length === 2, "all sent");
  assert.ok(Date.now() - returned < 150, `${Date.now() - returned} ms`);
});

void test("a message that arrives while a pass finds out that the homeserver is back does not wait long", async () => {
  const { h, alice } = await outage(20);
  await until(() => h.tried.length >= 6, "long pauses");
  h.sendMs = 40;
  let noticed = false;
  h.answer = () => (noticed ? "ok" : "none");
  h.down = false;
  const { started } = h;
  await until(() => h.started > started, "next pass");
  const arrived = Date.now();
  alice.deliver(message("live", new Date(Date.now() + 10)));
  await until(() => h.texts().includes("third"), "the others sent");
  noticed = true;
  await until(() => h.texts().includes("live"), "sent");
  assert.ok(Date.now() - arrived < 400, `${Date.now() - arrived} ms`);
});

void test("the order stays right if the homeserver is back a little before it can send", async () => {
  for (const failures of [1, 2, 3]) {
    const { h } = await outage(20);
    const texts = ["first", "second", "third"];
    for (const text of texts) h.unanswered.add(text);
    h.down = false;
    await until(() => !h.homeserver.isAway, "return noticed");
    let count = 0;
    h.onNoAnswer = () => void (++count === failures && h.unanswered.clear()); // from here on, sending works
    await until(() => h.texts().length === 3, "all sent");
    assert.deepEqual(h.texts(), texts, `sending works after ${failures} failures`);
    await h.stop();
  }
});

void test("nor does an internal error of a homeserver that is just starting change the order", async () => {
  for (const isNoticed of [true, false]) {
    const { h } = await outage(20);
    const texts = ["first", "second", "third"];
    if (!isNoticed) h.answer = () => "none"; // a pass is faster than the regular question
    for (const text of texts) h.broken.add(text);
    const { length } = h.tried;
    h.down = false;
    await until(() => h.tried.length > length, "first internal error");
    h.broken.delete("second");
    h.broken.delete("third");
    await delay(60);
    assert.deepEqual(h.texts(), []);
    h.broken.clear();
    await until(() => h.texts().length === 3, "all sent");
    assert.deepEqual(h.texts(), texts, `return noticed: ${isNoticed}`);
    await h.stop();
  }
});

void test("the order stays right for a user whose first message failed just before the return, too", async () => {
  const h = new Harness();
  for (const name of ["alice", "bob"]) await h.addLogin(name, ago(60 * MINUTE));
  await h.startBridge(5_000, 50);
  for (const worker of h.workers.values()) worker.backlogProcessed();
  await delay(30);
  h.down = true;
  h.workers.get("alice")!.deliver(message("other user", new Date()));
  await until(() => h.homeserver.isAway, "outage noticed");
  h.workers.get("bob")!.deliver(message("first", new Date()), message("second", new Date(Date.now() + 1)));
  await until(() => h.tried.includes("first"), "failed once");
  h.unanswered.add("first");
  h.down = false;
  await delay(200); // several passes, in which "second" would get through
  assert.deepEqual(h.texts(), ["other user"]);
  h.unanswered.clear();
  await until(() => h.texts().length === 3, "all sent");
  assert.deepEqual(h.texts(), ["other user", "first", "second"]);
});

void test("a message that is refused after a return holds up nothing", async () => {
  const { h } = await outage(20);
  h.failing.add("first");
  h.down = false;
  const returned = Date.now();
  await until(() => h.texts().length === 2, "the others");
  assert.ok(Date.now() - returned < 150, `${Date.now() - returned} ms`);
});

void test("after a return, a message without an answer holds up only its own chat, and not for long", async () => {
  const { h, alice } = await outage(20);
  alice.deliver(message("other chat", new Date(Date.now() + 10), "OTHER001"));
  h.unanswered.add("first");
  h.down = false;
  const returned = Date.now();
  await until(() => h.texts().length === 1, "other chat");
  assert.ok(Date.now() - returned < 150, `${Date.now() - returned} ms`);
  assert.deepEqual(h.texts(), ["other chat"]);
  await until(() => h.texts().length === 3, "the others of the chat");
  assert.ok(Date.now() - returned >= 200, "12 pauses, some already over when it is noticed");
  assert.deepEqual(h.texts(), ["other chat", "second", "third"]);
});

void test("earlier returns do not count any more once messages got through", async () => {
  const { h, alice } = await outage(20);
  for (let i = 0; i < 5; i++) {
    h.unanswered.add("first");
    h.answer = () => "ok";
    await until(() => !h.homeserver.isAway, "return");
    h.answer = () => "none";
    await until(() => h.homeserver.isAway, "away again");
  }
  h.unanswered.clear();
  h.answer = () => "ok";
  h.down = false;
  await until(() => h.texts().length === 3, "all sent");
  h.down = true;
  h.answer = () => "none";
  alice.deliver(message("next outage", new Date()));
  const { length } = h.tried;
  await until(() => h.tried.length >= length + 5, "long pauses"); // the next one is 320 ms
  await delay(40);
  const returned = Date.now();
  h.down = false;
  h.answer = () => "ok";
  await until(() => h.texts().length === 4, "sent");
  assert.ok(Date.now() - returned < 120, `${Date.now() - returned} ms`);
});

void test("messages get through although the question is never answered", async () => {
  const { h } = await outage(20);
  h.answer = () => "none";
  h.down = false;
  await until(() => h.texts().length === 3, "all sent");
  assert.deepEqual(h.texts(), ["first", "second", "third"]);
});

void test("a session that starts during an outage sends its messages once the homeserver is back", async () => {
  const { h } = await outage();
  await h.stop();
  await h.startBridge(5_000, 100);
  h.workers.get("alice")!.backlogProcessed();
  const { length } = h.tried;
  await until(() => h.tried.length >= length + 3, "repeats");
  const returned = Date.now();
  h.down = false;
  await until(() => h.texts().length === 3, "all sent");
  assert.ok(Date.now() - returned < 150, `${Date.now() - returned} ms`);
  assert.deepEqual(h.texts(), ["first", "second", "third"]);
});

void test("a stopped session does not start again when the homeserver returns", async () => {
  const { h } = await outage();
  await h.stop();
  const { length } = h.tried;
  h.down = false;
  await delay(60);
  assert.equal(h.tried.length, length);
});

// --- Changes by contacts during an outage (#169) ---

/** A message that is in Matrix, with a reaction, and a homeserver that is away. */
async function outageAfter(retryDelayMs = 20): Promise<{ h: Harness; alice: FakeWorker }> {
  const { h, alice } = await Harness.running(retryDelayMs);
  alice.deliver(message("old", new Date()));
  await until(() => h.texts().length === 1, "message sent");
  await refer(h, "old", "react");
  assert.deepEqual([h.inMatrix.splice(0), h.changes], [["old", "+1 to $1"], []]);
  h.down = true;
  return { h, alice };
}

const heart = { emoji: "<3" };
for (const [what, more, wanted] of [
  ["react", heart, "<3 to $1"],
  ["withdraw", {}, "redacted $reaction"],
  ["edit", {}, "edited for $1"],
  ["delete", {}, "redacted $1"]
] as const) {
  for (const restart of [false, true]) {
    void test(`after an outage${restart ? " and a restart" : ""}, a contact's change arrives once: ${what}`, async () => {
      const { h, alice } = await outageAfter();
      alice.client.fetchBackfillMessage = async () => ({ status: "ok", message: message("edited", new Date()) });
      await refer(h, "old", what, more);
      assert.equal(h.changes.length, 1, "saved");
      if (restart) {
        await h.stop();
        h.beforeStart = (worker) => {
          worker.fetchResults.set("old", { status: "ok", message: { ...message("old", new Date()), body: "edited" } });
        };
        await h.restart();
      }
      await until(() => h.homeserver.isAway, "outage noticed");
      h.down = false;
      await until(() => h.changes.length === 0, "change done");
      await delay(50);
      assert.deepEqual(h.inMatrix, [wanted]);
      assert.deepEqual(h.notices, []);
    });
  }
}

void test("changes in a group arrive after an outage too, each by its own sender", async () => {
  const { h, alice } = await Harness.running();
  const group = "group-ECHOECHO-0011223344556677";
  alice.deliver({ ...message("old", new Date()), conversationTag: group, groupName: "Team", groupMembers: [] });
  await until(() => h.texts().length === 1, "message sent");
  h.down = true;
  for (const senderIdentity of ["ECHOECHO", "OTHER001"]) {
    await refer(h, "old", "react", { threemaConversationId: group, senderIdentity });
  }
  h.down = false;
  await until(() => h.changes.length === 0, "changes done");
  assert.deepEqual(h.inMatrix, ["old", "+1 to $1", "+1 to $1"]);
});

void test("after an outage, a change does not wait for the end of the pause", async () => {
  const { h } = await outageAfter(100);
  await refer(h, "old", "delete");
  await until(() => h.homeserver.isAway, "outage noticed");
  await delay(20); // the next repeat is 200 ms away
  const returned = Date.now();
  h.down = false;
  await until(() => h.changes.length === 0, "change done");
  assert.ok(Date.now() - returned < 120, `${Date.now() - returned} ms`);
});

void test("during an outage, changes cause no attempts of their own", async () => {
  const { h } = await outageAfter(100);
  await refer(h, "old", "edit");
  await until(() => h.homeserver.isAway, "outage noticed");
  const { changesTried } = h;
  for (let i = 0; i < 20; i++) await refer(h, "old", "react", { emoji: String(i) });
  assert.equal(h.changesTried, changesTried);
  h.down = false;
  await until(() => h.changes.length === 0, "changes done");
  assert.equal(h.inMatrix.length, 21);
});

void test("the last edit wins, and only that one is sent", async () => {
  const { h } = await outageAfter();
  for (const newText of ["first", "second", "third"]) await refer(h, "old", "edit", { edit: { newText } });
  assert.equal(h.changes.length, 1);
  h.down = false;
  await until(() => h.changes.length === 0, "change done");
  assert.deepEqual(h.inMatrix, ["third for $1"]);
});

void test("a deleted message does not come back by an earlier change", async () => {
  const { h } = await outageAfter();
  await refer(h, "old", "edit");
  await refer(h, "old", "react", heart);
  await refer(h, "old", "delete");
  assert.deepEqual(
    h.changes.map(({ kind }) => kind),
    ["delete"]
  );
  h.down = false;
  await until(() => h.changes.length === 0, "change done");
  await delay(50);
  assert.deepEqual(h.inMatrix, ["redacted $1"]);
});

void test("a reaction whose answer was lost can still be withdrawn", async () => {
  const { h } = await outageAfter();
  h.down = false;
  h.loseAnswer = true;
  await refer(h, "old", "react", heart);
  assert.deepEqual(h.inMatrix, ["<3 to $1"]);
  await refer(h, "old", "withdraw", heart);
  await until(() => h.changes.length === 0, "changes done");
  assert.deepEqual(h.inMatrix, ["<3 to $1", "redacted $reaction2"]);
});

void test("a refused change is given up, and blocks neither messages nor other changes", async () => {
  const { h, alice } = await outageAfter(2);
  h.down = false;
  h.failing.add("redacted $1");
  await refer(h, "old", "delete");
  await refer(h, "old", "react", heart);
  alice.deliver(message("new", new Date()));
  await until(() => h.texts().length === 2, "new message");
  assert.equal(h.changes.length, 1, "still repeated");
  assert.deepEqual(h.inMatrix, ["<3 to $1", "new"]);
  logged.length = 0;
  await until(() => h.changes.length === 0, "given up");
  assert.ok(logged.some((line) => line.includes("Giving up bringing a change") && line.includes('"delete"')));
  const { changesTried } = h;
  await delay(50);
  assert.equal(h.changesTried, changesTried);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!, /ECHOECHO deleted a message in your chat .* can still be read there/);
});

void test("other changes that are given up are only in the log", async () => {
  const { h } = await outageAfter(2);
  h.down = false;
  h.failing.add("edited for $1");
  await refer(h, "old", "edit");
  await until(() => h.changes.length === 0, "given up");
  assert.deepEqual([h.inMatrix, h.notices], [[], []]);
});

void test("a change without an answer blocks nothing if the homeserver is there", async () => {
  const { h, alice } = await outageAfter(2);
  h.down = false;
  h.unanswered.add("edited for $1");
  await refer(h, "old", "edit");
  await refer(h, "old", "react", heart);
  alice.deliver(message("new", new Date()));
  await until(() => h.inMatrix.length === 2, "the others");
  h.unanswered.clear();
  await until(() => h.changes.length === 0, "change done");
  assert.equal(h.inMatrix[2], "edited for $1");
});

void test("a message is deleted even if its edits cannot be found, but not because of an outage", async () => {
  const { h } = await outageAfter();
  h.unanswered.add("edits");
  await refer(h, "old", "delete"); // the homeserver is away
  h.answer = () => "none";
  h.down = false;
  await delay(60);
  assert.deepEqual(h.inMatrix, []);
  h.answer = () => "ok";
  await until(() => h.changes.length === 0, "change done");
  assert.deepEqual(h.inMatrix, ["redacted $1"]);
});

void test("a message is deleted even if looking for its edits always ends in an internal error", async () => {
  const { h } = await outageAfter();
  h.down = false;
  h.broken.add("edits");
  await refer(h, "old", "delete");
  await until(() => h.changes.length === 0, "change done");
  assert.deepEqual([h.inMatrix, h.notices], [["redacted $1"], []]);
});

for (const [answer, texts] of [
  ["an internal error", "broken"],
  ["no answer", "unanswered"]
] as const) {
  void test(`${answer} of a homeserver that is just starting leaves no edits behind`, async () => {
    const { h } = await outageAfter();
    await refer(h, "old", "delete");
    await until(() => h.homeserver.isAway, "outage noticed");
    h[texts].add("edits");
    h.down = false;
    await until(() => !h.homeserver.isAway, "return noticed");
    await delay(100); // several attempts within the "minute" (240 ms)
    assert.deepEqual(h.inMatrix, []);
    h[texts].clear();
    await until(() => h.changes.length === 0, "change done");
    assert.deepEqual(h.inMatrix, ["redacted $1"]);
  });
}

void test("a change that always ends in an internal error is given up while others get through", async () => {
  const { h, alice } = await outageAfter(2);
  h.down = false;
  h.broken.add("redacted $1");
  await refer(h, "old", "delete");
  await delay(150);
  assert.deepEqual([h.notices, h.changes.length], [[], 1], "it may be about the homeserver");
  for (let i = 0; h.changes.length > 0; i++) {
    assert.ok(i < 100, "not given up");
    alice.deliver(message(`new ${i}`, new Date())); // directly, not in a pass
    await delay(10);
  }
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!, /could not be deleted in Matrix/);
});

void test("a new session does not load the changes that wait a second time", async () => {
  const { h } = await outageAfter();
  await refer(h, "old", "edit");
  await h.delivery.onSessionStarting(ALICE); // reconnects
  h.workers.get("alice")!.backlogProcessed();
  h.down = false;
  await until(() => h.inMatrix.length > 0, "sent");
  await delay(100);
  assert.deepEqual([h.inMatrix, h.changes], [["edited for $1"], []]);
});

void test("an edit that is still being read after a restart does not overwrite a newer one", async () => {
  const { h } = await outageAfter();
  await refer(h, "old", "edit");
  await h.stop();
  h.down = false;
  const reading = Promise.withResolvers<void>();
  let isReading = false;
  h.beforeStart = (worker) => {
    worker.client.fetchBackfillMessage = async () => {
      isReading = true;
      await reading.promise;
      return { status: "ok", message: message("older text", new Date()) };
    };
  };
  await h.restart();
  await until(() => isReading, "reading");
  await refer(h, "old", "edit", { edit: { newText: "newer text" } });
  reading.resolve();
  await delay(50);
  assert.deepEqual([h.inMatrix, h.changes], [["newer text for $1"], []]);
});

void test("a change to a message that waits comes after it, however long the outage takes", async () => {
  const { h } = await Harness.running(2);
  await h.stop();
  await h.startBridge(15, 20); // what is not repeated waits for at most 200 ms
  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  await delay(20);
  h.down = true;
  alice.deliver(message("missing", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  void refer(h, "missing", "react");
  await delay(300);
  h.down = false;
  await until(() => h.changes.length === 0, "change done");
  assert.deepEqual(h.inMatrix, ["missing", "+1 to $1"]);
});

void test("a reaction to a file waits until its download is over, however long that takes", async () => {
  const { h } = await Harness.running(2);
  await h.stop();
  await h.startBridge(15, 20); // what is not repeated waits for at most 200 ms
  const alice = h.workers.get("alice")!;
  alice.backlogProcessed();
  await delay(20);
  const file = message("file", new Date());
  alice.deliverSlow(file);
  void refer(h, "file", "react");
  await delay(300);
  alice.finishDownload(file);
  await until(() => h.inMatrix.length === 2, "both");
  assert.deepEqual([h.inMatrix, h.changes], [["file", "+1 to $1"], []]);
});

void test("an edit that cannot be read any more after a restart is given up", async () => {
  const { h } = await outageAfter();
  await refer(h, "old", "edit");
  await h.stop();
  h.down = false;
  h.beforeStart = (worker) => worker.fetchResults.set("old", { status: "failed", reason: "message is gone" });
  await h.restart(2);
  await until(() => h.changes.length === 0, "given up");
  assert.deepEqual([h.inMatrix, h.notices], [[], []]);
});

// --- Messages that the owner writes in the Threema app (#175) ---

/** A login whose double puppeting has been on for a day, with these messages from a downtime of the bridge. */
async function afterDowntime(...stored: BackfillMessage[]): Promise<Harness> {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE));
  await h.state.set(
    ALICE.ownerMatrixUserId,
    ALICE.loginId,
    "own_messages_since",
    String(ago(24 * 60 * MINUTE).getTime())
  );
  h.beforeStart = (worker) => {
    worker.deliver(...stored);
    h.beforeStart = undefined;
  };
  return h;
}

void test("messages that both sides wrote during a downtime arrive in their order", async () => {
  const late = own("own 3", ago(2 * MINUTE), ago(9 * MINUTE)); // the phone was offline
  const h = await afterDowntime(
    late,
    message("contact 1", ago(8 * MINUTE)),
    { ...own("own 1", ago(7 * MINUTE)), quotedMessageId: "contact 1" },
    message("contact 2", ago(6 * MINUTE)),
    own("own 2", ago(5 * MINUTE)),
    message("contact 3", ago(4 * MINUTE))
  );
  await h.restart();
  await until(() => h.sent.length === 6, "all");
  assert.deepEqual(h.texts(), ["contact 1", "own 1", "contact 2", "own 2", "contact 3", "own 3"]);
  assert.deepEqual(h.asOwner, ["own 1", "own 2", "own 3"]);
  assert.equal(h.sent[1]!.inReplyToEventId, "$1");
  await h.stop();
  await h.restart();
  assert.equal(h.sent.length, 6);
});

void test("own messages arrive in groups with a room, and do not hold up others in groups without one", async () => {
  const inGroup = (m: BackfillMessage, group: string) => ({ ...m, conversationTag: group, groupName: "Team" });
  const h = await afterDowntime(
    inGroup(own("no room", ago(4 * MINUTE)), "group-CREATOR1-1"),
    inGroup(own("group", ago(3 * MINUTE)), "group-CREATOR1-2"),
    message("contact", ago(2 * MINUTE))
  );
  await h.portals.createPortal({
    ...ALICE,
    threemaConversationId: "group-CREATOR1-2",
    matrixRoomId: "!team:localhost",
    conversationType: "group"
  });
  logged.length = 0;
  await h.restart();
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  assert.deepEqual(h.texts(), ["group", "contact"]);
  assert.equal(h.sent[0]!.roomId, "!team:localhost");
  assert.equal(logged.filter((line) => line.includes("the group has no Matrix room yet")).length, 1);
  assert.deepEqual(h.notices, []);
});

void test("own messages from before double puppeting was switched on do not come", async () => {
  const h = new Harness();
  await h.addLogin("alice", ago(60 * MINUTE)); // the first start after the update
  h.beforeStart = (worker) => worker.deliver(own("before", ago(MINUTE)), message("contact", ago(MINUTE)));
  let alice = await h.restart();
  h.beforeStart = undefined;
  alice.deliver(own("on", new Date()));
  await until(() => h.sent.length === 2, "both");
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  await h.stop();

  h.puppeting = false;
  alice = await h.restart();
  alice.deliver(message("contact while off", new Date()));
  await until(() => h.sent.length === 3, "contact");
  const whileOff = own("off", new Date());
  await h.stop();

  await delay(5);
  h.puppeting = true;
  h.beforeStart = (worker) => {
    worker.deliver(whileOff);
    h.beforeStart = undefined;
  };
  alice = await h.restart();
  alice.deliver(own("on again", new Date()));
  await until(() => h.sent.length === 4, "on again");
  await h.stop();
  await h.restart();
  assert.deepEqual(h.texts(), ["contact", "on", "contact while off", "on again"]);
  assert.deepEqual(h.asOwner, ["on", "on again"]);
});

/** A message from Matrix, as the bridge claims it before it is sent to Threema. */
async function claim(h: Harness, eventId: string, content: Record<string, unknown>, at: Date, messageId?: string) {
  h.fromMatrix.set(eventId, { msgtype: "m.text", ...content });
  h.clock = () => at;
  await h.events.recordEvent({ ...ALICE, direction: "matrix-to-threema", matrixEventId: eventId });
  h.clock = undefined;
  if (messageId !== undefined) {
    await h.events.attachThreemaMessageId(ALICE.ownerMatrixUserId, ALICE.loginId, eventId, messageId);
  }
}

void test("a message from Matrix does not come back, also if the bridge was killed right after sending it", async () => {
  const at = ago(5 * MINUTE);
  const reply = { body: "> <@bob:x> question\n\nreply", "m.relates_to": { "m.in_reply_to": { event_id: "$0" } } };
  const h = await afterDowntime(own("known", at), own("killed", at), own("reply", at), own("other", at), {
    ...own("killed", new Date(at.getTime() + 1)),
    messageId: "again on the phone"
  });
  await h.portals.createPortal({
    ...ALICE,
    threemaConversationId: "contact-ECHOECHO",
    matrixRoomId: "!room:localhost",
    conversationType: "direct"
  });
  const before = new Date(at.getTime() - 100);
  await claim(h, "$known", { body: "known" }, before, "known");
  await claim(h, "$killed", { body: "killed" }, before);
  await claim(h, "$reply", reply, before);
  await claim(h, "$long ago", { body: "other" }, ago(60 * MINUTE));
  const alice = await h.restart();
  await until(() => h.sent.length === 2, "those from the phone");
  assert.ok(!alice.fetched.includes("known"), "a file is not loaded in vain");
  assert.deepEqual(h.asOwner, ["other", "killed"]);
  // Now its reactions, edits and answers find it.
  const eventOf = (id: string) =>
    h.events.getMatrixEventIdForThreemaMessage(ALICE.ownerMatrixUserId, ALICE.loginId, id);
  assert.deepEqual([await eventOf("killed"), await eventOf("reply")], ["$killed", "$reply"]);
  await h.stop();
  await h.restart();
  assert.equal(h.sent.length, 2);
});

void test("a file from Matrix does not come back after a kill, but another one from the phone comes", async () => {
  const file = (fileName: string, size: number, sentAt: Date) => ({
    ...own(fileName, sentAt),
    body: undefined,
    media: { type: "file" as const, mimeType: "text/plain", fileName, bytes: Buffer.alloc(size) }
  });
  const at = ago(5 * MINUTE);
  const h = await afterDowntime(
    message("opens the room", ago(6 * MINUTE)),
    file("phone", 4, at),
    file("Matrix", 3, new Date(at.getTime() + 1))
  );
  const content = { msgtype: "m.file", url: "mxc://localhost/1", info: { size: 3 } };
  await claim(h, "$file", content, new Date(at.getTime() - 100));
  await h.restart();
  await until(async () => (await h.anchor("alice")) === undefined, "nothing missing");
  assert.deepEqual(h.asOwner, ["phone"]);
});

void test("a text from the phone is not taken for a quote with the same ending that is being sent from Matrix", async () => {
  const { h, alice } = await Harness.running();
  alice.deliver(message("opens the room", new Date()));
  await until(() => h.sent.length === 1, "room");
  const quote = "> question\n\nanswer"; // typed, not a reply, so Threema gets it unchanged
  await claim(h, "$quote", { body: quote }, new Date());
  alice.deliver(own("answer", new Date()));
  await until(() => h.sent.length === 2, "the text from the phone");
  alice.deliver(own(quote, new Date()));
  const { ownerMatrixUserId, loginId } = ALICE;
  await until(
    async () => (await h.events.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, quote)) === "$quote",
    "the one from Matrix"
  );
  assert.deepEqual(h.asOwner, ["answer"]);
});

void test("a file from the phone is not taken for one of unknown size that is being sent from Matrix", async () => {
  const { h, alice } = await Harness.running();
  alice.deliver(message("opens the room", new Date()));
  await until(() => h.sent.length === 1, "room");
  await claim(h, "$file", { msgtype: "m.file", url: "mxc://localhost/1" }, new Date());
  const media = { type: "file" as const, mimeType: "text/plain", fileName: "phone", bytes: Buffer.alloc(4) };
  alice.deliver({ ...own("phone", new Date()), body: undefined, media });
  await until(() => h.sent.length === 2, "the file from the phone");
  assert.deepEqual(h.asOwner, ["phone"]);
});

void test("a message that is just being sent from Matrix does not come back", async () => {
  const { h, alice } = await Harness.running();
  alice.deliver(message("opens the room", new Date()));
  await until(() => h.sent.length === 1, "room");
  // Its ID becomes known while the bridge looks for its event.
  const list = h.events.listUnfinishedSends.bind(h.events);
  await claim(h, "$new", { body: "new" }, new Date());
  h.events.listUnfinishedSends = async (...args) => {
    await h.events.attachThreemaMessageId(ALICE.ownerMatrixUserId, ALICE.loginId, "$new", "new");
    return await list(...args);
  };
  alice.deliver(own("new", new Date()));
  await delay(30);
  assert.deepEqual(h.asOwner, []);
});

void test("own messages are caught up once, also if the bridge is stopped in between", async () => {
  const ids = ["1", "2", "3", "4"];
  const h = await afterDowntime(...ids.map((id, i) => own(id, ago(10 * MINUTE - i * 1000))));
  h.sendMs = 15;
  await h.restart();
  assert.ok(h.sent.length < 4);
  await h.stop();
  await h.restart();
  await until(() => h.sent.length === 4, "all");
  assert.deepEqual(h.texts(), ids);
});

void test("own messages are repeated after an outage, before the contact's answer", async () => {
  const { h, alice } = await Harness.running(20);
  h.down = true;
  alice.deliver(own("question", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  alice.deliver(message("answer", new Date(Date.now() + 1)));
  await h.stop();
  await h.restart();
  h.down = false;
  await until(() => h.sent.length === 2, "both");
  assert.deepEqual(h.texts(), ["question", "answer"]);
});

void test("an own message that Matrix refuses is given up with a notice, and with it what refers to it", async () => {
  const { h, alice } = await Harness.running(2);
  h.failing.add("own");
  alice.deliver(own("own", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  void refer(h, "own", "react");
  void refer(h, "own", "edit");
  await until(() => h.tried.length >= 3, "more attempts");
  assert.equal(h.changes.length, 2, "both wait");
  await until(() => h.notices.length === 1 && h.changes.length === 0, "given up");
  assert.match(h.notices[0]!, /- You to ECHOECHO, /);
  assert.deepEqual([h.inMatrix, h.changesTried], [[], 0]);

  h.failing.clear();
  await refer(h, "own", "react"); // nothing to wait for
  assert.deepEqual([h.inMatrix, h.changes], [[], []]);
});

void test("an own message that is not to be sent holds up nothing that refers to it", async () => {
  const { h, alice } = await Harness.running(2);
  const group = "group-CREATOR1-1";
  alice.deliver({ ...own("own", new Date()), conversationTag: group });
  await refer(h, "own", "react");
  assert.deepEqual([h.inMatrix, h.changes, await h.anchor("alice")], [[], [], undefined]);
});

void test("an own message that is not to be sent is looked at only once", async () => {
  const { h, alice } = await Harness.running(2);
  h.unanswered.add("stuck");
  alice.deliver(message("stuck", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  alice.deliver({ ...own("own", new Date(Date.now() + 1)), conversationTag: "group-CREATOR1-1" });
  await until(() => h.tried.length >= 5, "more passes");
  assert.equal(alice.fetched.filter((id) => id === "own").length, 1);
  assert.deepEqual(h.asOwner, []);
});

void test("a message without an answer is not given up only because own ones are skipped", async () => {
  const { h, alice } = await Harness.running(2);
  h.unanswered.add("stuck");
  alice.deliver(message("stuck", new Date()));
  await until(() => h.tried.length === 1, "first attempt");
  for (let i = 0; i < 30; i++) {
    alice.deliver({ ...own(`own ${i}`, new Date()), conversationTag: "group-CREATOR1-1" });
    await delay(10); // more than 5 attempts that are 24 ms apart
  }
  assert.deepEqual(h.notices, []);
  h.unanswered.clear();
  await until(() => h.sent.length === 1, "sent");
});

void test("a deletion is not given up only because own messages are skipped", async () => {
  const { h, alice } = await outageAfter(2);
  h.down = false;
  h.broken.add("redacted $1");
  await refer(h, "old", "delete");
  for (let i = 0; i < 30; i++) {
    alice.deliver({ ...own(`own ${i}`, new Date()), conversationTag: "group-CREATOR1-1" });
    await delay(10); // more than 5 attempts that are 24 ms apart
  }
  assert.deepEqual([h.notices, h.changes.length], [[], 1]);
  await h.stop();
});

void test("an own message that arrives late does not drop the read receipt for the contact's messages", async () => {
  const h = await afterDowntime(own("missed", ago(MINUTE)));
  await h.startBridge(5_000, 20);
  const alice = h.workers.get("alice")!;
  h.readInMatrix(alice);
  alice.backlogProcessed();
  await until(() => alice.read.length === 1, "receipt after the start");

  const file = own("file", new Date());
  alice.deliverSlow(file);
  h.readInMatrix(alice);
  assert.equal(alice.read.length, 1, "it waits");
  alice.finishDownload(file);
  await until(() => alice.read.length === 2, "receipt after the file");
  assert.deepEqual(h.asOwner, ["missed", "file"]);
});

void test("an own message that the phone sends late still comes", async () => {
  const { h, alice } = await Harness.running();
  await h.state.set(ALICE.ownerMatrixUserId, ALICE.loginId, "own_messages_since", "0");
  await h.stop();
  const again = await h.restart();
  assert.notEqual(again, alice);
  h.down = true;
  again.deliver(own("late", ago(3 * 60 * MINUTE)));
  await until(() => h.tried.length > 0, "first attempt");
  h.down = false;
  await until(() => h.sent.length === 1, "late");
  assert.deepEqual(h.asOwner, ["late"]);
});
