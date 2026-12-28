import type { Logger } from "pino";
import type { ManagementMessenger } from "../management/ManagementCommandHandler.js";
import type { ManagementRoomManager } from "../matrix/ManagementRoomManager.js";
import type { BridgeSessionManager } from "./BridgeSessionManager.js";
import type { ReconnectSupervisor, ReconnectTarget } from "./ReconnectSupervisor.js";

/**
 * Why Threema refuses a session for good, so that reconnecting is pointless. The keys are the upstream
 * system dialog names, plus the close codes for which upstream has no dialog yet (DESK-487).
 * `relink` means that only a new pairing helps. Otherwise the same profile works again later.
 */
const REFUSALS = {
  "client-was-dropped": { relink: true, text: "The linked device of this bridge was removed in the Threema app." },
  "device-slot-state-mismatch": { relink: true, text: "Threema does not accept this linked device." },
  "unrecoverable-state": { relink: true, text: "The Threema data of this session is in an invalid state." },
  "device-cookie-mismatch": {
    relink: true,
    text:
      "Threema detected a connection from another device with your Threema ID. " +
      "If you have not used your ID on another device, contact the Threema support."
  },
  "device-limit-reached": {
    relink: true,
    text: "Your Threema account has too many linked devices. Remove one in the Threema app first."
  },
  "reflection-queue-limit-reached": {
    relink: true,
    text: "The bridge was offline for too long, and Threema deleted the data of this linked device."
  },
  "client-update-required": {
    relink: false,
    text: "Threema no longer supports this bridge version. Ask your bridge administrator to update the bridge."
  },
  "mediator-update-required": {
    relink: false,
    text: "The Threema server does not support this bridge version yet. Ask your bridge administrator to restart the bridge later."
  }
} as const;

export type SessionRefusal = keyof typeof REFUSALS;

const REFUSAL_BY_CLOSE_CODE: Readonly<Record<string, SessionRefusal>> = {
  "4111": "device-limit-reached",
  "4114": "reflection-queue-limit-reached"
};

export class SessionRefusedError extends Error {
  public constructor(public readonly refusal: SessionRefusal) {
    super(`Threema refused the session: ${refusal}`);
    this.name = "SessionRefusedError";
  }
}

/** Recognizes a permanent refusal in an error message of the headless runtime. */
export function parseSessionRefusal(message: string): SessionRefusal | undefined {
  const reason = /Threema refused the session: ([\w-]+)/.exec(message)?.[1];
  if (reason !== undefined && Object.hasOwn(REFUSALS, reason)) return reason as SessionRefusal;
  return REFUSAL_BY_CLOSE_CODE[/\(code=(\d+)/.exec(message)?.[1] ?? ""];
}

/** Stops reconnecting, keeps the login from starting again if only a new pairing helps, and tells the user once. */
export async function endRefusedSession(options: {
  readonly target: ReconnectTarget;
  readonly refusal: SessionRefusal;
  readonly reconnectSupervisor: Pick<ReconnectSupervisor, "cancel">;
  readonly sessionManager: Pick<BridgeSessionManager, "endSession">;
  readonly managementRooms: Pick<ManagementRoomManager, "ensureManagementRoom">;
  readonly messenger: Pick<ManagementMessenger, "sendNotice">;
  readonly commandPrefix: string;
  readonly logger: Logger;
}): Promise<void> {
  const { target, refusal, logger } = options;
  const { text, relink } = REFUSALS[refusal];
  options.reconnectSupervisor.cancel(target.loginId);
  logger.warn({ loginId: target.loginId, refusal }, "Threema refused the session; not reconnecting");
  const advice = relink
    ? `Send \`${options.commandPrefix} pair\` to link it again. Your rooms and messages stay.`
    : "You do not have to pair again.";
  const message = `${text} ${advice}`;
  try {
    await options.sessionManager.endSession(target.loginId, message, relink);
    const roomId = await options.managementRooms.ensureManagementRoom(target);
    await options.messenger.sendNotice(roomId, `⚠️ Threema session ended. ${message}`);
  } catch (err) {
    logger.error({ err, loginId: target.loginId }, "Could not report the end of a Threema session");
  }
}
