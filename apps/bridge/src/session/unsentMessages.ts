import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { isTextTooLong } from "../matrix/AppServiceTextMessageRouter.js";
import { describeError, responseOf, wasRefused } from "../matrix/homeserverErrors.js";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import type { UserLogin } from "../storage/user-logins.js";
import type { MessageToSendAgain, ThreemaBridgeClient, UnsentMessage } from "../threema/ThreemaBridgeClient.js";
import { withTimeout } from "../worker/ChildWorkerClient.js";

/** bridge_state key: JSON array with the IDs of the unsent messages that are done: no notice, and not sent again. */
const REPORTED_KEY = "reported_unsent_messages";
/** bridge_state key: JSON object, how often a message was sent again. */
const ATTEMPTS_KEY = "unsent_attempts";
/** bridge_state key: JSON array of {@link StoredNotice}. */
const NOTICES_KEY = "unsent_notices";
const HOUR_MS = 3600 * 1000;
const MAX_AGE_TO_SEND_MS = 24 * HOUR_MS;
const MAX_AGE_TO_REPORT_MS = 7 * 24 * HOUR_MS;
const MAX_ATTEMPTS = 3;
const MAX_LINES = 50;
/** The backlog can contain the confirmation that a message was delivered. */
const DEFAULT_BACKLOG_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
const DEFAULT_MATRIX_TIMEOUT_MS = 10_000;
/** Shorter than the 3 s that a new message waits in the worker. */
const DEFAULT_FIRST_ANSWERS_MS = 2500;
/** The bridge saves the event of a message only after Threema took it. */
const MAX_LOOKUPS = 3;

type LoginKey = Pick<UserLogin, "ownerMatrixUserId" | "loginId">;
type Client = Pick<
  ThreemaBridgeClient,
  "listUnsentMessages" | "waitForBacklogProcessed" | "sendMessagesAgain" | "deleteMessage"
>;

export interface UnsentMessagesOptions {
  readonly events: Pick<BridgeEventStore, "getMatrixEventIdForThreemaMessage" | "hasEventForMatrixMessage">;
  readonly portals: Pick<PortalStore, "getPortalByConversation">;
  readonly bridgeState: Pick<BridgeStateStore, "get" | "set">;
  readonly getEvent: (roomId: string, eventId: string) => Promise<unknown>;
  /** The answer of the `/relations` endpoint: the edits of this event, newest first. */
  readonly getEdits: (roomId: string, eventId: string) => Promise<unknown>;
  /** The homeserver drops a notice that it already has with the same transaction ID. */
  readonly sendNotice: (roomId: string, body: string, transactionId: string) => Promise<void>;
  readonly getManagementRoom: (login: LoginKey) => Promise<string>;
  readonly logger: Pick<Logger, "info" | "warn">;
  readonly backlogTimeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly matrixTimeoutMs?: number;
  readonly firstAnswersMs?: number;
}

/** Why a message is not sent (again). `not-sent`: no recipient can have it. */
type Reason = "too-old" | "not-sent" | "unconfirmed";

interface Session {
  readonly login: LoginKey;
  readonly client: Client;
  readonly signal: AbortSignal;
  /** Messages that are not sent again, for the notice. */
  readonly toReport: Map<string, Reason>;
  /** How often no event was found for a message that was given up. */
  readonly lookups: Map<string, number>;
  /** Starts the next check at once. */
  wake: { readonly promise: Promise<void>; readonly resolve: () => void };
}

/** Saved before it is sent and repeated unchanged, as the homeserver may have it although the answer was lost. */
interface StoredNotice {
  /** Absent for the management room. */
  readonly roomId?: string;
  readonly messageIds: readonly string[];
  readonly body: string;
  readonly transactionId: string;
}

interface State {
  reported: string[];
  attempts: Record<string, number>;
  notices: StoredNotice[];
}

interface Candidate {
  readonly message: UnsentMessage;
  readonly roomId: string;
  readonly eventId: string;
}

type Answer = "deleted" | "gone" | "no-answer" | { readonly newText: string | undefined };

interface MatrixEvent {
  readonly sender?: string;
  readonly origin_server_ts?: number;
  readonly content?: { readonly msgtype?: string; readonly "m.new_content"?: { readonly body?: unknown } };
  readonly unsigned?: {
    readonly redacted_because?: unknown;
    readonly "m.relations"?: { readonly "m.replace"?: MatrixEvent };
  };
}

/**
 * Threema's queue of outgoing messages is only in memory. This sends the messages from Matrix again that were still in
 * it when an earlier session of the login ended, unless they were deleted in Matrix or are too old. It tells the user,
 * once per message, which ones are not sent again, and which ones the current session gave up.
 */
export class UnsentMessages {
  readonly #options: UnsentMessagesOptions;
  readonly #sessions = new Map<string, Session>();
  /** Per login, one after the other: reports, and changes of the state. */
  readonly #reports = new Map<string, Promise<void>>();
  readonly #changes = new Map<string, Promise<unknown>>();

  public constructor(options: UnsentMessagesOptions) {
    this.#options = options;
  }

  /** For a session that has just started. To be ended with the returned function. */
  public start(login: LoginKey, client: Client): () => void {
    const ended = new AbortController();
    const session: Session = {
      login,
      client,
      signal: ended.signal,
      toReport: new Map(),
      lookups: new Map(),
      wake: createWake()
    };
    this.#sessions.set(login.loginId, session);
    void this.#sendAgain(session);
    // Without the backlog, the notice is still right, but may name a message that was delivered.
    const { backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
    this.#enqueueReport(session, () =>
      withTimeout(client.waitForBacklogProcessed(), backlogTimeoutMs, "no backlog in time").catch(() => {})
    );
    return () => ended.abort();
  }

  /** The current session of the login gave up a message. */
  public onMessageGivenUp(loginId: string): void {
    const session = this.#sessions.get(loginId);
    if (session !== undefined) this.#enqueueReport(session);
  }

  /** A new message waits. It came from the homeserver, so that one probably answers again. */
  public onCheckNeeded(loginId: string): void {
    this.#sessions.get(loginId)?.wake.resolve();
  }

  /** Resolves once the attempt is saved. */
  public async onSendingAgain(loginId: string, messageId: string): Promise<void> {
    const session = this.#sessions.get(loginId);
    if (session === undefined) return;
    await this.#change(session.login, ({ attempts }) => {
      attempts[messageId] = (attempts[messageId] ?? 0) + 1;
    });
  }

  // --- Sending again -------------------------------------------------------------------------------------------------

  async #sendAgain(session: Session): Promise<void> {
    const { login, signal } = session;
    const { logger, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = this.#options;
    for (let isFirst = true; !signal.aborted; isFirst = false) {
      session.wake = createWake();
      try {
        if (await this.#check(session, isFirst)) return;
      } catch (err) {
        if (signal.aborted) return;
        logger.warn({ ...describeError(err), loginId: login.loginId }, "Could not check unsent messages; trying again");
      }
      const timer = new AbortController();
      const pause = delay(retryDelayMs, undefined, { ref: false, signal: AbortSignal.any([signal, timer.signal]) });
      await Promise.race([pause.catch(() => {}), session.wake.promise]);
      timer.abort();
    }
  }

  /** False if the homeserver did not answer for all of them. */
  async #check(session: Session, isFirst: boolean): Promise<boolean> {
    const { login, client, signal, toReport } = session;
    const { loginId } = login;
    const { logger, firstAnswersMs = DEFAULT_FIRST_ANSWERS_MS } = this.#options;

    const { messages: listed, complete } = await client.listUnsentMessages();
    const { attempts } = await this.#change(login, (state) => {
      if (!isFirst || !complete) return;
      const ids = new Set(listed.map(({ messageId }) => messageId));
      state.attempts = Object.fromEntries(Object.entries(state.attempts).filter(([messageId]) => ids.has(messageId)));
    });
    const candidates = await this.#findCandidates(session, listed);

    const answers = new Map<Candidate, Answer>();
    const errors: unknown[] = [];
    const asked = Promise.all(
      candidates.map(async (candidate) => {
        try {
          answers.set(candidate, await this.#ask(candidate));
        } catch (err) {
          errors.push(err);
          answers.set(candidate, "no-answer");
        }
      })
    );

    const open = new Set(candidates);
    const handOver = async () => {
      if (signal.aborted) return;
      const messages: MessageToSendAgain[] = [];
      const done: string[] = [];
      for (const candidate of [...open]) {
        const { conversationTag, messageId, createdAt } = candidate.message;
        const answer = answers.get(candidate);
        if (answer === undefined) continue;
        if (isOlderThan(createdAt, MAX_AGE_TO_SEND_MS)) {
          // Also without an answer, as the homeserver may never have one for this message.
          if (answer === "deleted") done.push(messageId);
          else toReport.set(messageId, "too-old");
        } else if (answer === "no-answer") continue;
        else if (answer === "deleted")
          void this.#delete(session, candidate.message); // some recipients may have it
        else if (answer === "gone" || (attempts[messageId] ?? 0) >= MAX_ATTEMPTS)
          toReport.set(messageId, "unconfirmed");
        else messages.push({ conversationTag, messageId, ...(answer.newText !== undefined && answer) });
        open.delete(candidate);
      }
      if (done.length > 0) await this.#change(login, ({ reported }) => void reported.push(...done));
      if (messages.length > 0) {
        logger.info({ loginId, count: messages.length }, "Sending messages again that Threema never confirmed");
      }
      const heldBackIds = [...open].map(({ message }) => message.messageId);
      await client.sendMessagesAgain(messages, heldBackIds);
    };

    await Promise.race([asked, delay(firstAnswersMs, undefined, { ref: false })]);
    await handOver();
    if (open.size > 0) {
      await asked;
      await handOver();
    }
    if (toReport.size > 0) this.#enqueueReport(session);
    if (open.size > 0) {
      logger.warn(
        { ...describeError(errors[0] ?? new Error("no answer yet")), loginId, count: open.size },
        "The homeserver does not answer for some unsent messages; holding them back"
      );
    }
    return open.size === 0;
  }

  /** The messages from Matrix that nothing was decided about yet. */
  async #findCandidates(session: Session, listed: readonly UnsentMessage[]): Promise<Candidate[]> {
    const { login, toReport } = session;
    const { ownerMatrixUserId, loginId } = login;
    const { portals, logger } = this.#options;
    const { reported, notices } = await this.#change(login);
    const known = new Set([...reported, ...notices.flatMap(({ messageIds }) => messageIds), ...toReport.keys()]);
    const candidates: Candidate[] = [];
    const old: string[] = [];
    for (const message of listed) {
      const { conversationTag, messageId, createdAt, givenUp, isBeingDeleted } = message;
      if (known.has(messageId) || givenUp !== undefined || isBeingDeleted === true) continue;
      const eventId = await this.#findEvent(login, messageId);
      if (eventId === undefined) continue; // not from the bridge
      if (isOlderThan(createdAt, MAX_AGE_TO_REPORT_MS)) {
        old.push(messageId);
        continue;
      }
      const portal = await portals.getPortalByConversation(ownerMatrixUserId, loginId, conversationTag);
      if (portal === undefined) toReport.set(messageId, "unconfirmed");
      else candidates.push({ message, roomId: portal.matrixRoomId, eventId });
    }
    if (old.length > 0) {
      await this.#change(login, (state) => void state.reported.push(...old));
      logger.info(
        { loginId, count: old.length },
        "Threema never confirmed some messages that are too old for a notice"
      );
    }
    return candidates;
  }

  /** Messages that the owner wrote on the phone are listed too, but are not the bridge's. */
  async #findEvent({ ownerMatrixUserId, loginId }: LoginKey, messageId: string): Promise<string | undefined> {
    const { events } = this.#options;
    const eventId = await events.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, messageId);
    if (eventId === undefined) return undefined;
    return (await events.hasEventForMatrixMessage(ownerMatrixUserId, loginId, eventId)) ? eventId : undefined;
  }

  /** What the user did with the message in Matrix. Fails if the homeserver does not answer. */
  async #ask({ roomId, eventId }: Candidate): Promise<Exclude<Answer, "no-answer">> {
    const { getEvent, getEdits, matrixTimeoutMs = DEFAULT_MATRIX_TIMEOUT_MS } = this.#options;
    // `withTimeout` would lose the status of an answer that is not an Error.
    const read = async (request: Promise<unknown>) => {
      const timeout = delay(matrixTimeoutMs, undefined, { ref: false }).then(() => {
        throw new Error(`no answer within ${matrixTimeoutMs} ms`);
      });
      return await Promise.race([request, timeout]);
    };
    const edits = read(getEdits(roomId, eventId));
    edits.catch(() => {});
    let event: MatrixEvent;
    try {
      event = (await read(getEvent(roomId, eventId))) as MatrixEvent;
    } catch (err) {
      // Without a Matrix error code, a proxy answered: Traefik sends 404 while the homeserver is stopped.
      const { errcode } = responseOf(err);
      if (errcode === "M_NOT_FOUND" || errcode === "M_FORBIDDEN") return "gone";
      throw err;
    }
    if (event.unsigned?.redacted_because !== undefined || event.content?.msgtype === undefined) return "deleted";

    const bundled = event.unsigned?.["m.relations"]?.["m.replace"];
    const all = bundled === undefined ? [] : [bundled];
    try {
      all.push(...(((await edits) as { readonly chunk?: readonly MatrixEvent[] }).chunk ?? []));
    } catch (err) {
      if (responseOf(err).errcode !== "M_UNRECOGNIZED") throw err; // not the old text without a word
    }
    const texts = all
      .filter(({ sender }) => sender === event.sender)
      .sort((a, b) => (b.origin_server_ts ?? 0) - (a.origin_server_ts ?? 0))
      .map(({ content }) => content?.["m.new_content"]?.body);
    // The user was told that an edit was too long, so the one before counts.
    const newText = texts.find((text) => typeof text === "string" && text.trim() !== "" && !isTextTooLong(text));
    return { newText: newText as string | undefined };
  }

  async #delete({ login, client, signal }: Session, { conversationTag, messageId }: UnsentMessage): Promise<void> {
    const { logger } = this.#options;
    const { loginId } = login;
    logger.info({ loginId, messageId }, "An unsent message was deleted in Matrix; not sending it again");
    try {
      await client.deleteMessage({ conversationId: conversationTag, threemaMessageId: messageId });
    } catch (err) {
      if (!signal.aborted) logger.warn({ err, loginId, messageId }, "Could not delete an unsent message in Threema");
    }
  }

  // --- Notices ------------------------------------------------------------------------------------------------------

  /** One after the other: a notice of the session before may still be on its way. */
  #enqueueReport(session: Session, before?: () => Promise<void>): void {
    const { loginId } = session.login;
    const running = this.#reports.get(loginId) ?? Promise.resolve();
    this.#reports.set(
      loginId,
      running.then(async () => {
        await before?.();
        await this.#repeatReport(session);
      })
    );
  }

  async #repeatReport(session: Session): Promise<void> {
    const { login, signal } = session;
    const { logger, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = this.#options;
    for (let pauseMs = retryDelayMs; !signal.aborted; pauseMs = Math.min(pauseMs * 2, MAX_RETRY_DELAY_MS)) {
      try {
        if (await this.#report(session)) return;
      } catch (err) {
        if (signal.aborted) return;
        logger.warn(
          { ...describeError(err), loginId: login.loginId },
          "Could not report unsent messages; trying again"
        );
      }
      await delay(pauseMs, undefined, { ref: false, signal }).catch(() => {});
    }
  }

  /** False if it must be tried again. */
  async #report(session: Session): Promise<boolean> {
    const isComplete = await this.#prepareNotices(session);
    const { notices } = await this.#change(session.login);
    let areAllSent = true;
    for (const notice of notices) {
      if (session.signal.aborted) return false;
      if (!(await this.#deliver(session, notice))) areAllSent = false;
    }
    return isComplete && areAllSent;
  }

  async #prepareNotices({ login, client, toReport, lookups }: Session): Promise<boolean> {
    const { ownerMatrixUserId, loginId } = login;
    const { portals } = this.#options;
    const { messages: listed, complete } = await client.listUnsentMessages();
    const listedIds = new Set(listed.map(({ messageId }) => messageId));
    const { reported, notices } = await this.#change(login);
    const known = new Set([...reported, ...notices.flatMap(({ messageIds }) => messageIds)]);

    let isComplete = true;
    const groups = new Map<string, { readonly reason: Reason; readonly roomId?: string; readonly lines: Line[] }>();
    for (const { conversationTag, messageId, createdAt, givenUp, isBeingDeleted } of listed) {
      if (known.has(messageId) || isBeingDeleted === true) continue;
      const reason =
        givenUp === undefined ? toReport.get(messageId) : givenUp.mayHaveArrived ? "unconfirmed" : "not-sent";
      if (reason === undefined) continue;
      const eventId = await this.#findEvent(login, messageId);
      if (eventId === undefined) {
        const count = (lookups.get(messageId) ?? 0) + 1;
        lookups.set(messageId, count);
        if (count < MAX_LOOKUPS) isComplete = false;
        continue;
      }
      const portal = await portals.getPortalByConversation(ownerMatrixUserId, loginId, conversationTag);
      const roomId = portal?.matrixRoomId;
      const key = `${roomId} ${reason}`;
      const group = groups.get(key) ?? { reason, ...(roomId !== undefined && { roomId }), lines: [] };
      group.lines.push({ messageId, createdAt, link: linkTo(conversationTag, portal, eventId, createdAt) });
      groups.set(key, group);
    }

    const added = [...groups.values()].flatMap(({ reason, roomId, lines }) => {
      const parts: StoredNotice[] = [];
      for (let i = 0; i < lines.length; i += MAX_LINES) {
        const part = lines.slice(i, i + MAX_LINES);
        parts.push(
          createNotice(
            roomId,
            part.map(({ messageId }) => messageId),
            describe(reason, part)
          )
        );
      }
      return parts;
    });
    await this.#change(login, (state) => {
      if (complete) state.reported = state.reported.filter((messageId) => listedIds.has(messageId));
      state.notices.push(...added);
    });
    return isComplete;
  }

  /** False if it must be tried again. */
  async #deliver(session: Session, notice: StoredNotice): Promise<boolean> {
    const { login } = session;
    const { loginId } = login;
    const { sendNotice, getManagementRoom, logger } = this.#options;
    const { roomId, messageIds, body, transactionId } = notice;
    try {
      await sendNotice(roomId ?? (await getManagementRoom(login)), body, transactionId);
    } catch (err) {
      logger.warn({ ...describeError(err), loginId, roomId }, "Could not tell the user about unsent messages");
      if (!wasRefused(err)) return false;
      if (roomId === undefined) return true; // the next session tries again
      const other = createNotice(undefined, messageIds, body);
      await this.#change(login, (state) => {
        state.notices = state.notices.map((stored) => (stored.transactionId === transactionId ? other : stored));
      });
      return await this.#deliver(session, other);
    }
    logger.warn({ loginId, roomId, count: messageIds.length }, "Some messages are not confirmed; told the user");
    await this.#change(login, (state) => {
      state.reported.push(...messageIds);
      state.notices = state.notices.filter((stored) => stored.transactionId !== transactionId);
    });
    return true;
  }

  // --- State --------------------------------------------------------------------------------------------------------

  async #change({ ownerMatrixUserId, loginId }: LoginKey, change?: (state: State) => void): Promise<State> {
    const { bridgeState } = this.#options;
    const before = this.#changes.get(loginId) ?? Promise.resolve();
    const result = before.then(async () => {
      const load = async (key: string, empty: string) =>
        (await bridgeState.get(ownerMatrixUserId, loginId, key)) ?? empty;
      const saved = {
        reported: await load(REPORTED_KEY, "[]"),
        attempts: await load(ATTEMPTS_KEY, "{}"),
        notices: await load(NOTICES_KEY, "[]")
      };
      const state: State = {
        reported: JSON.parse(saved.reported) as string[],
        attempts: JSON.parse(saved.attempts) as Record<string, number>,
        notices: JSON.parse(saved.notices) as StoredNotice[]
      };
      if (change === undefined) return state;
      change(state);
      // In this order: a message must not be missing in both if the bridge ends in between.
      for (const [name, key] of [
        ["reported", REPORTED_KEY],
        ["attempts", ATTEMPTS_KEY],
        ["notices", NOTICES_KEY]
      ] as const) {
        const value = JSON.stringify(state[name]);
        if (value !== saved[name]) await bridgeState.set(ownerMatrixUserId, loginId, key, value);
      }
      return state;
    });
    this.#changes.set(
      loginId,
      result.catch(() => {})
    );
    return await result;
  }
}

function createWake(): Session["wake"] {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

interface Line {
  readonly messageId: string;
  readonly createdAt: Date;
  readonly link: string;
}

/** A clock that was set back makes a message seem new, not old. */
function isOlderThan(createdAt: Date, ageMs: number): boolean {
  return Date.now() - createdAt.getTime() > ageMs;
}

function linkTo(conversationTag: string, portal: Portal | undefined, eventId: string, createdAt: Date): string {
  if (portal !== undefined) {
    return portal.createdAt > createdAt
      ? "in an earlier room of this chat" // which one is not saved
      : `https://matrix.to/#/${portal.matrixRoomId}/${eventId}`;
  }
  const chat = conversationTag.startsWith("contact-")
    ? `the chat with ${conversationTag.slice("contact-".length)}`
    : "a group";
  return `in ${chat}, which has no room any more`;
}

function createNotice(roomId: string | undefined, messageIds: readonly string[], body: string): StoredNotice {
  const hash = createHash("sha256").update(messageIds.join()).digest("hex");
  const transactionId = roomId === undefined ? `unsent-management-${hash}` : `unsent-${hash}`;
  return { ...(roomId !== undefined && { roomId }), messageIds, body, transactionId };
}

/**
 * Must be true for messages that did arrive too: the bridge may have ended before it saved the confirmation.
 * Without their contents, as the user may have deleted them in Matrix.
 */
function describe(reason: Reason, messages: readonly Line[]): string {
  const isOne = messages.length === 1;
  const [these, they, are, them] = isOne
    ? ["this message", "it", "is", "it"]
    : ["these messages", "they", "are", "them"];
  const lines = messages
    .map(({ createdAt, link }) => `- ${createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC: ${link}`)
    .join("\n");
  if (reason === "not-sent") {
    return (
      `The bridge could not send ${these} to Threema, and does not try it again:\n${lines}\n` +
      `If you still want to send ${them}, please do it again.`
    );
  }
  const why = reason === "too-old" ? ` by itself, because ${they} ${are} more than 24 hours old` : "";
  return (
    `Threema never confirmed ${these}, so ${they} may not have arrived. ` +
    `The bridge does not send ${them} again${why}:\n${lines}\n` +
    `Check in the Threema app whether ${they} arrived before you send ${them} again.`
  );
}
