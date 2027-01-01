import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { ManagementMessenger } from "../management/ManagementCommandHandler.js";
import { describeError } from "../matrix/homeserverErrors.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import type { BridgeSessionManager, UserBridgeSessionSnapshot } from "./BridgeSessionManager.js";
import type { ReconnectTarget } from "./ReconnectSupervisor.js";

export interface SessionNoticeOptions {
  readonly target: ReconnectTarget;
  readonly sessionManager: Pick<BridgeSessionManager, "listStatuses">;
  readonly managementRooms: Pick<ManagementRoomManager, "ensureManagementRoom">;
  readonly messenger: Pick<ManagementMessenger, "sendNotice">;
  readonly logger: Logger;
  /** Delay between two attempts to send the notice. Default 60000ms. */
  readonly retryDelayMs?: number;
}

const MAX_ATTEMPTS = 60;

/** Tells the owner once that a session is down. */
export async function sendSessionDownNotice(options: SessionNoticeOptions, body: string): Promise<void> {
  await sendSessionNotice(options, body, ({ sessionStatus }) => !["running", "starting"].includes(sessionStatus));
}

/** Tells the owner once that the connection of a running session does not work. */
export async function sendConnectionFailingNotice(options: SessionNoticeOptions, body: string): Promise<void> {
  await sendSessionNotice(
    options,
    body,
    ({ sessionStatus, connection }) => sessionStatus === "running" && connection === "failing"
  );
}

/**
 * In the management room. If the homeserver is away, tries again for about an hour, unless the notice does not
 * apply any more or the login was removed meanwhile.
 */
async function sendSessionNotice(
  options: SessionNoticeOptions,
  body: string,
  applies: (status: UserBridgeSessionSnapshot) => boolean
): Promise<void> {
  const { ownerMatrixUserId, loginId } = options.target;
  for (let attempt = 1; ; attempt++) {
    try {
      const statuses = await options.sessionManager.listStatuses(ownerMatrixUserId);
      const status = statuses.find((s) => s.loginId === loginId);
      if (status === undefined || !applies(status)) return;
      const roomId = await options.managementRooms.ensureManagementRoom(options.target);
      await options.messenger.sendNotice(roomId, body);
      return;
    } catch (err) {
      options.logger.error(
        { ...describeError(err), loginId, attempt },
        "Could not tell the user about a problem with the Threema session"
      );
      if (attempt >= MAX_ATTEMPTS) return;
    }
    await sleep(options.retryDelayMs ?? 60_000, undefined, { ref: false });
  }
}
