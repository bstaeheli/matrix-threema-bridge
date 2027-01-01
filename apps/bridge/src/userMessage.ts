import type { PairingState } from "./threema/ThreemaBridgeClient.js";

/** An error whose message is written for the user. The details for the log are in its cause. */
export class UserFacingError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UserFacingError";
  }
}

const ASK_ADMINISTRATOR = "ask your bridge administrator. The details are in the bridge log.";

const GENERAL = `Something went wrong in the bridge. Please try again. If it keeps failing, ${ASK_ADMINISTRATOR}`;
const FILE_NOT_LOADED = "The file could not be loaded from your homeserver. Please send it again.";

/**
 * Texts for known errors, which are recognized by their name: the workers pass on only the name and the
 * message of an error.
 */
const REASONS: Readonly<Record<string, string>> = {
  MatrixEventOwnershipError:
    "This chat belongs to another user of the bridge, and only that user can write to Threema here.",
  UnsupportedMatrixMessageError: "The bridge cannot pass on this kind of message.",
  MatrixMediaUrlMissingError: "The bridge cannot read the file of this message, for example because it is encrypted.",
  MatrixMediaNotAnImageError:
    "The image is damaged: the file is empty, a web page or an error message. Please send it again.",
  MatrixMediaDownloadError: FILE_NOT_LOADED,
  MatrixMediaDownloadUnavailableError: FILE_NOT_LOADED,
  ProfileAccessError: `The bridge cannot access your Threema data on its server. Nothing was changed. Please ${ASK_ADMINISTRATOR}`
};

/** Known errors without a name of their own. These come from the runtime and from upstream. */
const REASONS_BY_MESSAGE: readonly (readonly [RegExp, string | undefined])[] = [
  [
    /^(Contact|Group|(Group conversation|Conversation)( view model)?) not found(:| for contact:) /,
    "Threema does not find this chat any more. Check in the Threema app whether it still exists."
  ],
  [
    /^Message not found for (reaction|edit): /,
    "The bridge cannot find this message in Threema, for example because it is older than your current link. " +
      "Please do this in the Threema app."
  ],
  [/^Invalid emoji reaction: /, "Threema accepts only normal emojis as reactions."],
  // Already written for the user.
  [/^In Threema, you can edit only your own messages/, undefined],
  [/^The file could not be loaded within [\d.]+ seconds\./, undefined],
  // From the runtime, see guardOutgoingTasks. They fit the notices of UnsentMessages.
  [/^Message was never sent, /, "The bridge could not send this message to Threema."],
  [/^Message was never confirmed, /, "Threema never confirmed this message, so it may not have arrived."]
];

function reasonOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "UserFacingError") return error.message;
  if (Object.hasOwn(REASONS, error.name)) return REASONS[error.name];
  const known = REASONS_BY_MESSAGE.find(([pattern]) => pattern.test(error.message));
  return known && (known[1] ?? error.message);
}

/** What the user did in Matrix, with the texts for the case that it does not work. */
const ACTIONS = {
  message: { failed: "Not sent to Threema.", check: "whether the message was sent" },
  reaction: { failed: "Your reaction was not sent to Threema.", check: "whether the reaction was sent" },
  edit: { failed: "Not changed in Threema.", check: "whether the message was changed" },
  deletion: { failed: "Not deleted in Threema.", check: "whether the message was deleted" }
};

/** Threema may have the message, although sending it failed. */
export function mayHaveArrived(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "WorkerInterruptedError" || /^Sent (group )?media message could not be located/.test(error.message)
  );
}

/** What the user reads if the bridge could not pass something on. Everything else about the error is for the log. */
export function describeFailure(action: keyof typeof ACTIONS, error: unknown): string {
  const { failed, check } = ACTIONS[action];
  // It may have arrived, so do not ask the user to repeat it.
  if (mayHaveArrived(error)) {
    const isInterrupted = (error as Error).name === "WorkerInterruptedError";
    const cause = isInterrupted ? "Threema was just interrupted." : "The bridge got no confirmation from Threema.";
    return `${cause} Check in the Threema app ${check}.`;
  }
  if (isDeletionOfInboundMessage(error)) {
    return "Removed only in Matrix. In Threema you can delete only your own messages for everyone.";
  }
  return `${failed} ${reasonOf(error) ?? GENERAL}`;
}

const EXPECTED_REFUSALS = ["UserFacingError", "UnsupportedMatrixMessageError", "MatrixMediaUrlMissingError"];

/** What Threema or the bridge never does, or not now. The user was told, and for the log a line without a stack is enough. */
export function isExpectedRefusal(error: unknown): error is Error {
  if (isDeletionOfInboundMessage(error)) return true;
  return error instanceof Error && EXPECTED_REFUSALS.includes(error.name) && error.cause === undefined;
}

function isDeletionOfInboundMessage(error: unknown): boolean {
  return error instanceof Error && error.message.includes("outgoing delete message task for an inbound message");
}

export function describeCommandFailure(error: unknown): string {
  return `The command did not work. ${reasonOf(error) ?? GENERAL}`;
}

/** The Matrix SDK also throws responses, whose text would be "[object Object]". Their headers and body stay out. */
export function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  const { statusCode } = (error ?? {}) as { readonly statusCode?: unknown };
  return new Error(typeof statusCode === "number" ? `HTTP ${statusCode}` : `Unknown error (${typeof error})`);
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
