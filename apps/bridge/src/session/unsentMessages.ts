import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { describeError, wasRefused } from "../matrix/homeserverErrors.js";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { PortalStore } from "../storage/portals.js";
import type { UserLogin } from "../storage/user-logins.js";
import type { ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import { withTimeout } from "../worker/ChildWorkerClient.js";

/** bridge_state key: JSON array with the IDs of the unsent messages that need no notice any more. */
const STATE_KEY = "reported_unsent_messages";
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_LINES = 10;
/** The backlog can contain the confirmation that a message was delivered. */
const DEFAULT_BACKLOG_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
/** The bridge saves the event of a message only after Threema took it. */
const MAX_LOOKUPS = 3;

type LoginKey = Pick<UserLogin, "ownerMatrixUserId" | "loginId">;
type Client = Pick<ThreemaBridgeClient, "listUnsentMessages" | "waitForBacklogProcessed">;

export interface UnsentMessageReporterOptions {
  readonly events: Pick<BridgeEventStore, "getMatrixEventIdForThreemaMessage" | "hasEventForMatrixMessage">;
  readonly portals: Pick<PortalStore, "getPortalByConversation">;
  readonly bridgeState: Pick<BridgeStateStore, "get" | "set">;
  /** The homeserver drops a notice that it already has with the same transaction ID. */
  readonly sendNotice: (roomId: string, body: string, transactionId: string) => Promise<void>;
  readonly logger: Pick<Logger, "info" | "warn">;
  readonly backlogTimeoutMs?: number;
  readonly retryDelayMs?: number;
}

interface Session {
  readonly login: LoginKey;
  readonly client: Client;
  readonly signal: AbortSignal;
  /** Notices that are not confirmed yet, by room and kind. Unchanged, as the homeserver may have them already. */
  readonly pending: Map<string, readonly ReportedMessage[]>;
  /** How often no event was found for a message that was given up. */
  readonly lookups: Map<string, number>;
}

/**
 * Threema's queue of outgoing messages is only in memory. This tells the user, once per message, which messages
 * from Matrix were still in it when an earlier session of the login ended, and which ones the current session
 * gave up. It sends nothing to Threema, and nothing waits for it.
 */
export class UnsentMessageReporter {
  readonly #options: UnsentMessageReporterOptions;
  readonly #running = new Map<string, Promise<void>>();
  readonly #sessions = new Map<string, Session>();

  public constructor(options: UnsentMessageReporterOptions) {
    this.#options = options;
  }

  /** For a session that has just started. To be ended with the returned function. */
  public start(login: LoginKey, client: Client): () => void {
    const ended = new AbortController();
    const session = { login, client, signal: ended.signal, pending: new Map(), lookups: new Map() };
    this.#sessions.set(login.loginId, session);
    // Without the backlog, the notice is still right, but may name a message that was delivered.
    const { backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
    this.#enqueue(session, () =>
      withTimeout(client.waitForBacklogProcessed(), backlogTimeoutMs, "no backlog in time").catch(() => {})
    );
    return () => ended.abort();
  }

  /** The current session of the login gave up a message. */
  public onMessageGivenUp(loginId: string): void {
    const session = this.#sessions.get(loginId);
    if (session !== undefined) this.#enqueue(session);
  }

  /** One after the other: a notice of the session before may still be on its way. */
  #enqueue(session: Session, before?: () => Promise<void>): void {
    const { loginId } = session.login;
    const running = this.#running.get(loginId) ?? Promise.resolve();
    this.#running.set(
      loginId,
      running.then(async () => {
        await before?.();
        await this.#run(session);
      })
    );
  }

  async #run(session: Session): Promise<void> {
    const { login, signal } = session;
    const { logger } = this.#options;
    let pauseMs = this.#options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    while (!signal.aborted) {
      try {
        if (await this.#report(session)) return;
      } catch (err) {
        if (signal.aborted) return;
        logger.warn(
          { ...describeError(err), loginId: login.loginId },
          "Could not look for unsent messages; trying again"
        );
      }
      await delay(pauseMs, undefined, { ref: false, signal }).catch(() => {});
      pauseMs = Math.min(pauseMs * 2, MAX_RETRY_DELAY_MS);
    }
  }

  /** False if a notice must be tried again. */
  async #report({ login, client, signal, pending, lookups }: Session): Promise<boolean> {
    const { ownerMatrixUserId, loginId } = login;
    const { events, portals, bridgeState, sendNotice, logger } = this.#options;

    const listed = await client.listUnsentMessages();
    const saved = JSON.parse((await bridgeState.get(ownerMatrixUserId, loginId, STATE_KEY)) ?? "[]") as string[];
    const listedIds = new Set(listed.map(({ messageId }) => messageId));
    const done = new Set(saved.filter((messageId) => listedIds.has(messageId)));
    const save = () => bridgeState.set(ownerMatrixUserId, loginId, STATE_KEY, JSON.stringify([...done]));

    const notices = new Map<string, ReportedMessage[]>();
    let complete = true;
    let old = 0;
    for (const { conversationTag, messageId, createdAt, givenUp, isBeingDeleted } of listed) {
      if (done.has(messageId) || isBeingDeleted === true) continue;
      // Messages that the owner wrote on the phone are listed too, but are not the bridge's.
      const eventId = await events.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, messageId);
      if (eventId === undefined) {
        const count = (lookups.get(messageId) ?? 0) + 1;
        lookups.set(messageId, count);
        if (givenUp !== undefined && count < MAX_LOOKUPS) complete = false;
        continue;
      }
      if (!(await events.hasEventForMatrixMessage(ownerMatrixUserId, loginId, eventId))) continue;
      if (Date.now() - createdAt.getTime() > MAX_AGE_MS) {
        done.add(messageId);
        old += 1;
        continue;
      }
      const portal = await portals.getPortalByConversation(ownerMatrixUserId, loginId, conversationTag);
      if (portal === undefined) {
        logger.warn({ loginId, messageId }, "Threema never confirmed a message, and its chat has no room any more");
        continue;
      }
      const roomId = portal.matrixRoomId;
      const mayHaveArrived = givenUp?.mayHaveArrived ?? true;
      const key = `${roomId} ${mayHaveArrived}`;
      const messages = notices.get(key) ?? [];
      messages.push({ roomId, messageId, eventId, createdAt, mayHaveArrived });
      notices.set(key, messages);
    }
    if (old > 0) {
      await save();
      logger.info({ loginId, count: old }, "Threema never confirmed some messages that are too old for a notice");
    }

    for (const [key, listedNow] of notices) {
      if (signal.aborted) return false;
      const messages = pending.get(key) ?? listedNow;
      pending.set(key, messages);
      const { roomId } = messages[0]!;
      const ids = messages.map(({ messageId }) => messageId);
      const transactionId = `unsent-${createHash("sha256").update(ids.join()).digest("hex")}`;
      try {
        await sendNotice(roomId, describe(messages), transactionId);
      } catch (err) {
        logger.warn({ ...describeError(err), loginId, roomId }, "Could not tell the user about unsent messages");
        if (wasRefused(err))
          pending.delete(key); // the next session tries again
        else complete = false;
        continue;
      }
      logger.warn({ loginId, roomId, count: ids.length }, "Threema never confirmed some messages; told the user");
      pending.delete(key);
      if (listedNow.some(({ messageId }) => !ids.includes(messageId))) complete = false; // the next notice names them
      for (const messageId of ids) done.add(messageId);
      await save();
    }
    return complete;
  }
}

interface ReportedMessage {
  readonly roomId: string;
  readonly messageId: string;
  readonly eventId: string;
  readonly createdAt: Date;
  readonly mayHaveArrived: boolean;
}

/**
 * Must be true for messages that did arrive too: the bridge may have ended before it saved the confirmation.
 * Without their contents, as the user may have deleted them in Matrix.
 */
function describe(messages: readonly ReportedMessage[]): string {
  const [these, they, them] = messages.length === 1 ? ["this message", "it", "it"] : ["these messages", "they", "them"];
  const lines = messages.slice(0, MAX_LINES).map(({ roomId, eventId, createdAt }) => {
    const time = createdAt.toISOString().slice(0, 16).replace("T", " ");
    return `- ${time} UTC: https://matrix.to/#/${roomId}/${eventId}`;
  });
  if (messages.length > MAX_LINES) lines.push(`- and ${messages.length - MAX_LINES} more`);
  if (!messages[0]!.mayHaveArrived) {
    return (
      `The bridge could not send ${these} to Threema, and does not try it again:\n${lines.join("\n")}\n` +
      `If you still want to send ${them}, please do it again.`
    );
  }
  return (
    `Threema never confirmed ${these}, so ${they} may not have arrived:\n${lines.join("\n")}\n` +
    `Check in the Threema app whether ${they} arrived before you send ${them} again.`
  );
}
