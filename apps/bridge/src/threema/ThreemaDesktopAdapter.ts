import { access } from "node:fs/promises";
import path from "node:path";
import {
  type BackfillCandidateList,
  type BackfillFetchResult,
  type DeleteMessageOptions,
  type EditMessageOptions,
  type IncomingThreemaDeleteEvent,
  type IncomingThreemaEditEvent,
  type IncomingThreemaMessageEvent,
  type IncomingThreemaOwnMessageEvent,
  type IncomingThreemaOwnReactionEvent,
  type IncomingThreemaOwnReadReceiptEvent,
  type IncomingThreemaReactionEvent,
  type IncomingThreemaReadReceiptEvent,
  type LoadedThreemaIdentity,
  type LoadExistingIdentityOptions,
  type MarkReadOptions,
  NoThreemaIdentityError,
  type SendMediaMessageOptions,
  type SendReactionOptions,
  type SendTextMessageOptions,
  type SentThreemaMessage,
  type StartPairingOptions,
  ThreemaBackendIntegrationBlockedError,
  type ThreemaBridgeClient,
  type ThreemaDesktopAdapterOptions,
  type MessageToSendAgain,
  type UnsentMessageList
} from "./ThreemaBridgeClient.js";
import { HeadlessThreemaBackendHost } from "./HeadlessThreemaBackendHost.js";
import { preparePairing } from "./profileDirectory.js";

const keyStoragePaths = [
  ["data", "keystorage.bin"],
  ["data", "keystorage.pb3"]
] as const;

/**
 * How long a bridge-sent reaction's expected observer echo is remembered. The reflection normally
 * arrives within seconds; after the TTL an unconsumed entry is treated as a genuine phone reaction.
 */
const REACTION_ECHO_TTL_MS = 60_000;

/**
 * How long a bridge-sent message's expected observer echo is remembered (WP8/#60). Longer than the
 * reaction TTL: a media send can take longer to reflect than a reaction. A slipped echo (TTL expiry
 * before the reflection arrives) mirrors as one duplicate message — the events-store backstop in
 * ThreemaIncomingTextRouter.routeOwnMessage is the second, restart-safe layer.
 */
const MESSAGE_ECHO_TTL_MS = 120_000;

export class ThreemaDesktopAdapter implements ThreemaBridgeClient {
  readonly #profileDir: string;
  readonly #logger: ThreemaDesktopAdapterOptions["logger"];
  readonly #backendHost: NonNullable<ThreemaDesktopAdapterOptions["backendHost"]>;
  readonly #onIncomingMessage: ((message: IncomingThreemaMessageEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReaction: ((reaction: IncomingThreemaReactionEvent) => void | Promise<void>) | undefined;
  readonly #onOwnReaction: ((reaction: IncomingThreemaOwnReactionEvent) => void | Promise<void>) | undefined;
  /**
   * Bridge-sent reactions whose observer echo is still expected, keyed
   * `targetMessageId|emoji|action` → expiry epoch ms. Consume-once with a TTL: the runtime
   * reflects our own sendReaction back as an own-reaction, which must not be mirrored to Matrix
   * again (#23). Anything not registered here is a genuine phone reaction and is forwarded.
   */
  readonly #pendingReactionEchoes = new Map<string, number>();
  readonly #onIncomingEdit: ((edit: IncomingThreemaEditEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingDelete: ((deletion: IncomingThreemaDeleteEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReadReceipt: ((receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>) | undefined;
  readonly #onOwnReadReceipt: ((receipt: IncomingThreemaOwnReadReceiptEvent) => void | Promise<void>) | undefined;
  readonly #onOwnMessage: ((message: IncomingThreemaOwnMessageEvent) => void | Promise<void>) | undefined;
  /**
   * Bridge-sent messages whose observer echo is still expected, keyed by the `threemaMessageId`
   * returned from the send (consume-once, ~2 min TTL) — same seam as {@link #pendingReactionEchoes}
   * (WP1/#23), applied to own-message mirroring (WP8/#60).
   */
  readonly #pendingMessageEchoes = new Map<string, number>();
  readonly #onConnectionError: ((error: Error) => void) | undefined;
  readonly #onConnectionState: ((state: number) => void) | undefined;
  readonly #onMessageGivenUp: (() => void) | undefined;
  readonly #onUnsentCheckNeeded: (() => void) | undefined;
  readonly #onSendingAgain: ((messageId: string) => Promise<void>) | undefined;
  #loadedIdentity: LoadedThreemaIdentity | undefined;

  public constructor(options: ThreemaDesktopAdapterOptions) {
    this.#profileDir = options.profileDir;
    this.#logger = options.logger;
    this.#backendHost = options.backendHost ?? new HeadlessThreemaBackendHost();
    this.#onIncomingMessage = options.onIncomingMessage;
    this.#onIncomingReaction = options.onIncomingReaction;
    this.#onOwnReaction = options.onOwnReaction;
    this.#onIncomingEdit = options.onIncomingEdit;
    this.#onIncomingDelete = options.onIncomingDelete;
    this.#onIncomingReadReceipt = options.onIncomingReadReceipt;
    this.#onOwnReadReceipt = options.onOwnReadReceipt;
    this.#onOwnMessage = options.onOwnMessage;
    this.#onConnectionError = options.onConnectionError;
    this.#onConnectionState = options.onConnectionState;
    this.#onMessageGivenUp = options.onMessageGivenUp;
    this.#onUnsentCheckNeeded = options.onUnsentCheckNeeded;
    this.#onSendingAgain = options.onSendingAgain;
  }

  public async hasIdentity(): Promise<boolean> {
    for (const keyStoragePath of keyStoragePaths) {
      if (await fileExists(path.join(this.#profileDir, ...keyStoragePath))) {
        return true;
      }
    }

    return false;
  }

  public async loadExistingIdentity(options: LoadExistingIdentityOptions) {
    if (!(await this.hasIdentity())) {
      throw new NoThreemaIdentityError(this.#profileDir);
    }

    const identity = await this.#backendHost.loadExistingIdentity({
      ...options,
      profileDir: this.#profileDir,
      onIncomingMessage: this.#onIncomingMessage,
      onIncomingReaction: this.#onIncomingReaction,
      onOwnReaction: (reaction) => this.#handleOwnReaction(reaction),
      onIncomingEdit: this.#onIncomingEdit,
      onIncomingDelete: this.#onIncomingDelete,
      onIncomingReadReceipt: this.#onIncomingReadReceipt,
      onOwnReadReceipt: this.#onOwnReadReceipt,
      onOwnMessage: (message) => this.#handleOwnMessage(message),
      onConnectionError: this.#onConnectionError,
      onConnectionState: this.#onConnectionState,
      onMessageGivenUp: this.#onMessageGivenUp,
      onUnsentCheckNeeded: this.#onUnsentCheckNeeded,
      onSendingAgain: this.#onSendingAgain
    });
    this.#loadedIdentity = identity;
    return identity;
  }

  /** Pairs into a directory next to the profile; the parent process activates it after this one exits. */
  public async startPairing(options: StartPairingOptions) {
    const profileDir = await preparePairing(this.#profileDir, this.#logger);
    return await this.#backendHost.startPairing({ ...options, profileDir });
  }

  public async sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage> {
    // Register the expected observer echo BEFORE forwarding (content-keyed, since the
    // threemaMessageId isn't known yet) so a fast reflection cannot race the registration (#60).
    this.#registerPendingMessageEcho(messageEchoContentKey(options.conversationId, options.text, undefined));
    if (isGroupConversation(options.conversationId)) {
      const sendFn = this.#loadedIdentity?.sendGroupTextMessage;
      if (sendFn === undefined) {
        throw new ThreemaBackendIntegrationBlockedError(
          "Cannot send group text: Threema identity not loaded or sendGroupTextMessage not available"
        );
      }
      const result = await sendFn(options.conversationId, options.text, options.quotedMessageId);
      this.#registerPendingMessageEcho(result.messageId);
      return { threemaMessageId: result.messageId };
    }

    const sendFn = this.#loadedIdentity?.sendTextMessage;
    if (sendFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot send: Threema identity not loaded or sendTextMessage not available"
      );
    }

    const recipientIdentity = extractIdentityFromConversationId(options.conversationId);
    const result = await sendFn(recipientIdentity, options.text, options.quotedMessageId);
    this.#registerPendingMessageEcho(result.messageId);
    return { threemaMessageId: result.messageId };
  }

  public async sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage> {
    this.#registerPendingMessageEcho(messageEchoContentKey(options.conversationId, undefined, options.media));
    if (isGroupConversation(options.conversationId)) {
      const sendFn = this.#loadedIdentity?.sendGroupMediaMessage;
      if (sendFn === undefined) {
        throw new ThreemaBackendIntegrationBlockedError(
          "Cannot send group media: Threema identity not loaded or sendGroupMediaMessage not available"
        );
      }
      const result = await sendFn(options.conversationId, options.media);
      this.#registerPendingMessageEcho(result.messageId);
      return { threemaMessageId: result.messageId };
    }

    const sendFn = this.#loadedIdentity?.sendMediaMessage;
    if (sendFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot send media: Threema identity not loaded or sendMediaMessage not available"
      );
    }

    const recipientIdentity = extractIdentityFromConversationId(options.conversationId);
    const result = await sendFn(recipientIdentity, options.media);
    this.#registerPendingMessageEcho(result.messageId);
    return { threemaMessageId: result.messageId };
  }

  public async sendReaction(options: SendReactionOptions): Promise<void> {
    const sendFn = this.#loadedIdentity?.sendReaction;
    if (sendFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot send reaction: Threema identity not loaded or sendReaction not available"
      );
    }
    // Register the expected observer echo BEFORE forwarding, so a fast reflection cannot race the
    // registration and leak back to Matrix as a phone reaction (#23).
    this.#pendingReactionEchoes.set(
      reactionEchoKey(options.targetMessageId, options.emoji, options.action),
      Date.now() + REACTION_ECHO_TTL_MS
    );
    this.#pruneExpiredReactionEchoes();
    await sendFn(options.conversationId, options.targetMessageId, options.emoji, options.action);
  }

  /**
   * Own-reaction seam (#23): swallow the pending echo of a bridge-sent reaction (consume-once),
   * forward everything else (genuine reactions made on the owner's phone).
   */
  #handleOwnReaction(reaction: IncomingThreemaOwnReactionEvent): void | Promise<void> {
    const key = reactionEchoKey(reaction.targetMessageId, reaction.emoji, reaction.action);
    const expiry = this.#pendingReactionEchoes.get(key);
    if (expiry !== undefined) {
      this.#pendingReactionEchoes.delete(key);
      if (expiry > Date.now()) {
        return; // bridge echo — already applied from Matrix, do not mirror back
      }
    }
    return this.#onOwnReaction?.(reaction);
  }

  #pruneExpiredReactionEchoes(): void {
    const now = Date.now();
    for (const [key, expiry] of this.#pendingReactionEchoes) {
      if (expiry <= now) {
        this.#pendingReactionEchoes.delete(key);
      }
    }
  }

  /**
   * Register the expected observer echo of a just-sent message (WP8/#60), consume-once with a TTL.
   * Registered AFTER the send resolves — the threemaMessageId is only known then (unlike reactions,
   * whose target key is known upfront). A same-process race is possible if the observer's delta
   * fires before this registration lands; the events-store backstop in
   * ThreemaIncomingTextRouter.routeOwnMessage is the restart-safe second layer for that case. A
   * slipped echo mirrors as one duplicate message — accepted per plan.
   */
  #registerPendingMessageEcho(key: string): void {
    this.#pendingMessageEchoes.set(key, Date.now() + MESSAGE_ECHO_TTL_MS);
    this.#pruneExpiredMessageEchoes();
  }

  /**
   * Own-message seam (WP8/#60): swallow the pending echo of a bridge-sent message (consume-once),
   * forward everything else (genuine messages typed on the owner's phone).
   */
  #handleOwnMessage(message: IncomingThreemaOwnMessageEvent): void | Promise<void> {
    // Match either the content key (registered pre-send) or the threemaMessageId (post-send); the
    // former wins the reflection race, the latter is a belt-and-suspenders fallback.
    // One send registers two keys (content + threemaMessageId); consume BOTH on the first echo so a
    // single send swallows exactly one observation (consume-once), not two.
    const keys = [messageEchoContentKey(message.conversationTag, message.body, message.media), message.messageId];
    const now = Date.now();
    let isEcho = false;
    for (const key of keys) {
      const expiry = this.#pendingMessageEchoes.get(key);
      if (expiry !== undefined) {
        this.#pendingMessageEchoes.delete(key);
        if (expiry > now) isEcho = true;
      }
    }
    if (isEcho) return; // bridge echo — already sent from Matrix, do not mirror back
    return this.#onOwnMessage?.(message);
  }

  #pruneExpiredMessageEchoes(): void {
    const now = Date.now();
    for (const [key, expiry] of this.#pendingMessageEchoes) {
      if (expiry <= now) {
        this.#pendingMessageEchoes.delete(key);
      }
    }
  }

  public async editMessage(options: EditMessageOptions): Promise<void> {
    const editFn = this.#loadedIdentity?.editMessage;
    if (editFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot edit: Threema identity not loaded or editMessage not available"
      );
    }
    await editFn(options.conversationId, options.threemaMessageId, options.newText);
  }

  public async deleteMessage(options: DeleteMessageOptions): Promise<void> {
    const deleteFn = this.#loadedIdentity?.deleteMessage;
    if (deleteFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot delete: Threema identity not loaded or deleteMessage not available"
      );
    }
    await deleteFn(options.conversationId, options.threemaMessageId);
  }

  public async markRead(options: MarkReadOptions): Promise<void> {
    const markFn = this.#loadedIdentity?.markConversationRead;
    if (markFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot mark read: Threema identity not loaded or markConversationRead not available"
      );
    }
    await markFn(options.conversationId);
  }

  public async waitForBacklogProcessed(): Promise<void> {
    const waitFn = this.#loadedIdentity?.waitForBacklogProcessed;
    if (waitFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot wait for backlog: Threema identity not loaded or waitForBacklogProcessed not available"
      );
    }
    await waitFn();
  }

  public async listBackfillCandidates(sinceMs: number): Promise<BackfillCandidateList> {
    const listFn = this.#loadedIdentity?.listBackfillCandidates;
    if (listFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot backfill: Threema identity not loaded or listBackfillCandidates not available"
      );
    }
    return await listFn(sinceMs);
  }

  public async fetchBackfillMessage(conversationTag: string, messageId: string): Promise<BackfillFetchResult> {
    const fetchFn = this.#loadedIdentity?.fetchBackfillMessage;
    if (fetchFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot backfill: Threema identity not loaded or fetchBackfillMessage not available"
      );
    }
    return await fetchFn(conversationTag, messageId);
  }

  public async listUnsentMessages(): Promise<UnsentMessageList> {
    const listFn = this.#loadedIdentity?.listUnsentMessages;
    if (listFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot list unsent messages: Threema identity not loaded or listUnsentMessages not available"
      );
    }
    return await listFn();
  }

  public async sendMessagesAgain(
    messages: readonly MessageToSendAgain[],
    heldBackIds: readonly string[]
  ): Promise<void> {
    const sendFn = this.#loadedIdentity?.sendMessagesAgain;
    if (sendFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot send messages again: Threema identity not loaded or sendMessagesAgain not available"
      );
    }
    await sendFn(messages, heldBackIds);
  }

  public async finishSending(): Promise<void> {
    await this.#loadedIdentity?.finishSending?.();
  }

  public async disconnect(): Promise<void> {
    await this.#loadedIdentity?.disconnect?.();
    this.#loadedIdentity = undefined;
  }
}

/**
 * Extracts the Threema identity from a conversation ID.
 * Format: "contact-XXXXXXXX" → "XXXXXXXX"
 */
export function extractIdentityFromConversationId(conversationId: string): string {
  if (conversationId.startsWith("contact-")) {
    return conversationId.slice("contact-".length);
  }
  return conversationId;
}

function isGroupConversation(conversationId: string): boolean {
  return conversationId.startsWith("group-");
}

function reactionEchoKey(targetMessageId: string, emoji: string, action: string): string {
  return `${targetMessageId}|${emoji}|${action}`;
}

// Content-derived echo key, computable *before* a send (unlike the threemaMessageId, only known
// after). Registered before forwarding to the vendor so a fast observer reflection cannot race the
// registration (the threemaMessageId-keyed entry alone loses that race — WP8/#60 echo bug).
function messageEchoContentKey(
  conversationId: string,
  body: string | undefined,
  media: { readonly bytes: { readonly length: number }; readonly mimeType: string } | undefined
): string {
  if (media !== undefined) return `${conversationId}|m|${media.bytes.length}|${media.mimeType}`;
  return `${conversationId}|t|${body ?? ""}`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}
