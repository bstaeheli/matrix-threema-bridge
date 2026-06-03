import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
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
  };
}

export interface ThreemaClientRegistry {
  getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient>;
}

export interface AppServiceTextMessageRouterOptions {
  readonly portals: PortalStore;
  readonly clients: ThreemaClientRegistry;
  readonly events: BridgeEventStore;
  readonly downloadMatrixContent?: (mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>;
}

export interface RoutedMatrixTextMessage {
  readonly portal: Portal;
  /** Absent when the event was deduplicated (a prior delivery already claimed this eventId). */
  readonly sentMessage?: SentThreemaMessage;
  /** True when this event was a redelivery and was skipped without sending to Threema. */
  readonly deduplicated?: true;
}

export class MatrixPortalNotFoundError extends Error {
  public constructor(roomId: string) {
    super(`No Threema portal is mapped to Matrix room: ${roomId}`);
    this.name = "MatrixPortalNotFoundError";
  }
}

export class MatrixEventOwnershipError extends Error {
  public constructor(sender: string, ownerMatrixUserId: string, roomId: string) {
    super(
      `Matrix event from ${sender} in ${roomId} does not belong to owning Matrix user ${ownerMatrixUserId}`
    );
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
  readonly #downloadMatrixContent: ((mxcUrl: string) => Promise<{ readonly data: Buffer; readonly contentType: string }>) | undefined;

  public constructor(options: AppServiceTextMessageRouterOptions) {
    this.#portals = options.portals;
    this.#clients = options.clients;
    this.#events = options.events;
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

  async #routeMessage(
    client: ThreemaBridgeClient,
    portal: Portal,
    event: MatrixTextMessageEvent
  ): Promise<SentThreemaMessage> {
    if (event.content.msgtype === "m.text") {
      return await client.sendTextMessage({
        conversationId: portal.threemaConversationId,
        text: event.content.body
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
