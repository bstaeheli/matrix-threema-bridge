import type { IncomingThreemaMediaContent } from "../threema/HeadlessThreemaBackendHost.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import type { RemoteUser, RemoteUserStore } from "../storage/remote-users.js";

export interface ThreemaIncomingTextEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  /** Human-readable display name for the sender, if available from Threema. */
  readonly senderName?: string;
  readonly text: string;
}

export interface ThreemaIncomingMediaEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly media: IncomingThreemaMediaContent;
}

export interface MatrixRoomService {
  ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string>;
  sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void>;
}

export interface EnsureDirectRoomOptions {
  readonly ownerMatrixUserId: string;
  readonly ghostMatrixUserId: string;
  readonly suggestedName: string;
}

export interface SendTextAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly text: string;
}

export interface SendMediaAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly media: IncomingThreemaMediaContent;
}

export interface ThreemaIncomingTextRouterOptions {
  readonly portals: PortalStore;
  readonly remoteUsers: RemoteUserStore;
  readonly matrixRooms: MatrixRoomService;
  readonly events: BridgeEventStore;
}

export interface RoutedThreemaTextMessage {
  readonly portal: Portal;
  readonly remoteUser: RemoteUser;
  readonly matrixEventId: string;
}

/** Shared base for both text and media incoming events. */
interface ThreemaIncomingBaseEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
}

export class ThreemaIncomingTextRouter {
  readonly #portals: PortalStore;
  readonly #remoteUsers: RemoteUserStore;
  readonly #matrixRooms: MatrixRoomService;
  readonly #events: BridgeEventStore;

  public constructor(options: ThreemaIncomingTextRouterOptions) {
    this.#portals = options.portals;
    this.#remoteUsers = options.remoteUsers;
    this.#matrixRooms = options.matrixRooms;
    this.#events = options.events;
  }

  public async routeIncomingText(event: ThreemaIncomingTextEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal } = await this.#ensureGhostAndPortal(event);

    const sent = await this.#matrixRooms.sendTextAsGhost({
      roomId: portal.matrixRoomId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      text: event.text
    });

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  public async routeIncomingMedia(event: ThreemaIncomingMediaEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal } = await this.#ensureGhostAndPortal(event);

    const sent = await this.#matrixRooms.uploadAndSendMediaAsGhost({
      roomId: portal.matrixRoomId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      media: event.media
    });

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  async #ensureGhostAndPortal(
    event: ThreemaIncomingBaseEvent
  ): Promise<{ remoteUser: RemoteUser; portal: Portal }> {
    const remoteUser = await this.#remoteUsers.upsertRemoteUser({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaIdentity: event.senderThreemaIdentity,
      displayName: event.senderName
    });

    if (remoteUser.displayName !== undefined) {
      await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, remoteUser.displayName);
    }

    const existingPortal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    const portal =
      existingPortal ??
      (await this.#createDirectPortal(event, remoteUser));

    return { remoteUser, portal };
  }

  async #createDirectPortal(event: ThreemaIncomingBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    const roomId = await this.#matrixRooms.ensureDirectRoom({
      ownerMatrixUserId: event.ownerMatrixUserId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      suggestedName: remoteUser.displayName ?? event.senderThreemaIdentity
    });

    return await this.#portals.createPortal({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaConversationId: event.threemaConversationId,
      matrixRoomId: roomId,
      conversationType: "direct"
    });
  }
}
