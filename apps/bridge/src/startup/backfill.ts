import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { ThreemaIncomingTextRouter } from "../matrix/ThreemaIncomingTextRouter.js";
import type { SpaceManager } from "../matrix/SpaceManager.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import { isBridgeGhostUser, type MatrixAppServiceRoomService } from "../matrix/MatrixAppServiceRuntime.js";
import type { UserBridgeSessionSnapshot } from "../session/BridgeSessionManager.js";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { PortalStore } from "../storage/portals.js";
import type { UserLogin } from "../storage/user-logins.js";
import type { BackfillFetchResult, ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import { dispatchIncomingThreemaMessage } from "../session/liveDispatch.js";

/** bridge_state key: start of the period whose offline messages are not (all) bridged yet, epoch ms. */
const PENDING_ANCHOR_KEY = "offline_backfill_since";
/** How far to look back for a login without any bridged event. */
const DEFAULT_WINDOW_MS = 7 * 24 * 3600 * 1000;
/**
 * The anchor is the time a message was *recorded*, up to seconds after it was received and by another
 * clock. Look back a little further so messages cut off by the shutdown are found; the ones that were
 * bridged are deduplicated.
 */
const ANCHOR_OVERLAP_MS = 60_000;
const DEFAULT_BACKLOG_TIMEOUT_MS = 60_000;
/** How long stopping a session waits for the message being sent to Matrix right now. */
const STOP_TIMEOUT_MS = 5_000;

export interface OfflineBackfillOptions {
  /** Deferred: the router is created after the session manager. */
  readonly getIncomingText: () => ThreemaIncomingTextRouter;
  readonly eventStore: BridgeEventStore;
  readonly bridgeState: BridgeStateStore;
  readonly logger: Logger;
  readonly backlogTimeoutMs?: number;
}

type LoginKey = Pick<UserLogin, "ownerMatrixUserId" | "loginId">;

/** One session's backfill. */
interface BackfillRun {
  readonly login: LoginKey;
  readonly client: ThreemaBridgeClient;
  readonly sinceMs: number;
  stopped: boolean;
  /** The step that must not be cut off: a Matrix send with its event record, or an anchor update. */
  inFlight: Promise<unknown>;
}

/**
 * Bridges what a login received while its worker was not running (#90). Returns the session manager's
 * `onSessionStarting` hook: it fixes the anchor before the worker can deliver anything, because every
 * bridged message advances the newest event timestamp past older messages that are still missing. The
 * backfill itself runs in the background, per login, until the session is stopped.
 */
export function createOfflineBackfill(
  options: OfflineBackfillOptions
): (login: LoginKey) => Promise<(client: ThreemaBridgeClient) => () => Promise<void>> {
  return async (login) => {
    const sinceMs = await pinAnchor(options, login);
    return (client) => {
      const run: BackfillRun = { login, client, sinceMs, stopped: false, inFlight: Promise.resolve() };
      void backfillWhenBacklogProcessed(options, run);
      let stopping: Promise<unknown> | undefined;
      return async () => {
        run.stopped = true;
        await (stopping ??= Promise.race([run.inFlight, delay(STOP_TIMEOUT_MS, undefined, { ref: false })]));
      };
    };
  };
}

/** The anchor stays persisted until a backfill completed, so an interrupted one is made up for. */
async function pinAnchor({ eventStore, bridgeState }: OfflineBackfillOptions, login: LoginKey): Promise<number> {
  const { ownerMatrixUserId, loginId } = login;
  const latest = await eventStore.getLatestEventTimestamp(ownerMatrixUserId, loginId);
  const fresh = latest === undefined ? Date.now() - DEFAULT_WINDOW_MS : latest.getTime() - ANCHOR_OVERLAP_MS;
  const pending = await bridgeState.get(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY);
  const sinceMs = pending === undefined ? fresh : Math.min(Number(pending), fresh);
  await bridgeState.set(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY, String(sinceMs));
  return sinceMs;
}

/** Run a step that stopping the session waits for. A stopped run must not touch Matrix or the anchor. */
async function uninterrupted<T>(run: BackfillRun, step: () => Promise<T>): Promise<T> {
  if (run.stopped) throw new Error("Session stopped");
  const result = step();
  run.inFlight = result.catch(() => {});
  return await result;
}

async function backfillWhenBacklogProcessed(options: OfflineBackfillOptions, run: BackfillRun): Promise<void> {
  const { bridgeState, logger, backlogTimeoutMs = DEFAULT_BACKLOG_TIMEOUT_MS } = options;
  const { ownerMatrixUserId, loginId } = run.login;
  let timer: NodeJS.Timeout | undefined;
  try {
    const processed = run.client.waitForBacklogProcessed().then(() => true);
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), backlogTimeoutMs);
    });
    if (!(await Promise.race([processed, timeout]))) {
      logger.warn({ loginId, backlogTimeoutMs }, "Threema backlog not complete yet; backfilling what is there");
      await backfillSince(options, run);
      // The observer skips old messages, so whatever arrives from here on needs a second pass.
      await processed;
    }
    const nextSinceMs = await backfillSince(options, run);
    await uninterrupted(run, () =>
      nextSinceMs === undefined
        ? bridgeState.delete(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY)
        : bridgeState.set(ownerMatrixUserId, loginId, PENDING_ANCHOR_KEY, String(nextSinceMs))
    );
  } catch (err) {
    logger.warn({ err, loginId }, "Offline backfill not completed; it resumes at the next session start");
  } finally {
    clearTimeout(timer);
  }
}

/** Returns where the next backfill has to start to retry what failed; undefined if nothing is left. */
async function backfillSince(
  { getIncomingText, eventStore, logger }: OfflineBackfillOptions,
  run: BackfillRun
): Promise<number | undefined> {
  const { ownerMatrixUserId, loginId } = run.login;
  const { candidates, complete } = await run.client.listBackfillCandidates(run.sinceMs);
  let bridged = 0;
  let failed = 0;
  let nextSinceMs = complete ? undefined : run.sinceMs;
  for (const { conversationTag, messageId, receivedAt } of candidates) {
    if (run.stopped) throw new Error("Session stopped");
    if (await eventStore.hasEventForThreemaMessage(ownerMatrixUserId, loginId, messageId)) continue;
    const fetched = await run.client.fetchBackfillMessage(conversationTag, messageId);
    try {
      if (fetched.status === "failed") throw new Error(fetched.reason);
      const message = fetched.status === "media-gone" ? withMediaNotice(fetched) : fetched.message;
      await uninterrupted(run, () =>
        dispatchIncomingThreemaMessage({ incomingText: getIncomingText(), ownerMatrixUserId, loginId, message })
      );
      bridged++;
    } catch (err) {
      if (run.stopped) throw err;
      failed++;
      nextSinceMs ??= receivedAt.getTime() - 1; // candidates are sorted, so the first one is the oldest
      logger.error({ err, loginId, messageId }, "Backfilling a message failed; retrying at the next session start");
    }
  }
  logger.info({ loginId, bridged, failed, complete, total: candidates.length }, "Backfill complete");
  return nextSinceMs;
}

/** Stands in for a file the server no longer has, so that the message itself is not lost silently. */
function withMediaNotice({ message, mediaType }: Extract<BackfillFetchResult, { status: "media-gone" }>) {
  const notice = `[Media unavailable: this ${mediaType} is no longer on the Threema server]`;
  return { ...message, body: message.body ? `${notice}\n${message.body}` : notice };
}

export async function backfillPortalsIntoSpaces(args: {
  session: UserBridgeSessionSnapshot;
  portalStore: PortalStore;
  roomService: MatrixAppServiceRoomService;
  spaceManager: SpaceManager;
  homeserverDomain: string;
  logger: Logger;
}): Promise<void> {
  const { session, portalStore, roomService, spaceManager, homeserverDomain, logger } = args;
  const portals = await portalStore.listPortalsForLogin(session.ownerMatrixUserId, session.loginId);
  for (const portal of portals) {
    // Back-fill bot power so the m.space.parent write below can succeed in older portals
    // where the bot is still PL 0 (#44).
    const isAdmin = await roomService
      .elevateBotInRoom(portal.matrixRoomId, (userId) => isBridgeGhostUser(homeserverDomain, userId))
      .catch(() => false);
    if (!isAdmin) {
      logger.info(
        { roomId: portal.matrixRoomId },
        "Bridge bot stays without admin rights: it is not in the portal, or no joined ghost can grant them"
      );
    }
    await spaceManager
      .ensurePortalInSpace({
        ownerMatrixUserId: session.ownerMatrixUserId,
        loginId: session.loginId,
        portalRoomId: portal.matrixRoomId
      })
      .catch(() => {});
  }
}

export async function ensureManagementRoomsForRunning(args: {
  session: UserBridgeSessionSnapshot;
  managementRoomManager: ManagementRoomManager;
  logger: Logger;
}): Promise<void> {
  const { session, managementRoomManager, logger } = args;
  await managementRoomManager
    .ensureManagementRoom({ ownerMatrixUserId: session.ownerMatrixUserId, loginId: session.loginId })
    .catch((err) => logger.warn({ err, loginId: session.loginId }, "Failed to ensure management room"));
}
