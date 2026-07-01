import { access } from "node:fs/promises";
import path from "node:path";
import {
  type BackfillMessage,
  type IncomingThreemaMessageEvent,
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
  type ThreemaDesktopAdapterOptions
} from "./ThreemaBridgeClient.js";
import { HeadlessThreemaBackendHost } from "./HeadlessThreemaBackendHost.js";

const keyStoragePaths = [
  ["data", "keystorage.bin"],
  ["data", "keystorage.pb3"]
] as const;

export class ThreemaDesktopAdapter implements ThreemaBridgeClient {
  readonly #profileDir: string;
  readonly #backendHost: NonNullable<ThreemaDesktopAdapterOptions["backendHost"]>;
  readonly #onIncomingMessage: ((message: IncomingThreemaMessageEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReaction: ((reaction: IncomingThreemaReactionEvent) => void | Promise<void>) | undefined;
  readonly #onIncomingReadReceipt: ((receipt: IncomingThreemaReadReceiptEvent) => void | Promise<void>) | undefined;
  readonly #onConnectionError: ((error: Error) => void) | undefined;
  #loadedIdentity: LoadedThreemaIdentity | undefined;

  public constructor(options: ThreemaDesktopAdapterOptions) {
    this.#profileDir = options.profileDir;
    this.#backendHost = options.backendHost ?? new HeadlessThreemaBackendHost();
    this.#onIncomingMessage = options.onIncomingMessage;
    this.#onIncomingReaction = options.onIncomingReaction;
    this.#onIncomingReadReceipt = options.onIncomingReadReceipt;
    this.#onConnectionError = options.onConnectionError;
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
      onIncomingReadReceipt: this.#onIncomingReadReceipt,
      onConnectionError: this.#onConnectionError
    });
    this.#loadedIdentity = identity;
    return identity;
  }

  public async startPairing(options: StartPairingOptions) {
    const { rm, mkdir } = await import("node:fs/promises");
    await rm(this.#profileDir, { recursive: true, force: true });
    await mkdir(this.#profileDir, { recursive: true });
    return await this.#backendHost.startPairing({ ...options, profileDir: this.#profileDir });
  }

  public async sendTextMessage(options: SendTextMessageOptions): Promise<SentThreemaMessage> {
    if (isGroupConversation(options.conversationId)) {
      const sendFn = this.#loadedIdentity?.sendGroupTextMessage;
      if (sendFn === undefined) {
        throw new ThreemaBackendIntegrationBlockedError(
          "Cannot send group text: Threema identity not loaded or sendGroupTextMessage not available"
        );
      }
      const result = await sendFn(options.conversationId, options.text, options.quotedMessageId);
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
    return { threemaMessageId: result.messageId };
  }

  public async sendMediaMessage(options: SendMediaMessageOptions): Promise<SentThreemaMessage> {
    if (isGroupConversation(options.conversationId)) {
      const sendFn = this.#loadedIdentity?.sendGroupMediaMessage;
      if (sendFn === undefined) {
        throw new ThreemaBackendIntegrationBlockedError(
          "Cannot send group media: Threema identity not loaded or sendGroupMediaMessage not available"
        );
      }
      const result = await sendFn(options.conversationId, options.media);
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
    return { threemaMessageId: result.messageId };
  }

  public async sendReaction(options: SendReactionOptions): Promise<void> {
    const sendFn = this.#loadedIdentity?.sendReaction;
    if (sendFn === undefined) {
      throw new ThreemaBackendIntegrationBlockedError(
        "Cannot send reaction: Threema identity not loaded or sendReaction not available"
      );
    }
    await sendFn(options.conversationId, options.targetMessageId, options.emoji, options.action);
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

  public async backfillMessagesSince(sinceMs: number, maxMessages?: number): Promise<readonly BackfillMessage[]> {
    const backfillFn = this.#loadedIdentity?.backfillMessagesSince;
    if (backfillFn === undefined) {
      return [];
    }
    return await backfillFn(sinceMs, maxMessages);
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
