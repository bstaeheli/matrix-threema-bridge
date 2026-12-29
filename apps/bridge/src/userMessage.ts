import type { PairingState } from "./threema/ThreemaBridgeClient.js";

/** An error whose message is written for the user. The details for the log are in its cause. */
export class UserFacingError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UserFacingError";
  }
}

const ASK_ADMINISTRATOR = "ask your bridge administrator. The details are in the bridge log.";

/**
 * Texts for known errors, which are recognized by their name: the workers pass on only the name and the
 * message of an error.
 */
const REASONS: Readonly<Record<string, string>> = {
  ProfileAccessError:
    "The bridge cannot access your Threema data on its server. Nothing was changed. " + `Please ${ASK_ADMINISTRATOR}`
};

function reasonOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "UserFacingError") return error.message;
  return Object.hasOwn(REASONS, error.name) ? REASONS[error.name] : undefined;
}

export interface PairingFailure {
  readonly error: unknown;
  /** The `error` state of the pairing, if it reported one. */
  readonly state?: Extract<PairingState, { state: "error" }> | undefined;
  readonly qrCodeShown: boolean;
  readonly commandPrefix: string;
}

/** What the user reads about a failed pairing. Upstream's own messages contain stack traces. */
export function describePairingFailure({ error, state, qrCodeShown, commandPrefix }: PairingFailure): string {
  const pair = `\`${commandPrefix} pair\``;
  if (error instanceof Error && error.name === "PairingTimeoutError") {
    return `The Threema pairing was not completed in time. Send ${pair} to start a new one.`;
  }
  const known = reasonOf(error);
  if (known !== undefined) return known;
  switch ((state?.type as { readonly kind?: unknown } | undefined)?.kind) {
    case "connection-error":
      return qrCodeShown
        ? `The connection to the Threema server was lost during the pairing. Send ${pair} to start a new one.`
        : `Could not reach the Threema server for pairing. Please try ${pair} again in a moment. ` +
            "If it keeps failing, check the bridge's outbound HTTPS/WebSocket connection.";
    case "rendezvous-error":
      return `The bridge could not connect to your phone. Send ${pair} and scan the new QR code.`;
    case "identity-transfer-prohibited":
      return "Your Threema ID cannot be linked with this bridge. It works only with IDs of the normal Threema app, not with Threema Work or OnPrem.";
    case "invalid-identity":
      return `Threema does not know your Threema ID, or it was revoked. If it works on your phone, ${ASK_ADMINISTRATOR}`;
    default:
      return `The Threema pairing failed. Send ${pair} to try again. If it keeps failing, ${ASK_ADMINISTRATOR}`;
  }
}
