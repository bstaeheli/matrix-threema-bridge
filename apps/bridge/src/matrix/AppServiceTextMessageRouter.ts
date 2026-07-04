import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import { InMemoryReactionStore, MATRIX_SELF_REACTOR, type ReactionStore } from "../storage/reactions.js";
import type { BackfillMessageMedia, SentThreemaMessage, ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";

export interface MatrixTextMessageEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  readonly content: {
    readonly msgtype: string;
    readonly body: string;
    readonly url?: string;
    readonly filename?: string;
    readonly info?: {
      readonly mimetype?: string;
      readonly size?: number;
      readonly w?: number;
      readonly h?: number;
    };
    /** Matrix event this message replies to (rich reply); bridged to a Threema quote. */
    readonly inReplyToEventId?: string;
  };
}

export interface ThreemaClientRegistry {
  getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient>;
}

export interface AppServiceTextMessageRouterOptions {
  readonly portals: PortalStore;
  readonly clients: ThreemaClientRegistry;
  readonly events: BridgeEventStore;
  /** Reaction mapping/dedup store. Defaults to an in-memory store (suitable for tests). */
  readonly reactions?: ReactionStore;
  readonly downloadMatrixContent?: (mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>;
}

export interface RoutedMatrixTextMessage {
  readonly portal: Portal;
  /** Absent when the event was deduplicated (a prior delivery already claimed this eventId). */
  readonly sentMessage?: SentThreemaMessage;
  /** True when this event was a redelivery and was skipped without sending to Threema. */
  readonly deduplicated?: true;
}

export interface MatrixReactionEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  /** The Matrix event id the reaction annotates. */
  readonly targetEventId: string;
  readonly emoji: string;
}

export interface RoutedMatrixReaction {
  readonly portal: Portal;
  /** True when this reaction event was a redelivery and was skipped. */
  readonly deduplicated?: true;
  /** True when the annotated message has no Threema counterpart and was dropped (no-op). */
  readonly unknownTarget?: true;
}

export interface MatrixRedactionEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  /** The Matrix event id being redacted. */
  readonly redactsEventId: string;
}

export interface MatrixEditEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  /** The original Matrix event id being replaced (m.replace target). */
  readonly targetEventId: string;
  /** The replacement plain-text body (from m.new_content). */
  readonly newText: string;
}

export interface RoutedMatrixEdit {
  readonly portal: Portal;
  /** True when the edited message has no Threema counterpart and was dropped (no-op). */
  readonly unknownTarget?: true;
}

export interface MatrixReadReceipt {
  readonly roomId: string;
  readonly sender: string;
}

export class MatrixPortalNotFoundError extends Error {
  public constructor(roomId: string) {
    super(`No Threema portal is mapped to Matrix room: ${roomId}`);
    this.name = "MatrixPortalNotFoundError";
  }
}

export class MatrixEventOwnershipError extends Error {
  public constructor(sender: string, ownerMatrixUserId: string, roomId: string) {
    super(`Matrix event from ${sender} in ${roomId} does not belong to owning Matrix user ${ownerMatrixUserId}`);
    this.name = "MatrixEventOwnershipError";
  }
}

export class UnsupportedMatrixMessageError extends Error {
  public constructor(msgtype: string) {
    super(`Unsupported Matrix message type for Threema bridge: ${msgtype}`);
    this.name = "UnsupportedMatrixMessageError";
  }
}

export class MatrixMediaUrlMissingError extends Error {
  public constructor(msgtype: string) {
    super(`Matrix ${msgtype} event is missing an mxc url`);
    this.name = "MatrixMediaUrlMissingError";
  }
}

export class MatrixMediaDownloadUnavailableError extends Error {
  public constructor() {
    super("Matrix media download is not configured for this bridge runtime");
    this.name = "MatrixMediaDownloadUnavailableError";
  }
}

export class AppServiceTextMessageRouter {
  readonly #portals: PortalStore;
  readonly #clients: ThreemaClientRegistry;
  readonly #events: BridgeEventStore;
  readonly #reactions: ReactionStore;
  readonly #downloadMatrixContent:
    | ((mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>)
    | undefined;

  public constructor(options: AppServiceTextMessageRouterOptions) {
    this.#portals = options.portals;
    this.#clients = options.clients;
    this.#events = options.events;
    this.#reactions = options.reactions ?? new InMemoryReactionStore();
    this.#downloadMatrixContent = options.downloadMatrixContent;
  }

  public async routeMatrixEvent(event: MatrixTextMessageEvent): Promise<RoutedMatrixTextMessage> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) {
      throw new MatrixPortalNotFoundError(event.roomId);
    }

    if (event.sender !== portal.ownerMatrixUserId) {
      throw new MatrixEventOwnershipError(event.sender, portal.ownerMatrixUserId, event.roomId);
    }

    // Double-puppet own-message mirror (WP8/#60): the owner's own Threema message was already
    // mirrored to this exact Matrix event id by ThreemaIncomingTextRouter.routeOwnMessage
    // (direction="threema-to-matrix") BEFORE the homeserver replays it back through the AS
    // transaction stream — an owner-token send is not covered by the AS-namespace suppressEcho
    // filter, and event.sender IS portal.ownerMatrixUserId (the owner sent it as themselves), so
    // it reaches here looking exactly like a genuine Matrix-typed message. The events idempotency
    // index is composite on (owner, login, matrixEventId, direction) (migrations.ts
    // events_matrix_dedup_idx), so the claim below would treat this as a brand-new
    // matrix-to-threema event and re-send it to Threema, looping the just-arrived phone message
    // straight back out. Guard explicitly (mirrors the reaction dedup below): any existing mapping
    // for this matrixEventId, in either direction, means it was already bridged.
    const alreadyBridged = await this.#events.getThreemaMessageIdForMatrixEvent(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.eventId
    );
    if (alreadyBridged !== undefined) {
      return { portal, deduplicated: true };
    }

    // Atomically claim this Matrix event before sending. If the claim is not inserted, a prior
    // delivery already owns it (homeserver redelivery): skip to avoid duplicate Threema sends.
    const { inserted } = await this.#events.recordEvent({
      ownerMatrixUserId: portal.ownerMatrixUserId,
      loginId: portal.loginId,
      direction: "matrix-to-threema",
      matrixEventId: event.eventId
    });
    if (!inserted) {
      return { portal, deduplicated: true };
    }

    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    let sentMessage: SentThreemaMessage;
    try {
      sentMessage = await this.#routeMessage(client, portal, event);
    } catch (error) {
      // Send failed: release the claim so a retry/redelivery can re-send.
      await this.#events.releaseEvent(portal.ownerMatrixUserId, portal.loginId, {
        matrixEventId: event.eventId
      });
      throw error;
    }

    await this.#events.attachThreemaMessageId(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.eventId,
      sentMessage.threemaMessageId
    );

    return { portal, sentMessage };
  }

  /**
   * Apply a Matrix `m.reaction` on the annotated message's Threema counterpart. Dedups redelivery
   * via the events claim; degrades to a no-op when the annotated message has no Threema mapping.
   */
  public async routeMatrixReaction(event: MatrixReactionEvent): Promise<RoutedMatrixReaction> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) {
      throw new MatrixPortalNotFoundError(event.roomId);
    }
    if (event.sender !== portal.ownerMatrixUserId) {
      throw new MatrixEventOwnershipError(event.sender, portal.ownerMatrixUserId, event.roomId);
    }

    // Owner-token double-puppet mirrors are NOT covered by the AS suppressEcho filter (which only
    // knows the appservice namespace): a Threema reaction the bridge just mirrored as the owner
    // (#23) comes back through the AS transaction looking like a genuine owner reaction. If this
    // event id is already recorded as a threema-to-matrix mirror, drop it here — otherwise it
    // would loop straight back to Threema.
    const mirrored = await this.#reactions.findByMatrixReactionEventId(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.eventId
    );
    if (mirrored !== undefined && mirrored.direction === "threema-to-matrix") {
      return { portal, deduplicated: true };
    }

    // Claim the reaction event before sending, to dedup homeserver redelivery.
    const { inserted } = await this.#events.recordEvent({
      ownerMatrixUserId: portal.ownerMatrixUserId,
      loginId: portal.loginId,
      direction: "matrix-to-threema",
      matrixEventId: event.eventId
    });
    if (!inserted) {
      return { portal, deduplicated: true };
    }

    const targetThreemaMessageId = await this.#events.getThreemaMessageIdForMatrixEvent(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.targetEventId
    );
    if (targetThreemaMessageId === undefined) {
      // Annotated message predates the bridge / isn't mapped: nothing to react to. Keep the claim
      // (the event is fully processed) and report it as a no-op.
      return { portal, unknownTarget: true };
    }

    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    try {
      await client.sendReaction({
        conversationId: portal.threemaConversationId,
        targetMessageId: targetThreemaMessageId,
        emoji: event.emoji,
        action: "apply"
      });
    } catch (error) {
      await this.#events.releaseEvent(portal.ownerMatrixUserId, portal.loginId, { matrixEventId: event.eventId });
      throw error;
    }

    // Remember the mapping so a later redaction of this reaction can withdraw it on Threema.
    await this.#reactions.recordReaction({
      ownerMatrixUserId: portal.ownerMatrixUserId,
      loginId: portal.loginId,
      targetThreemaMessageId,
      senderIdentity: MATRIX_SELF_REACTOR,
      emoji: event.emoji,
      direction: "matrix-to-threema",
      matrixReactionEventId: event.eventId
    });

    return { portal };
  }

  /**
   * Handle a Matrix `m.room.redaction`. Two cases, tried in order: (1) it redacts a reaction the
   * bridge applied on Threema → withdraw it; (2) it redacts a bridged message → delete-for-everyone
   * on Threema. Returns `handled: false` when the redaction targets something the bridge does not own.
   */
  public async routeMatrixRedaction(event: MatrixRedactionEvent): Promise<{ readonly handled: boolean }> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) return { handled: false };
    if (event.sender !== portal.ownerMatrixUserId) return { handled: false };

    const reaction = await this.#reactions.findByMatrixReactionEventId(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.redactsEventId
    );
    if (reaction !== undefined && reaction.direction === "matrix-to-threema") {
      const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
      await client.sendReaction({
        conversationId: portal.threemaConversationId,
        targetMessageId: reaction.targetThreemaMessageId,
        emoji: reaction.emoji,
        action: "withdraw"
      });
      await this.#reactions.deleteByContent(reaction);
      return { handled: true };
    }

    // Not a bridged reaction — try message deletion. Redelivery is safe: Threema's delete task
    // guards an already-deleted message, so no dedup claim is needed here.
    const targetThreemaMessageId = await this.#events.getThreemaMessageIdForMatrixEvent(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.redactsEventId
    );
    if (targetThreemaMessageId === undefined) {
      return { handled: false };
    }
    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    await client.deleteMessage({
      conversationId: portal.threemaConversationId,
      threemaMessageId: targetThreemaMessageId
    });
    return { handled: true };
  }

  /**
   * Apply a Matrix `m.replace` edit on the mapped message's Threema counterpart. Degrades to a
   * no-op when the edited message has no Threema mapping (pre-bridge history). Edits are naturally
   * idempotent, so no dedup claim is taken.
   */
  public async routeMatrixEdit(event: MatrixEditEvent): Promise<RoutedMatrixEdit> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) {
      throw new MatrixPortalNotFoundError(event.roomId);
    }
    if (event.sender !== portal.ownerMatrixUserId) {
      throw new MatrixEventOwnershipError(event.sender, portal.ownerMatrixUserId, event.roomId);
    }

    const targetThreemaMessageId = await this.#events.getThreemaMessageIdForMatrixEvent(
      portal.ownerMatrixUserId,
      portal.loginId,
      event.targetEventId
    );
    if (targetThreemaMessageId === undefined) {
      return { portal, unknownTarget: true };
    }

    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    await client.editMessage({
      conversationId: portal.threemaConversationId,
      threemaMessageId: targetThreemaMessageId,
      newText: event.newText
    });
    return { portal };
  }

  /**
   * Mark the Threema conversation behind a portal as read in response to a Matrix read receipt from
   * the portal owner. Receipts from ghosts/other users are ignored (so mirrored Threema→Matrix read
   * receipts do not loop back). Threema's own read-receipt privacy policy still gates what the
   * contact sees.
   */
  public async routeMatrixReadReceipt(event: MatrixReadReceipt): Promise<{ readonly handled: boolean }> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) return { handled: false };
    if (event.sender !== portal.ownerMatrixUserId) return { handled: false };

    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    await client.markRead({ conversationId: portal.threemaConversationId });
    return { handled: true };
  }

  async #routeMessage(
    client: ThreemaBridgeClient,
    portal: Portal,
    event: MatrixTextMessageEvent
  ): Promise<SentThreemaMessage> {
    if (event.content.msgtype === "m.text") {
      // Resolve a rich reply to the Threema message it quotes. Unknown original (pre-bridge
      // history) → quotedMessageId stays undefined and we send a plain message.
      const quotedMessageId =
        event.content.inReplyToEventId === undefined
          ? undefined
          : await this.#events.getThreemaMessageIdForMatrixEvent(
              portal.ownerMatrixUserId,
              portal.loginId,
              event.content.inReplyToEventId
            );
      return await client.sendTextMessage({
        conversationId: portal.threemaConversationId,
        text: event.content.body,
        ...(quotedMessageId !== undefined ? { quotedMessageId } : {})
      });
    }

    if (!isSupportedMatrixMediaType(event.content.msgtype)) {
      throw new UnsupportedMatrixMessageError(event.content.msgtype);
    }
    if (typeof event.content.url !== "string") {
      throw new MatrixMediaUrlMissingError(event.content.msgtype);
    }
    if (this.#downloadMatrixContent === undefined) {
      throw new MatrixMediaDownloadUnavailableError();
    }

    const downloaded = await this.#downloadMatrixContent(event.content.url);
    const mimeType = normalizeMimeType(event.content.info?.mimetype ?? downloaded.contentType);
    const fileName = event.content.filename ?? event.content.body;
    const media: BackfillMessageMedia = {
      type: event.content.msgtype === "m.image" ? "image" : "file",
      mimeType,
      fileName,
      ...(event.content.filename !== undefined &&
        event.content.body !== event.content.filename &&
        event.content.body !== "" && { caption: event.content.body }),
      bytes: downloaded.data
    };

    return await client.sendMediaMessage({
      conversationId: portal.threemaConversationId,
      media
    });
  }
}

function isSupportedMatrixMediaType(msgtype: string): boolean {
  return msgtype === "m.image" || msgtype === "m.file" || msgtype === "m.video" || msgtype === "m.audio";
}

function normalizeMimeType(contentType: string | undefined): string {
  if (contentType === undefined || contentType.trim() === "") {
    return "application/octet-stream";
  }
  return contentType.split(";", 1)[0]?.trim() || "application/octet-stream";
}
