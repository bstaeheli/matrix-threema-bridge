import type {
  ManagementCommandEvent,
  ManagementCommandHandler,
  ManagementImageMessage,
  ManagementMessenger
} from "../management/ManagementCommandHandler.js";
import type { AppServiceTextMessageRouter, MatrixTextMessageEvent } from "./AppServiceTextMessageRouter.js";
import type {
  EnsureDirectRoomOptions,
  EnsureGroupRoomOptions,
  MatrixRoomService,
  SendMediaAsGhostOptions,
  SendTextAsGhostOptions,
  ThreemaIncomingTextEvent,
  ThreemaIncomingTextRouter
} from "./ThreemaIncomingTextRouter.js";

export interface MatrixAppServiceMessageEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  readonly type: string;
  readonly content: {
    readonly msgtype?: string;
    readonly body?: string;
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

export type MatrixAppServiceRuntimeResult =
  | {
      readonly kind: "ignored";
      readonly reason:
        | "unsupported-event"
        | "bridge-sender"
        | "ghost-sender"
        | "unauthorized-user"
        | "duplicate-event";
    }
  | { readonly kind: "management-command" }
  | { readonly kind: "matrix-to-threema" };

export interface MatrixAppServiceRuntimeOptions {
  readonly botUserId: string;
  readonly isAllowedUser?: (matrixUserId: string) => boolean | Promise<boolean>;
  readonly isGhostUser: (matrixUserId: string) => boolean;
  readonly managementCommands: ManagementCommandHandler;
  readonly outgoingText: AppServiceTextMessageRouter;
  readonly failureMessenger?: ManagementMessenger;
}

export class MatrixAppServiceRuntime {
  readonly #botUserId: string;
  readonly #isAllowedUser: (matrixUserId: string) => boolean | Promise<boolean>;
  readonly #isGhostUser: (matrixUserId: string) => boolean;
  readonly #managementCommands: ManagementCommandHandler;
  readonly #outgoingText: AppServiceTextMessageRouter;
  readonly #failureMessenger: ManagementMessenger | undefined;

  public constructor(options: MatrixAppServiceRuntimeOptions) {
    this.#botUserId = options.botUserId;
    this.#isAllowedUser = options.isAllowedUser ?? (() => true);
    this.#isGhostUser = options.isGhostUser;
    this.#managementCommands = options.managementCommands;
    this.#outgoingText = options.outgoingText;
    this.#failureMessenger = options.failureMessenger;
  }

  public async handleMatrixEvent(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    if (event.type !== "m.room.message") {
      return { kind: "ignored", reason: "unsupported-event" };
    }
    if (event.sender === this.#botUserId) {
      return { kind: "ignored", reason: "bridge-sender" };
    }
    if (this.#isGhostUser(event.sender)) {
      return { kind: "ignored", reason: "ghost-sender" };
    }
    if (!(await this.#isAllowedUser(event.sender))) {
      await this.#failureMessenger?.sendNotice(event.roomId, "You are not authorized to use this Threema bridge.");
      return { kind: "ignored", reason: "unauthorized-user" };
    }

    const body = event.content.body;
    if (typeof body !== "string") {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    if (this.#managementCommands.matches(body)) {
      try {
        await this.#managementCommands.handle({
          body,
          roomId: event.roomId,
          sender: event.sender
        });
      } catch (error) {
        await this.#failureMessenger?.sendNotice(
          event.roomId,
          `Threema command failed: ${errorMessage(error)}`
        ).catch(() => {});
      }
      return { kind: "management-command" };
    }

    const msgtype = event.content.msgtype;
    if (typeof msgtype !== "string") {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixEvent({
        eventId: event.eventId,
        roomId: event.roomId,
        sender: event.sender,
        content: {
          msgtype,
          body,
          url: event.content.url,
          filename: event.content.filename,
          info: event.content.info
        }
      });
    } catch (error) {
      await this.#failureMessenger?.sendNotice(event.roomId, `Threema delivery failed: ${errorMessage(error)}`);
      throw error;
    }
    if (routed.deduplicated === true) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    return { kind: "matrix-to-threema" };
  }
}

export interface MatrixAppServiceIntentProvider {
  getIntent(matrixUserId?: string): MatrixAppServiceIntent;
}

export interface MatrixAppServiceIntent {
  sendEvent(roomId: string, eventType: string, content: MatrixEventContent): Promise<{ readonly event_id: string }>;
  createRoom?(options: MatrixCreateRoomOptions): Promise<{ readonly room_id: string }>;
  uploadContent?(
    data: string | Buffer,
    options: MatrixUploadContentOptions
  ): Promise<{ readonly content_uri: string }>;
  setDisplayName?(displayName: string): Promise<void>;
  setRoomName?(roomId: string, name: string): Promise<void>;
}

export type MatrixEventContent = Readonly<Record<string, unknown>>;

export interface MatrixUploadContentOptions {
  readonly name: string;
  readonly type: string;
}

export interface MatrixCreateRoomOptions {
  readonly invite: readonly string[];
  readonly is_direct?: boolean;
  readonly preset: "trusted_private_chat";
  readonly name: string;
}

export class MatrixAppServiceMessenger implements ManagementMessenger {
  readonly #intents: MatrixAppServiceIntentProvider;
  readonly #botUserId: string;

  public constructor(options: { readonly intents: MatrixAppServiceIntentProvider; readonly botUserId: string }) {
    this.#intents = options.intents;
    this.#botUserId = options.botUserId;
  }

  public async sendNotice(roomId: string, body: string): Promise<void> {
    await this.#botIntent().sendEvent(roomId, "m.room.message", {
      msgtype: "m.notice",
      body
    });
  }

  public async sendImage(roomId: string, image: ManagementImageMessage): Promise<void> {
    const botIntent = this.#botIntent();
    if (botIntent.uploadContent === undefined) {
      throw new Error("Matrix AppService intent does not support media uploads");
    }
    const uploaded = await botIntent.uploadContent(image.data, {
      name: image.body,
      type: image.contentType
    });

    await botIntent.sendEvent(roomId, "m.room.message", {
      msgtype: "m.image",
      body: image.body,
      url: uploaded.content_uri,
      info: {
        mimetype: image.contentType,
        w: 512,
        h: 512
      },
      "org.matrix.msc1767.text": image.textFallback
    });
  }

  #botIntent(): MatrixAppServiceIntent {
    return this.#intents.getIntent(this.#botUserId);
  }
}

export class MatrixAppServiceRoomService implements MatrixRoomService {
  readonly #intents: MatrixAppServiceIntentProvider;
  readonly #botMatrixUserId: string;

  public constructor(options: { readonly intents: MatrixAppServiceIntentProvider; readonly botMatrixUserId: string }) {
    this.#intents = options.intents;
    this.#botMatrixUserId = options.botMatrixUserId;
  }

  public async ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string> {
    const ghostIntent = this.#intents.getIntent(options.ghostMatrixUserId);
    if (ghostIntent.createRoom === undefined) {
      throw new Error("Matrix AppService intent does not support room creation");
    }

    const room = await ghostIntent.createRoom({
      invite: [options.ownerMatrixUserId, this.#botMatrixUserId],
      is_direct: true,
      preset: "trusted_private_chat",
      name: options.suggestedName
    });
    return room.room_id;
  }

  public async ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string> {
    const ghostIntent = this.#intents.getIntent(options.ghostMatrixUserId);
    if (ghostIntent.createRoom === undefined) {
      throw new Error("Matrix AppService intent does not support room creation");
    }

    const room = await ghostIntent.createRoom({
      invite: [options.ownerMatrixUserId, this.#botMatrixUserId],
      preset: "trusted_private_chat",
      name: options.roomName
    });
    return room.room_id;
  }

  public async sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const sent = await this.#intents.getIntent(options.ghostMatrixUserId).sendEvent(options.roomId, "m.room.message", {
      msgtype: "m.text",
      body: options.text
    });
    return { matrixEventId: sent.event_id };
  }

  public async uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const { media, roomId, ghostMatrixUserId } = options;
    const intent = this.#intents.getIntent(ghostMatrixUserId);

    if (intent.uploadContent === undefined) {
      throw new Error("Matrix intent does not support uploadContent");
    }

    const uploaded = await intent.uploadContent(media.bytes, {
      name: media.fileName ?? `threema-media.${media.mimeType.split("/")[1] ?? "bin"}`,
      type: media.mimeType
    });

    const msgtype = mediaMsgtype(media.type, media.mimeType);

    // Matrix spec 1.10: if caption is present, body = caption and filename = actual file name.
    // Without filename, body acts as the filename. With filename, body is shown as caption.
    const body = media.caption ?? media.fileName ?? uploaded.content_uri;
    const content: Record<string, unknown> = {
      msgtype,
      body,
      url: uploaded.content_uri,
      info: { mimetype: media.mimeType, size: media.bytes.length }
    };
    if (media.caption !== undefined && media.fileName !== undefined) {
      content["filename"] = media.fileName;
    }

    const sent = await intent.sendEvent(roomId, "m.room.message", content);

    return { matrixEventId: sent.event_id };
  }

  public async ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void> {
    const intent = this.#intents.getIntent(ghostUserId);
    await intent.setDisplayName?.(displayName);
  }

  public async setRoomName(roomId: string, ghostMatrixUserId: string, name: string): Promise<void> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    await intent.setRoomName?.(roomId, name);
  }
}

function mediaMsgtype(type: string, mimeType?: string): string {
  // Threema Desktop v2 sends all media as type="file" with a proper MIME type.
  // Check mimeType first so photos/videos/audio show correctly in Matrix clients.
  if (mimeType?.startsWith("image/")) return "m.image";
  if (mimeType?.startsWith("video/")) return "m.video";
  if (mimeType?.startsWith("audio/")) return "m.audio";
  switch (type) {
    case "image": return "m.image";
    case "video": return "m.video";
    case "audio": return "m.audio";
    default:      return "m.file";
  }
}

export class MatrixBridgeApplication {
  readonly #runtime: MatrixAppServiceRuntime;
  readonly #incomingText: ThreemaIncomingTextRouter;

  public constructor(options: {
    readonly runtime: MatrixAppServiceRuntime;
    readonly incomingText: ThreemaIncomingTextRouter;
  }) {
    this.#runtime = options.runtime;
    this.#incomingText = options.incomingText;
  }

  public async handleMatrixEvent(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    return await this.#runtime.handleMatrixEvent(event);
  }

  public async handleIncomingThreemaText(event: ThreemaIncomingTextEvent): Promise<void> {
    await this.#incomingText.routeIncomingText(event);
  }
}

export function isBridgeGhostUser(homeserverDomain: string, matrixUserId: string): boolean {
  return matrixUserId.startsWith("@threema_") && matrixUserId.endsWith(`:${homeserverDomain}`);
}

export function toMatrixTextMessageEvent(event: MatrixAppServiceMessageEvent): MatrixTextMessageEvent | undefined {
  if (event.type !== "m.room.message" || typeof event.content.msgtype !== "string" || typeof event.content.body !== "string") {
    return undefined;
  }

  return {
    eventId: event.eventId,
    roomId: event.roomId,
    sender: event.sender,
    content: {
      msgtype: event.content.msgtype,
      body: event.content.body
    }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
