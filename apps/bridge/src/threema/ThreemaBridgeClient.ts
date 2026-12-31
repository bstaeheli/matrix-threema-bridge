import type { Logger } from "pino";
import type { ThreemaConnectionStatus } from "../session/ConnectionTracker.js";

export type ReactionAction = "apply" | "withdraw";

export interface ThreemaBridgeClient {
  /** Undefined if it is not known. */
  readonly connectionStatus?: ThreemaConnectionStatus | undefined;
  /** Set by the session from the preparation of a start on, for the answer to what the user sends meanwhile. */
  isStarting?: boolean;
  hasIdentity(): Promise<boolean>;
  loadExistingIdentity(options: LoadExistingIdentityOptions): Promise<LoadedThreemaIdentity>;
  startPairing(options: StartPairingOptions): Promise<PairingResult>;
  /**
   * Stops the running pairing of this login, which then rejects with {@link PairingStoppedError}. Resolves
   * once that is done; false if there is nothing to stop, or if the pairing is already being completed.
   * With `discard`, a pairing that is being completed is stopped too, and its result is thrown away.
   */
  stopPairing?(discard?: boolean): Promise<boolean>;
  sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage>;
  sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage>;
  /** Apply or withdraw an emoji reaction on an existing Threema message. */
  sendReaction(options: SendReactionOptions): Promise<void>;
  /** Edit the text of a message the bridge previously sent to Threema. */
  editMessage(options: EditMessageOptions): Promise<void>;
  /** Delete-for-everyone a message the bridge previously sent to Threema. */
  deleteMessage(options: DeleteMessageOptions): Promise<void>;
  /** Mark a Threema conversation as read (sends a read receipt subject to Threema's privacy policy). */
  markRead(options: MarkReadOptions): Promise<void>;
  /**
   * Resolves once the messages the phone reflected for the time this session was offline are in the
   * message store. May never resolve (no connection), so callers need their own timeout; rejects when
   * the session ends first.
   */
  waitForBacklogProcessed(): Promise<void>;
  /** Every inbound message received after `sinceMs`, oldest first across all conversations. */
  listBackfillCandidates(sinceMs: number): Promise<BackfillCandidateList>;
  /** Fetch one listed message. Rejects only when the session is gone. */
  fetchBackfillMessage(conversationTag: string, messageId: string): Promise<BackfillFetchResult>;
  /**
   * Messages from before this session that Threema has not confirmed, and those that were given up in this session,
   * in the order in which they were saved. Some can be from the phone, which reports the confirmation later.
   */
  listUnsentMessages(): Promise<UnsentMessageList>;
  /**
   * Sends messages of an earlier session again, in this order and with their old IDs, before new ones. `heldBackIds`:
   * messages that follow later. Until a call without any, new messages wait for a moment, see `onUnsentCheckNeeded`.
   */
  sendMessagesAgain(messages: readonly MessageToSendAgain[], heldBackIds: readonly string[]): Promise<void>;
  /** Before a stop: waits up to 10 s until Threema has what is queued, but not without a connection. Never rejects. */
  finishSending?(): Promise<void>;
  /**
   * Tear the Threema session down: close the connection and disable auto-reconnect. Safe to
   * call when no identity is loaded (no-op). After this the client must be reloaded before it
   * can send again.
   */
  disconnect(): Promise<void>;
}

export interface UnsentMessageList {
  readonly messages: readonly UnsentMessage[];
  /** False if some conversation or message could not be read, now or at the start, and may be missing from the list. */
  readonly complete: boolean;
}

export interface UnsentMessage {
  readonly conversationTag: string;
  readonly messageId: string;
  readonly createdAt: Date;
  /** Set if the bridge gave it up in this session. */
  readonly givenUp?: { readonly mayHaveArrived: boolean };
  /** Its deletion is on the way to Threema. */
  readonly isBeingDeleted?: boolean;
}

export interface MessageToSendAgain extends Pick<UnsentMessage, "conversationTag" | "messageId"> {
  /** The text or caption after the last edit, if there was one. */
  readonly newText?: string;
}

export interface BackfillCandidateList {
  readonly candidates: readonly BackfillCandidate[];
  /** False if some conversation or message could not be read and may be missing from the list. */
  readonly complete: boolean;
}

export type BackfillCandidate = Pick<BackfillMessage, "conversationTag" | "messageId" | "receivedAt" | "own">;

export type BackfillFetchResult =
  | { readonly status: "ok"; readonly message: BackfillMessage }
  /** The file no longer exists on the server; `message.body` is its caption, if any. */
  | { readonly status: "media-gone"; readonly message: BackfillMessage; readonly mediaType: string }
  /** The file is still being downloaded. */
  | { readonly status: "downloading" }
  /** Not readable now; worth another try later. */
  | { readonly status: "failed"; readonly reason: string };

export interface BackfillMessageMedia {
  readonly type: "image" | "video" | "audio" | "file";
  readonly mimeType: string;
  readonly fileName?: string;
  readonly caption?: string;
  readonly bytes: Buffer;
  /** Preview for an outgoing image. Threema clients show an empty placeholder without it. */
  readonly thumbnail?: { readonly mimeType: string; readonly bytes: Buffer };
  /** Pixel size of an outgoing image as displayed. */
  readonly dimensions?: { readonly width: number; readonly height: number };
}

export interface BackfillMessage {
  readonly senderIdentity: string;
  readonly senderName?: string;
  /** Raw bytes of the sender's Threema profile picture, if set. */
  readonly senderAvatarBytes?: Uint8Array;
  readonly body?: string;
  readonly media?: BackfillMessageMedia;
  readonly groupName?: string;
  /** All current group members (excluding own identity). Only set for group messages. */
  readonly groupMembers?: readonly IncomingThreemaGroupMember[];
  /** Raw bytes of the group's admin-defined profile picture. Only set for group messages. */
  readonly groupAvatarBytes?: Uint8Array;
  readonly conversationTag: string;
  readonly messageId: string;
  /** Decimal Threema message id this text message quotes (reply), if any. */
  readonly quotedMessageId?: string;
  /** The place in the order of all messages. For an own message, when it was sent, or else written. */
  readonly receivedAt: Date;
  /** Set for a message of the owner. */
  readonly own?: { readonly createdAt: Date };
}

export interface IncomingThreemaGroupMember {
  readonly identity: string;
  readonly name?: string;
}

export interface IncomingThreemaMessageEvent {
  readonly senderIdentity?: string;
  readonly senderName?: string;
  /** Raw bytes of the sender's Threema profile picture, if set. */
  readonly senderAvatarBytes?: Uint8Array;
  readonly body?: string;
  readonly media?: BackfillMessageMedia;
  /** The message has a file that is not there yet, so `media` is missing. It can be fetched later. */
  readonly mediaPending?: true;
  readonly groupName?: string;
  /** All current group members (excluding the bridge's own identity). Only set for group messages. */
  readonly groupMembers?: readonly IncomingThreemaGroupMember[];
  /** Raw bytes of the group's admin-defined profile picture. Only set for group messages. */
  readonly groupAvatarBytes?: Uint8Array;
  readonly conversationTag: string;
  readonly messageId: string;
  /** Decimal Threema message id this text message quotes (reply), if any. */
  readonly quotedMessageId?: string;
  /** See {@link BackfillMessage.receivedAt}. */
  readonly receivedAt: Date;
  /** Set for a message of the owner. */
  readonly own?: { readonly createdAt: Date };
}

/**
 * The bridge user's OWN message, typed/sent on the Threema phone, observed for mirroring into
 * Matrix as the owner (double puppeting, WP8/#60). Same shape as {@link IncomingThreemaMessageEvent}
 * (senderIdentity for groups is the bridge's own identity, computed without the vendor `sender()`
 * call — see the runtime — since outbound messages don't reliably support it). Also emitted for the
 * reflection of bridge-sent (Matrix→Threema) messages; the adapter's pending-echo tracker and the
 * router's events-store backstop both swallow those before they reach the bridge.
 */
export interface IncomingThreemaOwnMessageEvent extends IncomingThreemaMessageEvent {
  readonly own: { readonly createdAt: Date };
}

/** A reaction observed on a Threema message (a remote party reacted to a bridged message). */
export interface IncomingThreemaReactionEvent {
  readonly conversationTag: string;
  /** The Threema message id the reaction targets. */
  readonly targetMessageId: string;
  /** Threema identity of the reactor. */
  readonly senderIdentity: string;
  readonly emoji: string;
  readonly action: ReactionAction;
}

/**
 * The bridge user's OWN reaction observed on a Threema message (double puppeting, #23). Emitted
 * for reactions made on the owner's phone AND for the reflection of bridge-sent reactions; the
 * adapter's pending-echo tracker swallows the latter before this event reaches the bridge.
 */
export interface IncomingThreemaOwnReactionEvent {
  readonly conversationTag: string;
  /** The Threema message id the reaction targets. */
  readonly targetMessageId: string;
  /** The bridge user's own 8-char Threema identity (used as the dedup key downstream). */
  readonly senderIdentity: string;
  readonly emoji: string;
  readonly action: ReactionAction;
}

/** A remote edit observed on a previously bridged Threema message. */
export interface IncomingThreemaEditEvent {
  readonly conversationTag: string;
  /** The Threema message id that was edited. */
  readonly targetMessageId: string;
  /** Threema identity of the original message's sender. */
  readonly senderIdentity: string;
  readonly newText: string;
  /** Set for a file, picture, video or audio message: `newText` is its caption, empty if removed. */
  readonly media?: { readonly fileName?: string };
}

/** A remote delete-for-everyone observed on a previously bridged Threema message. */
export interface IncomingThreemaDeleteEvent {
  readonly conversationTag: string;
  /** The Threema message id that was deleted. */
  readonly targetMessageId: string;
  /** Threema identity of the original message's sender. */
  readonly senderIdentity: string;
}

/** Observed when the remote party read a message the bridge sent (outbound `readAt` set). */
export interface IncomingThreemaReadReceiptEvent {
  readonly conversationTag: string;
  /** The Threema message id that was read by the remote party. */
  readonly messageId: string;
}

/**
 * The bridge user read an inbound Threema message (double puppeting, #22) — observed as the
 * phone's read state reflecting onto inbound message models. Groups included.
 */
export interface IncomingThreemaOwnReadReceiptEvent {
  readonly conversationTag: string;
  /** The Threema message id the owner read. */
  readonly messageId: string;
}

export interface ThreemaDesktopAdapterOptions {
  readonly logger?: Pick<Logger, "warn">;
  readonly profileDir: string;
  readonly ownerMatrixUserId?: string;
  readonly loginId?: string;
  readonly onIncomingMessage?: (message: IncomingThreemaMessageEvent) => void | Promise<void>;
  readonly onIncomingReaction?: (reaction: IncomingThreemaReactionEvent) => void | Promise<void>;
  readonly onOwnReaction?: (reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>;
  readonly onIncomingEdit?: (edit: IncomingThreemaEditEvent) => void | Promise<void>;
  readonly onIncomingDelete?: (deletion: IncomingThreemaDeleteEvent) => void | Promise<void>;
  readonly onIncomingReadReceipt?: (receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>;
  readonly onOwnReadReceipt?: (receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>;
  readonly onOwnMessage?: (message: IncomingThreemaOwnMessageEvent) => void | Promise<void>;
  readonly onConnectionError?: (error: Error) => void;
  readonly onConnectionState?: (state: number) => void;
  readonly onMessageGivenUp?: () => void;
  readonly onUnsentCheckNeeded?: () => void;
  readonly onSendingAgain?: (messageId: string) => Promise<void>;
  readonly backendHost?: {
    loadExistingIdentity(
      options: LoadExistingIdentityOptions & {
        readonly profileDir: string;
        readonly onIncomingMessage?: (message: IncomingThreemaMessageEvent) => void | Promise<void>;
        readonly onIncomingReaction?: (reaction: IncomingThreemaReactionEvent) => void | Promise<void>;
        readonly onOwnReaction?: (reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>;
        readonly onIncomingEdit?: (edit: IncomingThreemaEditEvent) => void | Promise<void>;
        readonly onIncomingDelete?: (deletion: IncomingThreemaDeleteEvent) => void | Promise<void>;
        readonly onIncomingReadReceipt?: (receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>;
        readonly onOwnReadReceipt?: (receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>;
        readonly onOwnMessage?: (message: IncomingThreemaOwnMessageEvent) => void | Promise<void>;
        readonly onConnectionError?: (error: Error) => void;
        readonly onConnectionState?: (state: number) => void;
        readonly onMessageGivenUp?: () => void;
        readonly onUnsentCheckNeeded?: () => void;
        readonly onSendingAgain?: (messageId: string) => Promise<void>;
      }
    ): Promise<LoadedThreemaIdentity>;
    startPairing(options: StartPairingOptions & { readonly profileDir: string }): Promise<PairingResult>;
  };
}

export interface LoadExistingIdentityOptions {
  readonly keyStoragePassword: string;
}

export interface LoadedThreemaIdentity {
  readonly profileDir: string;
  /** The session's own 8-char Threema ID, when resolvable from the loaded model. */
  readonly ownThreemaIdentity?: string;
  /** Closes the connection and disables auto-reconnect for this loaded identity. */
  readonly disconnect?: () => Promise<void>;
  readonly sendTextMessage?: (
    recipientIdentity: string,
    text: string,
    quotedMessageId?: string
  ) => Promise<{ messageId: string }>;
  readonly sendMediaMessage?: (
    recipientIdentity: string,
    media: BackfillMessageMedia
  ) => Promise<{ messageId: string }>;
  readonly sendGroupTextMessage?: (
    conversationTag: string,
    text: string,
    quotedMessageId?: string
  ) => Promise<{ messageId: string }>;
  readonly sendGroupMediaMessage?: (
    conversationTag: string,
    media: BackfillMessageMedia
  ) => Promise<{ messageId: string }>;
  readonly sendReaction?: (
    conversationTag: string,
    targetMessageId: string,
    emoji: string,
    action: ReactionAction
  ) => Promise<void>;
  readonly editMessage?: (conversationTag: string, targetMessageId: string, newText: string) => Promise<void>;
  readonly deleteMessage?: (conversationTag: string, targetMessageId: string) => Promise<void>;
  readonly markConversationRead?: (conversationTag: string) => Promise<void>;
  readonly waitForBacklogProcessed?: () => Promise<void>;
  readonly listBackfillCandidates?: ThreemaBridgeClient["listBackfillCandidates"];
  readonly fetchBackfillMessage?: ThreemaBridgeClient["fetchBackfillMessage"];
  readonly listUnsentMessages?: ThreemaBridgeClient["listUnsentMessages"];
  readonly sendMessagesAgain?: ThreemaBridgeClient["sendMessagesAgain"];
  readonly finishSending?: () => Promise<void>;
}

export interface SendTextMessageOptions {
  readonly conversationId: string;
  readonly text: string;
  /** Decimal Threema message id to quote (reply). Sent as a Threema quote when set. */
  readonly quotedMessageId?: string;
}

export interface SendMediaMessageOptions {
  readonly conversationId: string;
  readonly media: BackfillMessageMedia;
}

export interface SendReactionOptions {
  readonly conversationId: string;
  /** The Threema message id to react to. */
  readonly targetMessageId: string;
  readonly emoji: string;
  readonly action: ReactionAction;
}

export interface EditMessageOptions {
  readonly conversationId: string;
  /** The Threema message id to edit (a message the bridge previously sent). */
  readonly threemaMessageId: string;
  readonly newText: string;
}

export interface DeleteMessageOptions {
  readonly conversationId: string;
  /** The Threema message id to delete-for-everyone (a message the bridge previously sent). */
  readonly threemaMessageId: string;
}

export interface MarkReadOptions {
  readonly conversationId: string;
}

export interface SentThreemaMessage {
  readonly threemaMessageId: string;
}

export interface StartPairingOptions {
  readonly keyStoragePassword: string;
  readonly onPairingState?: (state: PairingState) => void | Promise<void>;
}

export interface PairingResult {
  readonly profileDir: string;
  readonly states: readonly PairingState[];
}

export type PairingState =
  | { readonly state: "initializing" }
  | { readonly state: "oppf" }
  | { readonly state: "waiting-for-handshake"; readonly joinUri: string; readonly qrCode: PairingQrCode }
  | { readonly state: "nominated"; readonly rph: readonly number[]; readonly emojis: readonly PairingEmoji[] }
  | { readonly state: "syncing"; readonly phase: "receiving" | "loading" | "encrypting" | "restoring" }
  | { readonly state: "waiting-for-password" }
  | {
      readonly state: "waiting-for-old-profile-password";
      readonly previouslyEnteredPassword?: string;
      readonly type: "default" | "skipped" | "restoring";
    }
  | { readonly state: "restoration-identity-mismatch" }
  | { readonly state: "registered" }
  | { readonly state: "error"; readonly type: unknown; readonly message: string };

export interface PairingEmoji {
  readonly codepoints: readonly string[];
  readonly emoji: string;
}

export interface PairingQrCode {
  readonly payload: string;
  readonly svg: string;
  readonly terminal: string;
}

/** The profile cannot be loaded now, but the attempt says nothing about its state. */
export class PairingInProgressError extends Error {
  public constructor(loginId: string) {
    super(`Threema pairing is in progress for loginId=${loginId}`);
    this.name = "PairingInProgressError";
  }
}

/** Two processes must never use the same profile. The old one can hang in the kernel, for example with a broken disk. */
export class WorkerStillRunningError extends Error {
  public constructor() {
    super("The process of your previous Threema session has not ended yet.");
    this.name = "WorkerStillRunningError";
  }
}

/** Nobody completed the pairing within the time limit. */
export class PairingTimeoutError extends Error {
  public constructor() {
    super("Threema pairing timed out");
    this.name = "PairingTimeoutError";
  }
}

/** The user stopped the pairing. */
export class PairingStoppedError extends Error {
  public constructor() {
    super("Threema pairing was stopped");
    this.name = "PairingStoppedError";
  }
}

export class NoThreemaIdentityError extends Error {
  public constructor(profileDir: string) {
    super(`No Threema identity key storage exists in profile: ${profileDir}`);
    this.name = "NoThreemaIdentityError";
  }
}

export class ThreemaBackendIntegrationBlockedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ThreemaBackendIntegrationBlockedError";
  }
}
