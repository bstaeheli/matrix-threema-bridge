import type { BridgeSessionManager } from "./BridgeSessionManager.js";
import type { ReconnectSupervisor, ReconnectTarget } from "./ReconnectSupervisor.js";
import { sendSessionDownNotice, type SessionNoticeOptions } from "./sessionNotice.js";

interface Refusal {
  readonly relink: boolean;
  readonly text: string;
  /** Replaces the usual advice. */
  readonly advice?: (commandPrefix: string) => string;
}

/**
 * Why a session cannot be used, so that reconnecting is pointless. The keys are the upstream system
 * dialog names, plus the close codes for which upstream has no dialog yet (DESK-487), plus problems with
 * the stored profile. `relink` means that only a new pairing helps. Otherwise the same profile works again later.
 */
const REFUSALS = {
  "client-was-dropped": { relink: true, text: "The linked device of this bridge was removed in the Threema app." },
  "device-slot-state-mismatch": { relink: true, text: "Threema does not accept this linked device." },
  "unrecoverable-state": { relink: true, text: "The Threema data of this session is in an invalid state." },
  "device-cookie-mismatch": {
    relink: false, // like upstream, which only recommends it and tries the same profile again at the next start
    text: "Threema detected a connection from another device with your Threema ID.",
    advice: (commandPrefix) =>
      `If you have used your ID on another device, send \`${commandPrefix} pair\` to link the bridge again. ` +
      "If not, contact the Threema support. The bridge tries this session again when it is restarted."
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
  },
  "wrong-password": {
    relink: false,
    text:
      "The bridge cannot decrypt the Threema data of this session. Its key storage password is probably wrong. " +
      "Ask your bridge administrator to correct it and to restart the bridge."
  },
  "damaged-profile": {
    relink: false, // a repaired file is used at the next start
    text: "The Threema data of this session is damaged.",
    advice: (commandPrefix) => `Send \`${commandPrefix} pair\` to link the bridge again. Your rooms and messages stay.`
  },
  "no-identity": {
    relink: false, // the storage of the bridge may only be missing for now
    text: "The Threema data of this session was not found on the bridge server.",
    advice: (commandPrefix) =>
      "Ask your bridge administrator to check the storage of the bridge and to restart it. " +
      `If the data is lost, send \`${commandPrefix} pair\` to link the bridge again.`
  }
} satisfies Record<string, Refusal>;

export type SessionRefusal = keyof typeof REFUSALS;

const REFUSAL_BY_CLOSE_CODE: Readonly<Record<string, SessionRefusal>> = {
  "4111": "device-limit-reached",
  "4114": "reflection-queue-limit-reached"
};

export class SessionRefusedError extends Error {
  public constructor(public readonly refusal: SessionRefusal) {
    super(`${(REFUSALS[refusal] as Refusal).text} (${refusal})`);
    this.name = "SessionRefusedError";
  }
}

/** Recognizes a permanent refusal in an error message of the headless runtime or of upstream. */
export function parseSessionRefusal(message: string): SessionRefusal | undefined {
  if (message.includes("Key storage cannot be decrypted")) return "wrong-password";
  if (message.includes("Key storage contents are malformed or invalid")) return "damaged-profile";
  const reason = /Threema refused the session: ([\w-]+)/.exec(message)?.[1];
  if (reason !== undefined && Object.hasOwn(REFUSALS, reason)) return reason as SessionRefusal;
  return REFUSAL_BY_CLOSE_CODE[/\(code=(\d+)/.exec(message)?.[1] ?? ""];
}

/** After a failed start: tries again later, or tells the user if that is pointless. */
export function reportFailedStart(
  target: ReconnectTarget,
  error: unknown,
  deps: {
    readonly reconnectSupervisor: Pick<ReconnectSupervisor, "notifyConnectionLost">;
    readonly onSessionRefused: (target: ReconnectTarget, refusal: SessionRefusal) => void;
  }
): void {
  if (!(error instanceof SessionRefusedError)) deps.reconnectSupervisor.notifyConnectionLost(target);
  // The client has already reported the other refusals.
  else if (error.refusal === "no-identity") deps.onSessionRefused(target, error.refusal);
}

/** Stops reconnecting, keeps the login from starting again if only a new pairing helps, and tells the user once. */
export async function endRefusedSession(
  options: SessionNoticeOptions & {
    readonly refusal: SessionRefusal;
    readonly reconnectSupervisor: Pick<ReconnectSupervisor, "cancel">;
    readonly sessionManager: Pick<BridgeSessionManager, "endSession">;
    readonly commandPrefix: string;
  }
): Promise<void> {
  const { target, refusal, logger } = options;
  const { text, relink, advice }: Refusal = REFUSALS[refusal];
  options.reconnectSupervisor.cancel(target.loginId);
  logger.warn({ loginId: target.loginId, refusal }, "The Threema session cannot be used; not reconnecting");
  const usualAdvice = relink
    ? `Send \`${options.commandPrefix} pair\` to link it again. Your rooms and messages stay.`
    : "You do not have to pair again.";
  const message = `${text} ${advice?.(options.commandPrefix) ?? usualAdvice}`;
  try {
    await options.sessionManager.endSession(target.loginId, message, relink);
  } catch (err) {
    logger.error({ err, loginId: target.loginId }, "Could not store the end of a Threema session");
  }
  await sendSessionDownNotice(options, `⚠️ Threema session ended. ${message}`);
}
