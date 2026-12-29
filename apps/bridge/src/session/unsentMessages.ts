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

/**
 * Threema's queue of outgoing messages is only in memory. This tells the user, once per message, which messages
 * from Matrix were still in it when an earlier session of the login ended. It sends nothing to Threema, and
 * nothing waits for it.
 */
export class UnsentMessageReporter {
  readonly #options: UnsentMessageReporterOptions;
  readonly #running = new Map<string, Promise<void>>();

  public constructor(options: UnsentMessageReporterOptions) {
    this.#options = options;
  }

  /** For a session that has just started. To be ended with the returned function. */
  public start(login: LoginKey, client: Client): () => void {
    const ended = new AbortController();
    // A notice of the session before may still be on its way.
    const before = this.#running.get(login.loginId) ?? Promise.resolve();
    this.#running.set(
      login.loginId,
      before.then(() => this.#run(login, client, ended.signal))
    );
    return () => ended.abort();
  }

  async #run(login: LoginKey, client: Client, signal: AbortSignal): Promise<void> {
    const { logger, backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = this.#options;
    let pauseMs = this.#options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    // Without the backlog, the notice is still right, but may name a message that was delivered.
    await withTimeout(client.waitForBacklogProcessed(), backlogTimeoutMs, "no backlog in time").catch(() => {});
    while (!signal.aborted) {
      try {
        if (await this.#report(login, client, signal)) return;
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
  async #report(login: LoginKey, client: Client, signal: AbortSignal): Promise<boolean> {
    const { ownerMatrixUserId, loginId } = login;
    const { events, portals, bridgeState, sendNotice, logger } = this.#options;

    const listed = await client.listUnsentMessages();
    const saved = JSON.parse((await bridgeState.get(ownerMatrixUserId, loginId, STATE_KEY)) ?? "[]") as string[];
    const listedIds = new Set(listed.map(({ messageId }) => messageId));
    const done = new Set(saved.filter((messageId) => listedIds.has(messageId)));
    const save = () => bridgeState.set(ownerMatrixUserId, loginId, STATE_KEY, JSON.stringify([...done]));

    const byRoom = new Map<string, ReportedMessage[]>();
    let old = 0;
    for (const { conversationTag, messageId, createdAt } of listed) {
      if (done.has(messageId)) continue;
      // Messages that the owner wrote on the phone are listed too, but are not the bridge's.
      const eventId = await events.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, messageId);
      if (eventId === undefined) continue;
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
      const messages = byRoom.get(portal.matrixRoomId) ?? [];
      messages.push({ messageId, eventId, createdAt });
      byRoom.set(portal.matrixRoomId, messages);
    }
    if (old > 0) {
      await save();
      logger.info({ loginId, count: old }, "Threema never confirmed some messages that are too old for a notice");
    }

    let complete = true;
    for (const [roomId, messages] of byRoom) {
      if (signal.aborted) return false;
      const ids = messages.map(({ messageId }) => messageId);
      const transactionId = `unsent-${createHash("sha256").update(ids.join()).digest("hex")}`;
      try {
        await sendNotice(roomId, describe(roomId, messages), transactionId);
      } catch (err) {
        logger.warn({ ...describeError(err), loginId, roomId }, "Could not tell the user about unsent messages");
        if (!wasRefused(err)) complete = false; // otherwise, the next session tries again
        continue;
      }
      logger.warn({ loginId, roomId, count: ids.length }, "Threema never confirmed some messages; told the user");
      for (const messageId of ids) done.add(messageId);
      await save();
    }
    return complete;
  }
}

interface ReportedMessage {
  readonly messageId: string;
  readonly eventId: string;
  readonly createdAt: Date;
}

/**
 * Must be true for messages that did arrive too: the bridge may have ended before it saved the confirmation.
 * Without their contents, as the user may have deleted them in Matrix.
 */
function describe(roomId: string, messages: readonly ReportedMessage[]): string {
  const [these, they, them] = messages.length === 1 ? ["this message", "it", "it"] : ["these messages", "they", "them"];
  const lines = messages.slice(0, MAX_LINES).map(({ eventId, createdAt }) => {
    const time = createdAt.toISOString().slice(0, 16).replace("T", " ");
    return `- ${time} UTC: https://matrix.to/#/${roomId}/${eventId}`;
  });
  if (messages.length > MAX_LINES) lines.push(`- and ${messages.length - MAX_LINES} more`);
  return (
    `Threema never confirmed ${these}, so ${they} may not have arrived:\n${lines.join("\n")}\n` +
    `Check in the Threema app whether ${they} arrived before you send ${them} again.`
  );
}
