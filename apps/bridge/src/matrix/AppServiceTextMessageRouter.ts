import type { MirroredMarker } from "./DoublePuppet.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import { InMemoryReactionStore, MATRIX_SELF_REACTOR, type ReactionStore } from "../storage/reactions.js";
import type { BackfillMessageMedia, SentThreemaMessage, ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import { mayHaveArrived, toError, UserFacingError } from "../userMessage.js";
import { withTimeout } from "../worker/ChildWorkerClient.js";
import {
  detectHeifType,
  detectImageType,
  isClearlyNotAnImage,
  positiveSize,
  readImageSize,
  type ImageSize
} from "./imageContent.js";

const DEFAULT_THUMBNAIL_TIMEOUT_MS = 3_000;
/** The next messages of the room wait for a file, so it must not take forever. */
const DEFAULT_MEDIA_TIMEOUT_MS = 2 * 60_000;
/**
 * Threema recommends at most 512x512 for thumbnails but does not enforce it. Synapse serves the
 * next larger pre-generated size (640x480 or 800x600 by default) for a 512x512 request, and the
 * bridge has no image library to shrink it, so accept up to that size and drop anything larger.
 */
const MAX_THUMBNAIL_EDGE = 800;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
/**
 * Only the UI of Threema Desktop checks sizes. What Threema's servers refuse stays first in the queue of the
 * session, and nothing else is sent or received any more. The blob server takes 100 MiB, and the encryption adds
 * 16 bytes.
 */
const MAX_FILE_BYTES = 100 * 1024 * 1024 - 16;
/** The chat server takes 8192 bytes with everything around the content. Threema's protocol recommends this limit. */
const MAX_CONTENT_BYTES = 7000;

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
  /** The Threema identity of a login, to find the reactions of its owner. */
  readonly ownThreemaIdentity?: (loginId: string) => Promise<string | undefined>;
  /** The marker of an event of a double-puppeted owner; fails if the event cannot be read. */
  readonly getMirroredMarker?: (
    ownerMatrixUserId: string,
    roomId: string,
    eventId: string
  ) => Promise<MirroredMarker | undefined>;
  /** True if a read receipt must wait, as a message of this conversation is not in Matrix yet. */
  readonly holdReadReceipt?: (
    login: Pick<Portal, "ownerMatrixUserId" | "loginId">,
    threemaConversationId: string
  ) => boolean;
  readonly downloadMatrixContent?: (mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>;
  /** Fetches a preview from the homeserver. Images are sent without one when absent or failing. */
  readonly downloadMatrixThumbnail?: (mxcUrl: string, timeoutMs: number) => Promise<Buffer>;
  readonly thumbnailTimeoutMs?: number;
  readonly mediaTimeoutMs?: number;
  readonly logger?: { warn(context: object, message: string): void; info(context: object, message: string): void };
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

/** An event with the marker of this bridge, see {@link AppServiceTextMessageRouter.acceptMirrored}. */
export interface MirroredMatrixEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  readonly type: string;
  readonly sentAtMs?: number;
  readonly mirrored: MirroredMarker;
  readonly relatesTo?: { readonly event_id?: string; readonly key?: string };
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

export class MatrixMediaNotAnImageError extends Error {
  public constructor() {
    super("The file sent as an image is not an image (it is empty, a web page or an error message)");
    this.name = "MatrixMediaNotAnImageError";
  }
}

export class MatrixMediaDownloadUnavailableError extends Error {
  public constructor() {
    super("Matrix media download is not configured for this bridge runtime");
    this.name = "MatrixMediaDownloadUnavailableError";
  }
}

export class MatrixMediaDownloadError extends Error {
  public constructor(cause: unknown) {
    super("Could not load the file from the homeserver", { cause: toError(cause) });
    this.name = "MatrixMediaDownloadError";
  }
}

export class AppServiceTextMessageRouter {
  readonly #portals: PortalStore;
  readonly #clients: ThreemaClientRegistry;
  readonly #events: BridgeEventStore;
  readonly #reactions: ReactionStore;
  readonly #ownThreemaIdentity: NonNullable<AppServiceTextMessageRouterOptions["ownThreemaIdentity"]>;
  readonly #getMirroredMarker: AppServiceTextMessageRouterOptions["getMirroredMarker"];
  readonly #holdReadReceipt: NonNullable<AppServiceTextMessageRouterOptions["holdReadReceipt"]>;
  readonly #downloadMatrixContent:
    ((mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>) | undefined;
  readonly #downloadMatrixThumbnail: AppServiceTextMessageRouterOptions["downloadMatrixThumbnail"];
  readonly #thumbnailTimeoutMs: number;
  readonly #mediaTimeoutMs: number;
  readonly #logger: AppServiceTextMessageRouterOptions["logger"];

  public constructor(options: AppServiceTextMessageRouterOptions) {
    this.#portals = options.portals;
    this.#clients = options.clients;
    this.#events = options.events;
    this.#reactions = options.reactions ?? new InMemoryReactionStore();
    this.#ownThreemaIdentity = options.ownThreemaIdentity ?? (() => Promise.resolve(undefined));
    this.#getMirroredMarker = options.getMirroredMarker;
    this.#holdReadReceipt = options.holdReadReceipt ?? (() => false);
    const download = options.downloadMatrixContent;
    this.#downloadMatrixContent =
      download &&
      (async (mxcUrl) => {
        try {
          return await download(mxcUrl);
        } catch (error) {
          throw new MatrixMediaDownloadError(error);
        }
      });
    this.#downloadMatrixThumbnail = options.downloadMatrixThumbnail;
    this.#thumbnailTimeoutMs = options.thumbnailTimeoutMs ?? DEFAULT_THUMBNAIL_TIMEOUT_MS;
    this.#mediaTimeoutMs = options.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    this.#logger = options.logger;
  }

  /**
   * True if the event is what the bridge itself sent as its sender (double puppeting). The homeserver can
   * deliver it before the bridge knows its event id, or after a restart in between, so the marker in the
   * content decides, and the mapping is stored here if it is still missing.
   *
   * False for a copy of the marker in something that the owner sent: a forwarded message is in another room,
   * or its Threema message already belongs to another event, see {@link #isSecondSend}.
   */
  public async acceptMirrored(event: MirroredMatrixEvent): Promise<boolean> {
    const { mirrored, eventId, roomId, sender } = event;
    const portal = mirrored.roomId === roomId ? await this.#portals.getPortalByMatrixRoomId(roomId) : undefined;
    if (portal === undefined || portal.ownerMatrixUserId !== sender) return false;
    const { ownerMatrixUserId, loginId } = portal;

    if (event.type === "m.reaction") {
      await this.#attachMirroredReaction(portal, event);
      return true;
    }
    if (event.type === "m.room.redaction") return true;

    const { threemaMessageId } = mirrored;
    if (threemaMessageId === undefined) return false;
    const now = Date.now();
    const { inserted } = await this.#events.recordEvent({
      ownerMatrixUserId,
      loginId,
      direction: "threema-to-matrix",
      matrixEventId: eventId,
      threemaMessageId,
      // Not the time of the delivery: after an outage, the backfill would skip what arrived in between.
      timestamp: new Date(Math.min(event.sentAtMs ?? now, now))
    });
    if (inserted) {
      this.#logger?.info(
        { loginId, tag: portal.threemaConversationId, threemaMessageId },
        "Own Threema message came back from Matrix before it was stored; stored it now"
      );
      return true;
    }
    if (
      (await this.#events.getThreemaMessageIdForMatrixEvent(ownerMatrixUserId, loginId, eventId)) === threemaMessageId
    ) {
      return true;
    }
    return await this.#isSecondSend(portal, mirrored);
  }

  /**
   * The Threema message already belongs to another event. If the answer to a send is lost and the homeserver
   * then restarts, it does not recognise the repeated request, and the bridge creates a second event. That must
   * not go to the contact, a copy that the owner made must. A copy has the send ID of the first event.
   *
   * ponytail: a copy of such a second event in the same room counts as a second send too, so it does not reach
   * the contact. To tell them apart, the send IDs of second events would have to be stored.
   */
  async #isSecondSend(portal: Portal, { threemaMessageId, sendId }: MirroredMarker): Promise<boolean> {
    if (sendId === undefined || threemaMessageId === undefined || this.#getMirroredMarker === undefined) return false;
    const { ownerMatrixUserId, loginId, matrixRoomId } = portal;
    const firstEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      ownerMatrixUserId,
      loginId,
      threemaMessageId
    );
    if (firstEventId === undefined) return false;
    let first: MirroredMarker | undefined;
    try {
      first = await this.#getMirroredMarker(ownerMatrixUserId, matrixRoomId, firstEventId);
    } catch (err) {
      this.#logger?.warn({ err, loginId, threemaMessageId }, "Could not tell a second send from a copy; sending it");
      return false;
    }
    // Without a marker, the first event was redacted.
    if (first === undefined || first.sendId === sendId) return false;
    this.#logger?.warn({ loginId, threemaMessageId }, "Own Threema message is in Matrix twice; not sent to Threema");
    return true;
  }

  async #attachMirroredReaction({ ownerMatrixUserId, loginId }: Portal, event: MirroredMatrixEvent): Promise<void> {
    const { event_id: targetEventId, key: emoji } = event.relatesTo ?? {};
    const senderIdentity = await this.#ownThreemaIdentity(loginId);
    if (targetEventId === undefined || emoji === undefined || senderIdentity === undefined) return;
    const targetThreemaMessageId = await this.#events.getThreemaMessageIdForMatrixEvent(
      ownerMatrixUserId,
      loginId,
      targetEventId
    );
    if (targetThreemaMessageId === undefined) return;
    const key = { ownerMatrixUserId, loginId, targetThreemaMessageId, senderIdentity, emoji };
    const reaction = await this.#reactions.findByContent(key);
    if (reaction !== undefined && reaction.matrixReactionEventId === undefined) {
      await this.#reactions.setMatrixReactionEventId(key, event.eventId);
    }
  }

  public async getPortal(roomId: string): Promise<Portal | undefined> {
    return await this.#portals.getPortalByMatrixRoomId(roomId);
  }

  public async deletePortal({ ownerMatrixUserId, loginId, threemaConversationId }: Portal): Promise<void> {
    await this.#portals.deletePortal(ownerMatrixUserId, loginId, threemaConversationId);
  }

  public async routeMatrixEvent(event: MatrixTextMessageEvent): Promise<RoutedMatrixTextMessage> {
    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) {
      throw new MatrixPortalNotFoundError(event.roomId);
    }

    if (event.sender !== portal.ownerMatrixUserId) {
      throw new MatrixEventOwnershipError(event.sender, portal.ownerMatrixUserId, event.roomId);
    }

    // Claim this Matrix event before sending. If the claim is not inserted, a prior
    // delivery already owns it (homeserver redelivery), or the event was mirrored from Threema (by an
    // older bridge version, without the marker for acceptMirrored): skip to avoid duplicate Threema sends.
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
      // Send failed: release the claim so a retry/redelivery can re-send. But if Threema may have the message, the
      // claim is what tells it from one that the owner wrote there (ThreemaIncomingTextRouter.#isFromMatrix).
      if (!mayHaveArrived(error)) {
        await this.#events.releaseEvent(portal.ownerMatrixUserId, portal.loginId, {
          matrixEventId: event.eventId
        });
      }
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

    // A reaction that an older bridge version mirrored as the owner carries no marker (see acceptMirrored).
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
   * on Threema. Returns `handled: false` when the redaction targets something the bridge does not own, with
   * `unknownTarget` if it could be a message that is not in Threema.
   * `onHandedOver` is called as soon as later events cannot overtake it any more: Threema applies a deletion only
   * once it is connected.
   */
  public async routeMatrixRedaction(
    event: MatrixRedactionEvent,
    onHandedOver?: () => void
  ): Promise<{ readonly handled: boolean; readonly unknownTarget?: true }> {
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
      return { handled: false, unknownTarget: true };
    }
    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    const deleted = client.deleteMessage({
      conversationId: portal.threemaConversationId,
      threemaMessageId: targetThreemaMessageId
    });
    onHandedOver?.();
    await deleted;
    return { handled: true };
  }

  /**
   * Apply a Matrix `m.replace` edit on the mapped message's Threema counterpart. Degrades to a
   * no-op when the edited message has no Threema mapping (pre-bridge history). Edits are naturally
   * idempotent, so no dedup claim is taken. For `onHandedOver`, see {@link routeMatrixRedaction}.
   */
  public async routeMatrixEdit(event: MatrixEditEvent, onHandedOver?: () => void): Promise<RoutedMatrixEdit> {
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

    assertTextFits(event.newText);
    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    const edited = client.editMessage({
      conversationId: portal.threemaConversationId,
      threemaMessageId: targetThreemaMessageId,
      newText: event.newText
    });
    onHandedOver?.();
    await edited;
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

    if (this.#holdReadReceipt(portal, portal.threemaConversationId)) return { handled: true };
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
      assertTextFits(event.content.body);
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

    assertFileFits(event.content.info?.size ?? 0); // saves the download, but the client may not tell the size
    const downloaded = await withTimeout(
      this.#downloadMatrixContent(event.content.url),
      this.#mediaTimeoutMs,
      `The file could not be loaded within ${this.#mediaTimeoutMs / 1000} seconds. It was not sent, please send it again.`
    );
    assertFileFits(downloaded.data.length);
    const isImage = event.content.msgtype === "m.image";
    const imageType = isImage ? detectImageType(downloaded.data) : undefined;
    if (isImage && imageType === undefined && isClearlyNotAnImage(downloaded.data)) {
      throw new MatrixMediaNotAnImageError();
    }
    let mimeType = imageType?.mimeType ?? normalizeMimeType(event.content.info?.mimetype ?? downloaded.contentType);
    if (isImage && imageType === undefined) {
      mimeType = correctUndetectedMimeType(mimeType, downloaded.data);
    }
    const originalFileName = event.content.filename ?? event.content.body;
    const fileName =
      imageType === undefined ? originalFileName : withFileExtension(originalFileName, imageType.extension);
    // Other formats get no preview: upstream sends them as plain files without a thumbnail, except
    // AVIF, which it sends as an image but Synapse cannot create a thumbnail for.
    const thumbnail =
      imageType === undefined ? undefined : await this.#fetchThumbnail(event.content.url, event.eventId);
    const dimensions = isImage
      ? (positiveSize(event.content.info?.w, event.content.info?.h) ??
        displayedSize(readImageSize(downloaded.data), thumbnail?.size))
      : undefined;
    const media: BackfillMessageMedia = {
      type: isImage ? "image" : "file",
      mimeType,
      fileName,
      ...(event.content.filename !== undefined &&
        event.content.body !== event.content.filename &&
        event.content.body !== "" && { caption: event.content.body }),
      bytes: downloaded.data,
      ...(thumbnail !== undefined && { thumbnail: { mimeType: thumbnail.mimeType, bytes: thumbnail.bytes } }),
      ...(dimensions !== undefined && { dimensions })
    };

    assertDescriptionFits(media);

    return await client.sendMediaMessage({
      conversationId: portal.threemaConversationId,
      media
    });
  }

  /** Best effort: a missing preview must never block or fail the image itself. */
  async #fetchThumbnail(
    mxcUrl: string,
    eventId: string
  ): Promise<{ readonly mimeType: string; readonly bytes: Buffer; readonly size: ImageSize } | undefined> {
    if (this.#downloadMatrixThumbnail === undefined) return undefined;
    try {
      const bytes = await withTimeout(
        this.#downloadMatrixThumbnail(mxcUrl, this.#thumbnailTimeoutMs),
        this.#thumbnailTimeoutMs,
        `timed out after ${this.#thumbnailTimeoutMs}ms`
      );
      const mimeType = detectImageType(bytes)?.mimeType;
      const size = readImageSize(bytes);
      if (mimeType === undefined || size === undefined) {
        throw new Error("not a valid JPEG or PNG");
      }
      if (Math.max(size.width, size.height) > MAX_THUMBNAIL_EDGE || bytes.length > MAX_THUMBNAIL_BYTES) {
        throw new Error(`too large (${size.width}x${size.height}, ${bytes.length} bytes)`);
      }
      return { mimeType, bytes, size };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#logger?.warn({ eventId, reason }, "No Matrix thumbnail available, sending image without preview");
      return undefined;
    }
  }
}

export function isTextTooLong(text: string): boolean {
  return Buffer.byteLength(text) > MAX_CONTENT_BYTES;
}

function assertTextFits(text: string): void {
  if (isTextTooLong(text)) {
    throw new UserFacingError(
      "The text is too long for Threema. Please shorten it, or split it into several messages."
    );
  }
}

function assertFileFits(size: number): void {
  if (size > MAX_FILE_BYTES) {
    throw new UserFacingError("The file is too large for Threema (at most 100 MiB). Please send a smaller file.");
  }
}

/** Threema sends these as JSON, where for example a line break takes two bytes. */
function assertDescriptionFits({ fileName, caption, mimeType }: BackfillMessageMedia): void {
  if (Buffer.byteLength(JSON.stringify([fileName, caption, mimeType])) > MAX_CONTENT_BYTES) {
    throw new UserFacingError(
      "The caption or the file name is too long for Threema. Please shorten it, or send the caption as a separate message."
    );
  }
}

/**
 * Homeserver thumbnails have the EXIF rotation applied, image headers do not. Swap the sides when
 * the two disagree about landscape vs. portrait.
 */
function displayedSize(stored: ImageSize | undefined, thumbnail: ImageSize | undefined): ImageSize | undefined {
  if (stored === undefined || thumbnail === undefined) return stored;
  const isRotated = (stored.width - stored.height) * (thumbnail.width - thumbnail.height) < 0;
  return isRotated ? { width: stored.height, height: stored.width } : stored;
}

function withFileExtension(fileName: string, extension: string): string {
  return /\.[a-z][a-z0-9]{1,4}$/i.test(fileName) ? fileName : `${fileName || "image"}.${extension}`;
}

/** Drop a JPEG, PNG, GIF or WebP label that the bytes contradict; keep any other declared type. */
function correctUndetectedMimeType(declaredMimeType: string, bytes: Buffer): string {
  return /^image\/(jpeg|png|gif|webp)$/i.test(declaredMimeType)
    ? (detectHeifType(bytes) ?? "application/octet-stream")
    : declaredMimeType;
}

function isSupportedMatrixMediaType(msgtype: string): boolean {
  return msgtype === "m.image" || msgtype === "m.file" || msgtype === "m.video" || msgtype === "m.audio";
}

function normalizeMimeType(contentType: string | undefined): string {
  if (contentType === undefined || contentType.trim() === "") {
    return "application/octet-stream";
  }
  const mimeType = contentType.split(";", 1)[0]?.trim() || "application/octet-stream";
  return mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : mimeType;
}
