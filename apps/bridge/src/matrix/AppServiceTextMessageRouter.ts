import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import type { SentThreemaMessage, ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";

export interface MatrixTextMessageEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  readonly content: {
    readonly msgtype: string;
    readonly body: string;
  };
}

export interface ThreemaClientRegistry {
  getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient>;
}

export interface AppServiceTextMessageRouterOptions {
  readonly portals: PortalStore;
  readonly clients: ThreemaClientRegistry;
  readonly events: BridgeEventStore;
}

export interface RoutedMatrixTextMessage {
  readonly portal: Portal;
  readonly sentMessage: SentThreemaMessage;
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
    super(`Unsupported Matrix message type for Threema text MVP: ${msgtype}`);
    this.name = "UnsupportedMatrixMessageError";
  }
}

export class AppServiceTextMessageRouter {
  readonly #portals: PortalStore;
  readonly #clients: ThreemaClientRegistry;
  readonly #events: BridgeEventStore;

  public constructor(options: AppServiceTextMessageRouterOptions) {
    this.#portals = options.portals;
    this.#clients = options.clients;
    this.#events = options.events;
  }

  public async routeMatrixEvent(event: MatrixTextMessageEvent): Promise<RoutedMatrixTextMessage> {
    if (event.content.msgtype !== "m.text") {
      throw new UnsupportedMatrixMessageError(event.content.msgtype);
    }

    const portal = await this.#portals.getPortalByMatrixRoomId(event.roomId);
    if (portal === undefined) {
      throw new MatrixPortalNotFoundError(event.roomId);
    }

    if (event.sender !== portal.ownerMatrixUserId) {
      throw new MatrixEventOwnershipError(event.sender, portal.ownerMatrixUserId, event.roomId);
    }

    const client = await this.#clients.getClient(portal.ownerMatrixUserId, portal.loginId);
    const sentMessage = await client.sendTextMessage({
      conversationId: portal.threemaConversationId,
      text: event.content.body
    });

    await this.#events.recordEvent({
      ownerMatrixUserId: portal.ownerMatrixUserId,
      loginId: portal.loginId,
      direction: "matrix-to-threema",
      matrixEventId: event.eventId,
      threemaMessageId: sentMessage.threemaMessageId
    });

    return { portal, sentMessage };
  }
}
