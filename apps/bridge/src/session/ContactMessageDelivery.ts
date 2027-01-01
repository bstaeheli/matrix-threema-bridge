import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { HomeserverWatch } from "../matrix/HomeserverWatch.js";
import type { ThreemaIncomingEditEvent, ThreemaIncomingTextRouter } from "../matrix/ThreemaIncomingTextRouter.js";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { ContactChange, SqlContactChangeStore } from "../storage/SqlContactChangeStore.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { UserLogin } from "../storage/user-logins.js";
import type {
  BackfillCandidate,
  BackfillFetchResult,
  IncomingThreemaMessageEvent,
  ThreemaBridgeClient
} from "../threema/ThreemaBridgeClient.js";
import {
  describeError,
  HomeserverUnavailableError,
  MessageNotReadableError,
  responseOf,
  wasRefused
} from "../matrix/homeserverErrors.js";
import { dispatchIncomingThreemaMessage } from "./liveDispatch.js";

/** bridge_state key: start of the period whose messages are not (all) bridged yet, epoch ms. */
const PENDING_ANCHOR_KEY = "offline_backfill_since";
/** bridge_state key: IDs of the messages that were given up, separated by commas. */
const GIVEN_UP_KEY = "given_up_messages";
const MAX_SAVED_GIVEN_UP = 100;
/** bridge_state key: since when double puppeting is on, in epoch ms. */
const OWN_SINCE_KEY = "own_messages_since";
/** How far to look back for a login without any bridged event. */
const DEFAULT_WINDOW_MS = 7 * 24 * 3600 * 1000;
/**
 * The anchor is the time a message was *recorded*, up to seconds after it was received and by another
 * clock. Look back a little further so messages cut off by the shutdown are found; the ones that were
 * bridged are deduplicated.
 */
const ANCHOR_OVERLAP_MS = 60_000;
const DEFAULT_BACKLOG_TIMEOUT_MS = 45_000;
/** Read receipts for Threema wait for the backlog, and what refers to a message waits for it, for at most 10 min. */
const RECEIPT_TIMEOUT_FACTOR = 40 / 3;
/**
 * Events of the owner wait for the first pass for at most this many times the backlog timeout (55 s). Longer than
 * the timeout, so that they still come after the pass that it starts, but less than what counts as an outage in
 * `OwnEventQueue`.
 */
const FIRST_PASS_TIMEOUT_FACTOR = 11 / 9;
/** How long stopping a session waits for the messages being sent to Matrix right now. */
const STOP_TIMEOUT_MS = 5_000;
/** How long the events of the owner wait for the missing messages of a chat. */
const CATCH_UP_TIMEOUT_MS = 60_000;
/** First pause before a repeat, and the shortest time between two passes that live messages ask for. */
const DEFAULT_RETRY_DELAY_MS = 5_000;
/** Longest pause between two passes, in units of the first one (5 min). */
const MAX_RETRY_FACTOR = 60;
/** A message is given up after this many attempts that failed because of the message itself ... */
const MAX_ATTEMPTS = 5;
/** ... each at least this far apart, in units of the first pause (1 min), as live messages speed passes up. */
const ATTEMPT_SPACING_FACTOR = 12;
/**
 * While the homeserver is away, and for this long after it returned, in units of the first pause (1 min), nothing
 * overtakes a message of the same chat that it did not take: it may answer other requests before it can send.
 */
const KEEP_ORDER_FACTOR = 12;

export interface ContactMessageDeliveryOptions {
  /** Deferred: the router is created after the session manager. */
  readonly getIncomingText: () => ThreemaIncomingTextRouter;
  readonly eventStore: BridgeEventStore;
  readonly bridgeState: BridgeStateStore;
  readonly changes: Pick<SqlContactChangeStore, "add" | "delete" | "list">;
  readonly logger: Logger;
  /** Double puppeting: the messages that the owner writes in the Threema app are sent too. */
  readonly sendsOwnMessages: boolean;
  /** Shows the owner a text in the management room. */
  readonly notifyOwner: (ownerMatrixUserId: string, body: string) => Promise<void>;
  /** Asked after a send without an answer: is the homeserver away, or is it about that message? */
  readonly homeserver: Pick<HomeserverWatch, "isUp" | "isAway" | "isUnsteady" | "onReturn">;
  readonly backlogTimeoutMs?: number;
  readonly retryDelayMs?: number;
}

type LoginKey = Pick<UserLogin, "ownerMatrixUserId" | "loginId">;

/**
 * Brings the messages of a login's contacts, and those of its owner from the Threema app, to Matrix, each one once.
 * Live messages are sent directly, once the ones before them are.
 * What was received while the worker was not running (#90), and what could not be sent (#124), is sent in
 * a pass over Threema's message store, which is repeated until nothing is missing.
 */
export class ContactMessageDelivery {
  readonly #options: ContactMessageDeliveryOptions;
  readonly #logins = new Map<string, LoginDelivery>();

  public constructor(options: ContactMessageDeliveryOptions) {
    this.#options = options;
    options.homeserver.onReturn(() => {
      for (const delivery of this.#logins.values()) delivery.homeserverReturned();
    });
  }

  /**
   * The session manager's hook: fixes the anchor before the worker can deliver anything, because every
   * bridged message advances the newest event timestamp past older messages that are still missing.
   */
  public async onSessionStarting(login: LoginKey): Promise<(client: ThreemaBridgeClient) => () => Promise<void>> {
    const delivery = this.#forLogin(login);
    await delivery.pinAnchor();
    return (client) => delivery.attach(client);
  }

  /** A failed send is repeated, so this only rejects if the failure itself cannot be saved. */
  public async deliver(login: LoginKey, message: IncomingThreemaMessageEvent): Promise<void> {
    await this.#forLogin(login).deliver(message);
  }

  /**
   * Threema marks a whole conversation as read, so a read receipt must wait while one of its messages is
   * not in Matrix yet. True if it waits; it is then passed on from here.
   */
  public holdReadReceipt(login: LoginKey, conversationId: string): boolean {
    return this.#logins.get(loginKey(login))?.holdReadReceipt(conversationId) ?? false;
  }

  /**
   * To be called before a reaction of the owner is sent in a chat: it needs its message in Matrix. Waits for the
   * first pass after a start, then tries the missing messages of the chat once. Throws a
   * {@link HomeserverUnavailableError} if that did not get through to the end, but not if Matrix refuses them.
   */
  public async catchUp(login: LoginKey, conversationId: string): Promise<void> {
    await this.#logins.get(loginKey(login))?.catchUp(conversationId);
  }

  /**
   * Runs a task for something that refers to a message (such as a read mark) once that message is
   * in Matrix, or will not come. Tasks for the same message run one after the other. Nothing else waits for them.
   */
  public async afterMessage(login: LoginKey, messageId: string, task: () => Promise<void>): Promise<void> {
    await this.#forLogin(login).afterMessage(messageId, task);
  }

  /**
   * Brings a reaction, edit or deletion by a contact to Matrix, like {@link afterMessage}, but repeats it until it
   * arrives or is given up, also after a restart. Never rejects.
   */
  public async deliverChange(login: LoginKey, change: IncomingContactChange): Promise<void> {
    await this.#forLogin(login).deliverChange(change);
  }

  #forLogin(login: LoginKey): LoginDelivery {
    const key = loginKey(login);
    let delivery = this.#logins.get(key);
    if (delivery === undefined) this.#logins.set(key, (delivery = new LoginDelivery(this.#options, login)));
    return delivery;
  }
}

function loginKey({ ownerMatrixUserId, loginId }: LoginKey): string {
  return `${ownerMatrixUserId}|${loginId}`;
}

export interface IncomingContactChange extends Pick<
  ContactChange,
  "threemaConversationId" | "threemaMessageId" | "senderIdentity" | "kind" | "emoji"
> {
  /** For an edit. Read from Threema if it is not known any more. */
  readonly edit?: Pick<ThreemaIncomingEditEvent, "newText" | "media">;
}

/** Something that failed, and is repeated. */
interface Attempts {
  /** Failed attempts that count towards giving up. */
  attempts: number;
  countedAt: number;
  /** Sending it once failed without a refusal although the homeserver was up; the next pass continues after it. */
  endedPass: boolean;
  /** {@link LoginDelivery.#bridged} when an attempt was last counted. */
  bridgedBefore: number;
}

/** A change that is not in Matrix yet. */
interface PendingChange extends ContactChange, IncomingContactChange, Attempts {
  /** Its first attempt is over, or was left out; the passes repeat it. */
  repeated: boolean;
}

/** What a pass did so far. */
interface PassResult {
  /** Number of messages and changes that got through. */
  bridged: number;
  /** Nothing more is tried in this pass. */
  ended: boolean;
  homeserverAway: boolean;
}

/** A message known not to be in Matrix. */
interface MissingMessage extends Attempts {
  readonly conversationTag: string;
  readonly receivedAt: Date;
  /** For the notice to the owner. */
  from: string;
  /** Its file is still being downloaded. No other message waits for it. */
  downloading: boolean;
}

interface RunningSession {
  readonly client: ThreemaBridgeClient;
  stopped: boolean;
  /** Passes may run: the backlog is processed, or takes too long. */
  canPass: boolean;
  backlogProcessed: boolean;
  passing: boolean;
  lastPass?: Promise<void>;
  /** The last pass tried every missing message. */
  lastPassComplete: boolean;
  lastPassAt: number;
  /** Messages or changes wait because the homeserver was away in the last pass. */
  waitsForHomeserver: boolean;
  /** When the next pass is due; Infinity if none is needed. */
  dueAt: number;
  timer?: NodeJS.Timeout;
}

class LoginDelivery {
  readonly #options: ContactMessageDeliveryOptions;
  readonly #login: LoginKey;
  readonly #logger: Logger;
  readonly #retryDelayMs: number;
  #session: RunningSession | undefined;
  /** Messages received after this may be missing without being in {@link #missing}. */
  #unlistedSince: number | undefined;
  readonly #missing = new Map<string, MissingMessage>();
  readonly #givenUp = new Set<string>();
  /** Messages of the owner that are not to be sent. */
  readonly #skipped = new Set<string>();
  /** Older messages of the owner are not sent: double puppeting was not on yet. Undefined while it is off. */
  #ownSince: number | undefined;
  /** The oldest first. */
  readonly #changes = new Set<PendingChange>();
  #changesLoaded = false;
  /** Repeats since the last time nothing was missing, or since the homeserver returned. */
  #repeats = 0;
  /** How often it returned since a pass last sent something. */
  #returns = 0;
  #savedAnchor: number | undefined;
  #saving: Promise<void> = Promise.resolve();
  /** Must not be cut off: sends with their event record, and anchor updates. */
  readonly #inFlight = new Set<Promise<unknown>>();
  /** The newest live message being sent, or waiting for the ones before it, per conversation. */
  readonly #sending = new Map<string, Promise<void>>();
  /** The messages being sent, or waiting for the ones before them. */
  readonly #underway = new Set<string>();
  /** The last task for each message that something refers to. */
  readonly #tasks = new Map<string, Promise<void>>();
  /** Lets the task that waits for a message go on, by message ID. */
  readonly #waiting = new Map<string, () => void>();
  /** False until the messages received while the session was down are listed. */
  #backlogListed = false;
  /** Set from the start of a session to the end of its first pass, or until an event of the owner waited too long. */
  #firstPass: AbortController | undefined;
  readonly #heldReadReceipts = new Set<string>();
  /** Number of messages and changes sent to Matrix. */
  #bridged = 0;

  public constructor(options: ContactMessageDeliveryOptions, login: LoginKey) {
    this.#options = options;
    this.#login = login;
    this.#logger = options.logger;
    this.#retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  /** The anchor stays persisted until nothing is missing, so what is interrupted is made up for. */
  public async pinAnchor(): Promise<void> {
    const { eventStore, bridgeState } = this.#options;
    const { ownerMatrixUserId, loginId } = this.#login;
    this.#backlogListed = false;
    this.#firstPass ??= new AbortController();
    const latest = await eventStore.getLatestEventTimestamp(ownerMatrixUserId, loginId);
    const fresh = latest === undefined ? Date.now() - DEFAULT_WINDOW_MS : latest.getTime() - ANCHOR_OVERLAP_MS;
    const pending = await bridgeState.get(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY);
    const givenUp = await bridgeState.get(ownerMatrixUserId, loginId, GIVEN_UP_KEY);
    for (const messageId of (givenUp ?? "").split(",")) this.#givenUp.add(messageId);
    this.#savedAnchor = pending === undefined ? undefined : Number(pending);
    this.#unlistedSince = Math.min(this.#savedAnchor ?? Infinity, this.#unlistedSince ?? Infinity, fresh);
    await this.#saveAnchor();
    await this.#pinOwnSince();
    if (this.#changesLoaded) return;
    for (const change of await this.#options.changes.list(ownerMatrixUserId, loginId)) {
      void this.#tryChangeOnce(this.#addChange(change));
    }
    this.#changesLoaded = true;
  }

  async #pinOwnSince(): Promise<void> {
    const { bridgeState, sendsOwnMessages } = this.#options;
    const { ownerMatrixUserId, loginId } = this.#login;
    if (!sendsOwnMessages) {
      await bridgeState.delete(ownerMatrixUserId, loginId, OWN_SINCE_KEY);
      return;
    }
    const saved = await bridgeState.get(ownerMatrixUserId, loginId, OWN_SINCE_KEY);
    this.#ownSince = saved === undefined ? Date.now() : Number(saved);
    if (saved === undefined) {
      await bridgeState.set(ownerMatrixUserId, loginId, OWN_SINCE_KEY, String(this.#ownSince));
    }
  }

  #isWanted({ own, messageId }: BackfillCandidate): boolean {
    if (this.#givenUp.has(messageId) || this.#skipped.has(messageId)) return false;
    return own === undefined || (this.#ownSince !== undefined && own.createdAt.getTime() >= this.#ownSince);
  }

  /** The session is up. Returns what ends its work. */
  public attach(client: ThreemaBridgeClient): () => Promise<void> {
    const { backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
    const { loginId } = this.#login;
    const session: RunningSession = {
      client,
      stopped: false,
      canPass: false,
      backlogProcessed: false,
      passing: false,
      lastPassComplete: false,
      lastPassAt: 0,
      waitsForHomeserver: false,
      dueAt: Infinity
    };
    this.#session = session;
    this.#repeats = this.#returns = 0;

    const start = () => {
      session.canPass = true;
      this.#schedule(session, Date.now());
    };
    const timeout = setTimeout(() => {
      // The observer skips old messages, so whatever arrives from here on needs a second pass.
      this.#logger.warn({ loginId, backlogTimeoutMs }, "Threema backlog not complete yet; backfilling what is there");
      start();
    }, backlogTimeoutMs);
    // Without a complete backlog, a receipt may cover a message the owner has not seen. But not for ever.
    const receiptTimeout = setTimeout(() => {
      this.#backlogListed = true;
      this.#releaseWaiting();
    }, backlogTimeoutMs * RECEIPT_TIMEOUT_FACTOR);
    receiptTimeout.unref();
    client.waitForBacklogProcessed().then(
      () => {
        if (session.stopped) return;
        clearTimeout(timeout);
        clearTimeout(receiptTimeout);
        session.backlogProcessed = true;
        start();
      },
      (err: unknown) => {
        if (!session.stopped) this.#logger.warn({ err, loginId }, "Waiting for the Threema backlog failed");
      }
    );

    let stopping: Promise<unknown> | undefined;
    return async () => {
      session.stopped = true;
      clearTimeout(timeout);
      clearTimeout(receiptTimeout);
      clearTimeout(session.timer);
      if (this.#session === session) this.#session = undefined;
      await (stopping ??= Promise.race([
        Promise.allSettled(this.#inFlight),
        delay(STOP_TIMEOUT_MS, undefined, { ref: false })
      ]));
    };
  }

  public async deliver(message: IncomingThreemaMessageEvent): Promise<void> {
    const { conversationTag, messageId, mediaPending } = message;
    if (message.own !== undefined && !this.#isWanted(message)) return;
    if (mediaPending) {
      await this.#uninterrupted(this.#expectFile(message));
      return;
    }
    // One after the other in each chat: if a message fails, the next one must not have overtaken it. An
    // announced file is late anyway, so the others do not wait for its upload either.
    const isLate = this.#missing.has(messageId);
    const previous = this.#sending.get(conversationTag);
    const step = (async () => {
      await previous?.catch(() => {}); // reported by its own call
      const inOrder = !this.#backlogListed || [...this.#missing.values()].some(({ downloading }) => !downloading);
      await (inOrder ? this.#deliverInOrder(message) : this.#deliverNow(message));
    })();
    if (!isLate) this.#sending.set(conversationTag, step);
    const arrived = this.#expect(messageId);
    try {
      await this.#uninterrupted(step);
    } finally {
      if (this.#sending.get(conversationTag) === step) this.#sending.delete(conversationTag);
      arrived();
    }
  }

  /** The message counts as missing until its file is downloaded. Passes ask for it, in case it is not delivered. */
  async #expectFile(message: IncomingThreemaMessageEvent): Promise<void> {
    this.#addMissing(message, describeSender(message)).downloading = true;
    const session = this.#session;
    if (session?.dueAt === Infinity && !session.passing) this.#scheduleRepeat(session);
    await this.#saveAnchor();
  }

  async #deliverNow(message: IncomingThreemaMessageEvent): Promise<void> {
    const { conversationTag, messageId } = message;
    // The owner has not seen the file that comes now. What they read from here on may be this one.
    if (this.#missing.has(messageId) && message.own === undefined) this.#heldReadReceipts.delete(conversationTag);
    try {
      if (await this.#send(message)) this.#bridged++;
      if (this.#missing.delete(messageId)) await this.#saveAnchor();
    } catch (err) {
      const { loginId } = this.#login;
      this.#logger.error(
        { ...describeError(err), loginId, messageId },
        "Sending a Threema message to Matrix failed; it is repeated"
      );
      const missing = this.#addMissing(message, describeSender(message));
      missing.downloading = false;
      if (wasRefused(err)) this.#countAttempt(missing);
      const session = this.#session;
      // A running pass sees at its end that this message is missing.
      if (session?.dueAt === Infinity && !session.passing) this.#scheduleRepeat(session);
      await this.#saveAnchor();
    }
  }

  /** For later: a pass sends all missing messages in the order they were received. */
  async #deliverInOrder(message: IncomingThreemaMessageEvent): Promise<void> {
    this.#addMissing(message, describeSender(message));
    const session = this.#session;
    if (session !== undefined && !session.waitsForHomeserver) {
      // A message that is only late for the pass over the backlog does not wait: usually nothing failed.
      const pause = this.#backlogListed || !session.backlogProcessed ? this.#retryDelayMs : 0;
      this.#schedule(session, Math.max(Date.now(), session.lastPassAt + pause));
    }
    await this.#saveAnchor();
  }

  /** Returns false if the message is skipped. */
  async #send(message: IncomingThreemaMessageEvent): Promise<boolean> {
    const incomingText = this.#options.getIncomingText();
    const sent = await dispatchIncomingThreemaMessage({ incomingText, ...this.#login, message });
    if (!sent) this.#skipped.add(message.messageId);
    this.#waiting.get(message.messageId)?.();
    return sent;
  }

  #addMissing({ messageId, conversationTag, receivedAt }: BackfillCandidate, from?: string): MissingMessage {
    let missing = this.#missing.get(messageId);
    if (missing === undefined) {
      missing = {
        conversationTag,
        receivedAt,
        from: conversationTag.replace(/^contact-/, ""),
        attempts: 0,
        countedAt: -Infinity,
        endedPass: false,
        downloading: false,
        bridgedBefore: this.#bridged
      };
      this.#missing.set(messageId, missing);
    }
    if (from !== undefined) missing.from = from;
    return missing;
  }

  /** Returns true if it is to be given up. */
  #countAttempt(failed: Attempts): boolean {
    if (Date.now() - failed.countedAt >= this.#retryDelayMs * ATTEMPT_SPACING_FACTOR) {
      failed.attempts++;
      failed.bridgedBefore = this.#bridged;
      failed.countedAt = Date.now();
    }
    return failed.attempts >= MAX_ATTEMPTS;
  }

  // --- Passes ---

  #scheduleRepeat(session: RunningSession): void {
    this.#schedule(session, Date.now() + this.#pause(this.#repeats++));
  }

  #pause(repeats: number): number {
    return this.#retryDelayMs * Math.min(2 ** repeats, MAX_RETRY_FACTOR);
  }

  /**
   * The pauses begin again. An overloaded homeserver can return again and again without taking a message, so each
   * time the next pass is a longer pause away from the last one.
   */
  public homeserverReturned(): void {
    const session = this.#session;
    if (session?.waitsForHomeserver !== true) return;
    session.waitsForHomeserver = false;
    this.#repeats = this.#returns++;
    this.#schedule(session, Math.max(Date.now(), session.lastPassAt + this.#pause(this.#repeats)));
  }

  /** An earlier pass that is already due stays. */
  #schedule(session: RunningSession, at: number): void {
    session.dueAt = Math.min(session.dueAt, at);
    if (session.passing || session.stopped || !session.canPass) return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.#startPass(session), Math.max(session.dueAt - Date.now(), 0));
    session.timer.unref();
  }

  #startPass(session: RunningSession): void {
    clearTimeout(session.timer);
    session.lastPass = this.#pass(session);
  }

  public async catchUp(conversationId: string): Promise<void> {
    if (this.#firstPass !== undefined) {
      const { backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
      const { signal } = this.#firstPass;
      const timeoutMs = backlogTimeoutMs * FIRST_PASS_TIMEOUT_FACTOR;
      await delay(timeoutMs, undefined, { signal, ref: false }).catch(() => {}); // the pass is over
      this.#endFirstPass(); // the next events do not wait as long again
    }
    const sending = this.#sending.get(conversationId)?.catch(() => {}); // reported by its own call
    if (sending) await Promise.race([sending, delay(CATCH_UP_TIMEOUT_MS, undefined, { ref: false })]);
    const session = this.#session;
    if (session?.canPass !== true || !this.#isMissingIn(conversationId)) return;
    if (!session.passing && !session.waitsForHomeserver) this.#startPass(session);
    // A long pass goes on alone.
    await Promise.race([session.lastPass, delay(CATCH_UP_TIMEOUT_MS, undefined, { ref: false })]);
    if (this.#isMissingIn(conversationId) && !session.lastPassComplete) {
      throw new HomeserverUnavailableError("older messages of the chat are still missing");
    }
  }

  #endFirstPass(): void {
    this.#firstPass?.abort();
    this.#firstPass = undefined;
  }

  async #pass(session: RunningSession): Promise<void> {
    session.passing = true;
    session.lastPassComplete = false;
    session.lastPassAt = Date.now();
    const { dueAt } = session;
    session.dueAt = Infinity;
    const coversBacklog = session.backlogProcessed;
    let repeat = true;
    try {
      const result: PassResult = { bridged: 0, ended: false, homeserverAway: false };
      await this.#sendMissing(session, coversBacklog, result);
      await this.#repeatChanges(session, result);
      if (result.bridged > 0) this.#returns = 0;
      if (result.homeserverAway) session.waitsForHomeserver = true;
      else this.homeserverReturned(); // this pass can be faster than the regular question
      repeat = this.#missing.size > 0 || [...this.#changes].some(({ repeated }) => repeated);
      if (!repeat) {
        this.#repeats = 0;
        if (coversBacklog === session.backlogProcessed) session.dueAt = Infinity;
      }
    } catch (err) {
      if (session.stopped) return;
      this.#logger.warn({ err, loginId: this.#login.loginId }, "Bringing missing messages to Matrix was interrupted");
    }
    session.passing = false;
    this.#endFirstPass();
    // If catchUp started this pass early, the pause goes on as before and does not get longer.
    if (repeat && dueAt !== Infinity && dueAt > Date.now()) this.#schedule(session, dueAt);
    else if (repeat) this.#scheduleRepeat(session);
    else if (session.dueAt !== Infinity) this.#schedule(session, session.dueAt);
    if (!this.#options.homeserver.isAway) this.homeserverReturned(); // before this pass knew that it was away
    this.#releaseWaiting();
  }

  async #sendMissing(session: RunningSession, coversBacklog: boolean, result: PassResult): Promise<void> {
    const since = this.#anchor();
    if (since === undefined) return;
    this.#unlistedSince = since; // until the end of this pass
    const known = [...this.#missing.keys()];
    const { candidates, complete } = await session.client.listBackfillCandidates(since);
    assertRunning(session);
    if (complete) {
      const listed = new Set(candidates.map(({ messageId }) => messageId));
      for (const messageId of known) if (!listed.has(messageId)) this.#missing.delete(messageId); // deleted in Threema
    }

    const failures: { readonly messageId: string; readonly missing: MissingMessage; readonly err: unknown }[] = [];
    /** Chats in which nothing more is sent in this pass. */
    const heldUp = new Set<string>();
    let downloading = false;
    for (const candidate of candidates) {
      const { conversationTag, messageId } = candidate;
      if (!this.#isWanted(candidate)) continue;
      if (await this.#isBridged(candidate)) {
        this.#missing.delete(messageId);
        continue;
      }
      if (result.ended || heldUp.has(conversationTag)) {
        this.#addMissing(candidate);
        continue;
      }
      assertRunning(session);
      const fetched = await session.client.fetchBackfillMessage(conversationTag, messageId);
      assertRunning(session);
      if (fetched.status === "downloading") {
        this.#addMissing(candidate).downloading = downloading = true;
        continue;
      }
      try {
        if (fetched.status === "failed") throw new MessageNotReadableError(fetched.reason);
        // The user has not seen this message yet. What they read from here on may be this one.
        if (candidate.own === undefined) this.#heldReadReceipts.delete(conversationTag);
        const message = fetched.status === "media-gone" ? withMediaNotice(fetched) : fetched.message;
        const sent = await this.#uninterrupted(this.#send(message));
        this.#missing.delete(messageId);
        if (!sent) continue;
        result.bridged++;
        this.#bridged++;
      } catch (err) {
        assertRunning(session);
        const from = fetched.status === "failed" ? undefined : describeSender(fetched.message);
        const missing = this.#addMissing(candidate, from);
        missing.downloading = false;
        failures.push({ messageId, missing, err });
        this.#logger.error(
          { ...describeError(err), loginId: this.#login.loginId, messageId },
          "Sending a missing message failed"
        );
        const aboutMessageItself = wasRefused(err) || err instanceof MessageNotReadableError;
        if (!aboutMessageItself && this.#isUnsteady()) heldUp.add(conversationTag);
        await this.#endPassIfNoAnswer(err, missing, result);
      }
    }

    session.lastPassComplete = !result.ended && heldUp.size === 0;
    // Nothing tells when the download is over, so do not wait too long.
    if (downloading) this.#repeats = Math.min(this.#repeats, 2);

    const givenUp: MissingMessage[] = [];
    for (const { messageId, missing, err } of failures) {
      // A failed download can take several passes, and other messages do not wait for it.
      const othersGotThrough =
        err instanceof MessageNotReadableError ? this.#bridged > missing.bridgedBefore : result.bridged > 0;
      if (!(wasRefused(err) || othersGotThrough) || !this.#countAttempt(missing)) continue;
      this.#logger.error({ err, loginId: this.#login.loginId, messageId }, "Giving up sending a message to Matrix");
      this.#missing.delete(messageId);
      this.#givenUp.add(messageId);
      givenUp.push(missing);
    }
    assertRunning(session);
    if (givenUp.length > 0) {
      this.#reportGivenUp(givenUp);
      await this.#uninterrupted(this.#saveGivenUp());
    }
    if (coversBacklog) {
      this.#backlogListed = true;
      if (complete) this.#unlistedSince = undefined;
    }
    await this.#uninterrupted(this.#saveAnchor());
    const fields = {
      loginId: this.#login.loginId,
      bridged: result.bridged,
      missing: this.#missing.size,
      givenUp: givenUp.length,
      listComplete: complete,
      total: candidates.length
    };
    const gaps = [
      ...(this.#missing.size > 0 ? [`${countMessages(this.#missing.size)} still missing`] : []),
      ...(givenUp.length > 0 ? [`gave up on ${countMessages(givenUp.length)}`] : []),
      ...(complete ? [] : ["not all messages could be listed"])
    ];
    const text = gaps.length > 0 ? `Backfill pass ended, ${gaps.join(", ")}` : "Backfill pass complete";
    // A file that is still downloading is missing too, but nothing failed.
    const failed = failures.length > 0 || !complete || [...this.#missing.values()].some((m) => !m.downloading);
    this.#logger[failed ? "warn" : "info"](fields, text);
  }

  /**
   * Later messages must not overtake one that got no answer while the homeserver is away. But if only this one
   * gets none (for example a file a proxy cuts off), it must not block them forever.
   */
  async #endPassIfNoAnswer(err: unknown, failed: Attempts, result: PassResult): Promise<void> {
    if (!gotNoAnswer(err)) return;
    const aboutThisOne = !concernsBridge(err) && (await this.#options.homeserver.isUp());
    result.ended = !aboutThisOne || !failed.endedPass;
    if (aboutThisOne) failed.endedPass = true;
    else result.homeserverAway = this.#options.homeserver.isAway;
  }

  #isUnsteady(): boolean {
    return this.#options.homeserver.isUnsteady(this.#retryDelayMs * KEEP_ORDER_FACTOR);
  }

  /** So that a restart does not try them again. Only the newest: later passes start after the older ones. */
  async #saveGivenUp(): Promise<void> {
    const { ownerMatrixUserId, loginId } = this.#login;
    const newest = [...this.#givenUp].slice(-MAX_SAVED_GIVEN_UP).join(",");
    await this.#options.bridgeState.set(ownerMatrixUserId, loginId, GIVEN_UP_KEY, newest);
  }

  async #isBridged({ messageId, own }: BackfillCandidate): Promise<boolean> {
    const { eventStore } = this.#options;
    const { ownerMatrixUserId, loginId } = this.#login;
    if (own === undefined) return await eventStore.hasEventForThreemaMessage(ownerMatrixUserId, loginId, messageId);
    // It can be from Matrix too.
    return (await eventStore.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, messageId)) !== undefined;
  }

  #reportGivenUp(givenUp: readonly MissingMessage[]): void {
    const { ownerMatrixUserId, loginId } = this.#login;
    const lines = givenUp.map(({ from, receivedAt }) => `- ${from}, ${describeTime(receivedAt)}`);
    const body =
      "⚠️ Some messages could not be brought to Matrix, even after several attempts. " +
      `You can read them in the Threema app:\n${lines.join("\n")}`;
    this.#options.notifyOwner(ownerMatrixUserId, body).catch((err: unknown) => {
      this.#logger.error({ err, loginId }, "Could not report messages that were given up");
    });
  }

  // --- Anchor ---

  /** Everything received up to here is bridged or given up. */
  #anchor(): number | undefined {
    let anchor = this.#unlistedSince ?? Infinity;
    for (const { receivedAt } of this.#missing.values()) anchor = Math.min(anchor, receivedAt.getTime() - 1);
    return anchor === Infinity ? undefined : anchor;
  }

  /** One write at a time, each with the state it finds, so the last one always leaves the current anchor. */
  #saveAnchor(): Promise<void> {
    const { bridgeState } = this.#options;
    const { ownerMatrixUserId, loginId } = this.#login;
    const save = async () => {
      const anchor = this.#anchor();
      if (anchor === this.#savedAnchor) return;
      if (anchor === undefined) await bridgeState.delete(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY);
      else await bridgeState.set(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY, String(anchor));
      this.#savedAnchor = anchor;
    };
    return (this.#saving = this.#saving.then(save, save));
  }

  async #uninterrupted<T>(step: Promise<T>): Promise<T> {
    this.#inFlight.add(step);
    try {
      return await step;
    } finally {
      this.#inFlight.delete(step);
    }
  }

  // --- Changes to a message ---

  public async deliverChange(incoming: IncomingContactChange): Promise<void> {
    const { kind, threemaMessageId } = incoming;
    // Only the last edit counts, and none any more after a deletion, nor a reaction.
    const replaced = [...this.#changes].filter(
      (change) =>
        change.threemaMessageId === threemaMessageId && (kind === "delete" || (kind === "edit" && change.kind === kind))
    );
    const newest = [...this.#changes].at(-1)?.createdAt.getTime() ?? 0;
    const change = this.#addChange({
      ...incoming,
      ...this.#login,
      changeId: randomUUID(),
      createdAt: new Date(Math.max(Date.now(), newest + 1)) // also gives the order after a restart
    });
    for (const old of replaced) this.#changes.delete(old);
    const save = async () => {
      await this.#options.changes.add(change);
      for (const { changeId } of replaced) await this.#options.changes.delete(changeId);
    };
    await this.#uninterrupted(save()).catch((err: unknown) => {
      this.#logger.error(
        { err, ...this.#describeChange(change) },
        "Could not save a change to a message; it is lost if the bridge restarts before it is in Matrix"
      );
    });
    await this.#tryChangeOnce(change);
  }

  #addChange(change: ContactChange & IncomingContactChange): PendingChange {
    const { ownerMatrixUserId, loginId } = this.#login;
    const pending: PendingChange = {
      ...change,
      ownerMatrixUserId,
      loginId,
      repeated: false,
      attempts: 0,
      countedAt: -Infinity,
      endedPass: false,
      bridgedBefore: this.#bridged
    };
    this.#changes.add(pending);
    return pending;
  }

  /** As soon as its message is in Matrix. If it fails, the passes go on. */
  async #tryChangeOnce(change: PendingChange): Promise<void> {
    const attempt = async () => {
      const session = this.#session;
      if (session === undefined || session.waitsForHomeserver || this.#hasToWait(change)) return;
      await this.#sendChange(change, session);
    };
    await this.afterMessage(change.threemaMessageId, attempt, Infinity).catch((err: unknown) => {
      this.#logger.error({ err, ...this.#describeChange(change) }, "Waiting for the message of a change failed");
    });
    change.repeated = true;
    const session = this.#session;
    if (this.#changes.has(change) && session?.dueAt === Infinity && !session.passing) this.#scheduleRepeat(session);
  }

  /** A reaction and its withdrawal must arrive in this order. */
  #hasToWait(change: PendingChange): boolean {
    if (change.emoji === undefined) return false;
    const same = [...this.#changes].find(
      ({ threemaMessageId, senderIdentity, emoji }) =>
        threemaMessageId === change.threemaMessageId &&
        senderIdentity === change.senderIdentity &&
        emoji === change.emoji
    );
    return same !== undefined && same !== change;
  }

  async #repeatChanges(session: RunningSession, result: PassResult): Promise<void> {
    const failures: { readonly change: PendingChange; readonly err: unknown }[] = [];
    for (const change of this.#changes) {
      if (result.ended) break;
      if (!change.repeated || this.#mayStillCome(change.threemaMessageId) || this.#hasToWait(change)) continue;
      assertRunning(session);
      const failure = await this.#sendChange(change, session);
      assertRunning(session);
      if (failure === undefined) {
        result.bridged++;
        continue;
      }
      failures.push({ change, err: failure.err });
      await this.#endPassIfNoAnswer(failure.err, change, result);
      // An error of the homeserver itself, although it is up: from now on, a deletion may leave edits behind.
      if (!gotNoAnswer(failure.err) && !this.#isUnsteady()) change.endedPass = true;
    }
    for (const { change, err } of failures) {
      // Nothing waits for a change, so the others mostly get through outside of the passes.
      const othersGotThrough = this.#bridged > change.bridgedBefore;
      const aboutThisOne = wasRefused(err) || err instanceof MessageNotReadableError || othersGotThrough;
      if (aboutThisOne && this.#changes.has(change) && this.#countAttempt(change))
        await this.#giveUpChange(change, err);
    }
  }

  /** Returns what went wrong, if anything. */
  async #sendChange(change: PendingChange, session: RunningSession): Promise<{ readonly err: unknown } | undefined> {
    try {
      const edit = change.kind === "edit" ? (change.edit ?? (await readEdit(session.client, change))) : undefined;
      if (session.stopped) return { err: new Error("Session stopped") };
      if (!this.#changes.has(change)) return undefined; // replaced in the meantime
      const step = async () => {
        await this.#routeChange(change, edit);
        this.#bridged++;
        await this.#removeChange(change);
      };
      await this.#uninterrupted(step());
      return undefined;
    } catch (err) {
      this.#logger.error(
        { ...describeError(err), ...this.#describeChange(change) },
        "Bringing a change to a message to Matrix failed; it is repeated"
      );
      return { err };
    }
  }

  async #routeChange(change: PendingChange, edit: IncomingContactChange["edit"]): Promise<void> {
    const router = this.#options.getIncomingText();
    const event = {
      ...this.#login,
      threemaConversationId: change.threemaConversationId,
      senderThreemaIdentity: change.senderIdentity,
      targetThreemaMessageId: change.threemaMessageId
    };
    const { kind, emoji = "" } = change;
    if (kind === "delete")
      await router.routeIncomingDelete({ ...event, mayLeaveEdits: change.endedPass && !this.#isUnsteady() });
    else if (kind === "edit") await router.routeIncomingEdit({ ...event, newText: "", ...edit });
    else await router.routeIncomingReaction({ ...event, action: kind, emoji, transactionId: change.changeId });
  }

  async #removeChange(change: PendingChange): Promise<void> {
    this.#changes.delete(change);
    await this.#options.changes.delete(change.changeId).catch((err: unknown) => {
      this.#logger.error({ err, ...this.#describeChange(change) }, "Could not forget a change that is done");
    });
  }

  async #giveUpChange(change: PendingChange, err: unknown): Promise<void> {
    this.#logger.error({ err, ...this.#describeChange(change) }, "Giving up bringing a change to a message to Matrix");
    await this.#removeChange(change);
    if (change.kind !== "delete") return;
    const { ownerMatrixUserId, loginId } = this.#login;
    const chat = change.threemaConversationId.startsWith("group-") ? "a group" : "your chat";
    const body =
      `⚠️ ${change.senderIdentity} deleted a message in ${chat} (${describeTime(change.createdAt)}), but it could ` +
      "not be deleted in Matrix, even after several attempts. It can still be read there.";
    this.#options.notifyOwner(ownerMatrixUserId, body).catch((error: unknown) => {
      this.#logger.error({ err: error, loginId }, "Could not report a deletion that was given up");
    });
  }

  #describeChange({ kind, threemaMessageId }: PendingChange) {
    return { loginId: this.#login.loginId, change: kind, messageId: threemaMessageId };
  }

  // --- What refers to a message ---

  #expect(messageId: string): () => void {
    this.#underway.add(messageId);
    return () => {
      this.#underway.delete(messageId);
      this.#releaseWaiting();
    };
  }

  public async afterMessage(messageId: string, task: () => Promise<void>, timeoutMs?: number): Promise<void> {
    const { backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
    const deadline = Date.now() + (timeoutMs ?? backlogTimeoutMs * RECEIPT_TIMEOUT_FACTOR);
    const previous = this.#tasks.get(messageId);
    const step = (async () => {
      await previous?.catch(() => {}); // reported by its own call
      await this.#untilSettled(messageId, deadline);
      await task();
    })();
    this.#tasks.set(messageId, step);
    try {
      await step;
    } finally {
      if (this.#tasks.get(messageId) === step) this.#tasks.delete(messageId);
    }
  }

  async #untilSettled(messageId: string, deadline: number): Promise<void> {
    if (!this.#mayStillCome(messageId)) return;
    const { ownerMatrixUserId, loginId } = this.#login;
    let timer: NodeJS.Timeout | undefined;
    const settled = new Promise<boolean>((resolve) => {
      this.#waiting.set(messageId, () => resolve(true));
      if (deadline === Infinity) return;
      timer = setTimeout(() => resolve(false), Math.max(deadline - Date.now(), 0)).unref();
    });
    try {
      const { eventStore } = this.#options;
      if ((await eventStore.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, messageId)) !== undefined) {
        return;
      }
      if (await settled) return;
      this.#logger.warn({ loginId, messageId }, "A Threema message is still not in Matrix; what refers to it is lost");
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(messageId);
    }
  }

  /** Until the backlog is listed, any message can be in it. */
  #mayStillCome(messageId: string): boolean {
    return !this.#backlogListed || this.#underway.has(messageId) || this.#missing.has(messageId);
  }

  #releaseWaiting(): void {
    for (const [messageId, release] of this.#waiting) if (!this.#mayStillCome(messageId)) release();
    this.#passOnReadReceipts();
  }

  // --- Read receipts ---

  public holdReadReceipt(conversationId: string): boolean {
    if (!this.#hasUnsentMessages(conversationId)) return false;
    this.#heldReadReceipts.add(conversationId);
    return true;
  }

  #hasUnsentMessages(conversationId: string): boolean {
    return !this.#backlogListed || this.#sending.has(conversationId) || this.#isMissingIn(conversationId);
  }

  #isMissingIn(conversationId: string): boolean {
    for (const { conversationTag } of this.#missing.values()) if (conversationTag === conversationId) return true;
    return false;
  }

  #passOnReadReceipts(): void {
    const client = this.#session?.client;
    if (client === undefined) return;
    for (const conversationId of this.#heldReadReceipts) {
      if (this.#hasUnsentMessages(conversationId)) continue;
      this.#heldReadReceipts.delete(conversationId);
      client.markRead({ conversationId }).catch((err: unknown) => {
        this.#logger.warn({ err, loginId: this.#login.loginId }, "Failed to pass on a held read receipt to Threema");
      });
    }
  }
}

/** A stopped session must not touch Matrix or the anchor. */
function assertRunning(session: RunningSession): void {
  if (session.stopped) throw new Error("Session stopped");
}

function countMessages(count: number): string {
  return count === 1 ? "1 message" : `${count} messages`;
}

function describeTime(time: Date): string {
  return `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** After a restart: an edit is stored without its text. */
async function readEdit(client: ThreemaBridgeClient, change: ContactChange): Promise<IncomingContactChange["edit"]> {
  const result = await client.fetchBackfillMessage(change.threemaConversationId, change.threemaMessageId);
  if (result.status === "ok" && result.message.media !== undefined) {
    const { caption = "", fileName } = result.message.media;
    return { newText: caption, media: { fileName } };
  }
  if (result.status === "ok") return { newText: result.message.body ?? "" };
  if (result.status === "media-gone") return { newText: result.message.body ?? "", media: {} };
  throw new MessageNotReadableError(result.status === "failed" ? result.reason : "its file is still being downloaded");
}

function describeSender({ senderName, senderIdentity, groupName, own }: IncomingThreemaMessageEvent): string {
  if (own !== undefined)
    return groupName === undefined ? `You to ${senderName ?? senderIdentity}` : `You in ${groupName}`;
  const sender = senderName ?? senderIdentity ?? "Unknown";
  return groupName === undefined ? sender : `${sender} in ${groupName}`;
}

/** Nothing can be sent at the moment, as far as one can tell from this error. */
function gotNoAnswer(err: unknown): boolean {
  if (err instanceof MessageNotReadableError || wasRefused(err)) return false;
  return responseOf(err).errcode === undefined || concernsBridge(err);
}

/** The homeserver does not accept the bridge, or limits it. */
function concernsBridge(err: unknown): boolean {
  const { status } = responseOf(err);
  return status === 401 || status === 429;
}

/** Stands in for a file the server no longer has, so that the message itself is not lost silently. */
function withMediaNotice({ message, mediaType }: Extract<BackfillFetchResult, { status: "media-gone" }>) {
  const notice = `[Media unavailable: this ${mediaType} is no longer on the Threema server]`;
  return { ...message, body: message.body ? `${notice}\n${message.body}` : notice };
}
