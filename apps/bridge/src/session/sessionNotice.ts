import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { ManagementMessenger } from "../management/ManagementCommandHandler.js";
import { describeError } from "../matrix/homeserverErrors.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import type { BridgeSessionManager } from "./BridgeSessionManager.js";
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

/**
 * Tells the owner once that a session is down. If the homeserver is away, tries again for about an hour,
 * unless the session is up again or the login was removed meanwhile.
 */
export async function sendSessionDownNotice(options: SessionNoticeOptions, body: string): Promise<void> {
  const { ownerMatrixUserId, loginId } = options.target;
  for (let attempt = 1; ; attempt++) {
    try {
      const statuses = await options.sessionManager.listStatuses(ownerMatrixUserId);
      const status = statuses.find((s) => s.loginId === loginId)?.sessionStatus;
      if (status === undefined || status === "running" || status === "starting") return;
      const roomId = await options.managementRooms.ensureManagementRoom(options.target);
      await options.messenger.sendNotice(roomId, body);
      return;
    } catch (err) {
      options.logger.error(
        { ...describeError(err), loginId, attempt },
        "Could not report the end of a Threema session"
      );
      if (attempt >= MAX_ATTEMPTS) return;
    }
    await sleep(options.retryDelayMs ?? 60_000, undefined, { ref: false });
  }
}
