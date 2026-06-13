import type {
  ManagementCommandHandler,
  ManagementImageMessage,
  ManagementMessenger
} from "../management/ManagementCommandHandler.js";
import type { AppServiceTextMessageRouter } from "./AppServiceTextMessageRouter.js";
import type {
  EnsureDirectRoomOptions,
  EnsureGroupRoomOptions,
  MatrixRoomService,
  RedactEventAsGhostOptions,
  SendMediaAsGhostOptions,
  SendReactionAsGhostOptions,
  SendReadReceiptAsGhostOptions,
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
    readonly relatesTo?: {
      readonly rel_type?: string;
      readonly event_id?: string;
      readonly key?: string;
    };
  };
  /** Present on `m.room.redaction` events: the event id being redacted. */
  readonly redacts?: string;
}

/** A Matrix read receipt (m.read) extracted from an ephemeral `m.receipt` event. */
export interface MatrixAppServiceReadReceipt {
  readonly roomId: string;
  readonly sender: string;
}

export type MatrixAppServiceRuntimeResult =
  | {
      readonly kind: "ignored";
      readonly reason: "unsupported-event" | "bridge-sender" | "ghost-sender" | "unauthorized-user" | "duplicate-event";
    }
  | { readonly kind: "management-command" }
  | { readonly kind: "matrix-to-threema" };

export interface MatrixAppServiceFeatureFlags {
  /** Bridge Matrix reactions/redactions to Threema (default on). */
  readonly reactions: boolean;
  /** Bridge Matrix read receipts to Threema (default on; opt-out). */
  readonly readReceipts: boolean;
}

export interface MatrixAppServiceRuntimeOptions {
  readonly botUserId: string;
  readonly isAllowedUser?: (matrixUserId: string) => boolean | Promise<boolean>;
  readonly isGhostUser: (matrixUserId: string) => boolean;
  readonly managementCommands: ManagementCommandHandler;
  readonly outgoingText: AppServiceTextMessageRouter;
  readonly failureMessenger?: ManagementMessenger;
  /** Feature toggles. Both default to enabled when omitted. */
  readonly features?: MatrixAppServiceFeatureFlags;
}

export class MatrixAppServiceRuntime {
  readonly #botUserId: string;
  readonly #isAllowedUser: (matrixUserId: string) => boolean | Promise<boolean>;
  readonly #isGhostUser: (matrixUserId: string) => boolean;
  readonly #managementCommands: ManagementCommandHandler;
  readonly #outgoingText: AppServiceTextMessageRouter;
  readonly #failureMessenger: ManagementMessenger | undefined;
  readonly #features: MatrixAppServiceFeatureFlags;
  /** Per-room debounce of outgoing read receipts (m.receipt fires frequently). */
  readonly #lastReadReceiptAt = new Map<string, number>();

  public constructor(options: MatrixAppServiceRuntimeOptions) {
    this.#botUserId = options.botUserId;
    this.#isAllowedUser = options.isAllowedUser ?? (() => true);
    this.#isGhostUser = options.isGhostUser;
    this.#managementCommands = options.managementCommands;
    this.#outgoingText = options.outgoingText;
    this.#failureMessenger = options.failureMessenger;
    this.#features = options.features ?? { reactions: true, readReceipts: true };
  }

  public async handleMatrixEvent(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    if (event.type !== "m.room.message" && event.type !== "m.reaction" && event.type !== "m.room.redaction") {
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

    if (event.type === "m.reaction") {
      return await this.#handleReaction(event);
    }
    if (event.type === "m.room.redaction") {
      return await this.#handleRedaction(event);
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
        await this.#failureMessenger
          ?.sendNotice(event.roomId, `Threema command failed: ${errorMessage(error)}`)
          .catch(() => {});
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

  async #handleReaction(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    if (!this.#features.reactions) {
      return { kind: "ignored", reason: "unsupported-event" };
    }
    const relatesTo = event.content.relatesTo;
    if (
      relatesTo?.rel_type !== "m.annotation" ||
      typeof relatesTo.event_id !== "string" ||
      typeof relatesTo.key !== "string"
    ) {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixReaction({
        eventId: event.eventId,
        roomId: event.roomId,
        sender: event.sender,
        targetEventId: relatesTo.event_id,
        emoji: relatesTo.key
      });
    } catch (error) {
      await this.#failureMessenger?.sendNotice(event.roomId, `Threema reaction failed: ${errorMessage(error)}`);
      throw error;
    }
    if (routed.deduplicated === true) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    return { kind: "matrix-to-threema" };
  }

  async #handleRedaction(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    if (!this.#features.reactions || typeof event.redacts !== "string") {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixRedaction({
        eventId: event.eventId,
        roomId: event.roomId,
        sender: event.sender,
        redactsEventId: event.redacts
      });
    } catch (error) {
      await this.#failureMessenger?.sendNotice(event.roomId, `Threema redaction failed: ${errorMessage(error)}`);
      throw error;
    }
    return routed.handled ? { kind: "matrix-to-threema" } : { kind: "ignored", reason: "unsupported-event" };
  }

  /**
   * Handle a Matrix read receipt (from an ephemeral `m.receipt`). Marks the Threema conversation read
   * when read receipts are enabled. Debounced per room since m.receipt fires often.
   */
  public async handleReadReceipt(event: MatrixAppServiceReadReceipt): Promise<MatrixAppServiceRuntimeResult> {
    if (!this.#features.readReceipts) {
      return { kind: "ignored", reason: "unsupported-event" };
    }
    if (event.sender === this.#botUserId || this.#isGhostUser(event.sender)) {
      // Our own ghosts/bot emit read receipts too — never bounce those back to Threema.
      return { kind: "ignored", reason: this.#isGhostUser(event.sender) ? "ghost-sender" : "bridge-sender" };
    }
    if (!(await this.#isAllowedUser(event.sender))) {
      return { kind: "ignored", reason: "unauthorized-user" };
    }

    const now = Date.now();
    const debounceKey = `${event.roomId}|${event.sender}`;
    const last = this.#lastReadReceiptAt.get(debounceKey);
    if (last !== undefined && now - last < READ_RECEIPT_DEBOUNCE_MS) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    this.#lastReadReceiptAt.set(debounceKey, now);

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixReadReceipt({ roomId: event.roomId, sender: event.sender });
    } catch {
      // Read receipts are best-effort; do not surface a notice or rethrow.
      return { kind: "ignored", reason: "unsupported-event" };
    }
    return routed.handled ? { kind: "matrix-to-threema" } : { kind: "ignored", reason: "unsupported-event" };
  }
}

const READ_RECEIPT_DEBOUNCE_MS = 1500;

/**
 * Custom field in m.room.avatar content carrying the SHA-256 of the source Threema avatar bytes.
 * Lets the bridge skip re-uploading an unchanged group avatar after a restart (the in-memory
 * hash cache is empty then; without this, every restart would mint a new MXC URI and emit a
 * spurious "room avatar changed" state event).
 */
export const ROOM_AVATAR_SHA256_CONTENT_KEY = "li.bstaehe.threema.avatar_sha256";

export interface MatrixAppServiceIntentProvider {
  getIntent(matrixUserId?: string): MatrixAppServiceIntent;
}

export interface MatrixAppServiceIntent {
  sendEvent(roomId: string, eventType: string, content: MatrixEventContent): Promise<{ readonly event_id: string }>;
  createRoom?(options: MatrixCreateRoomOptions): Promise<{ readonly room_id: string }>;
  uploadContent?(data: string | Buffer, options: MatrixUploadContentOptions): Promise<{ readonly content_uri: string }>;
  register?(): Promise<void>;
  setDisplayName?(displayName: string): Promise<void>;
  setAvatarUrl?(url: string): Promise<void>;
  getProfileInfo?(): Promise<{ readonly displayname?: string; readonly avatar_url?: string }>;
  setRoomName?(roomId: string, name: string): Promise<void>;
  /** Set a room's avatar via m.room.avatar state event; extraContent is merged into the event content. */
  setRoomAvatar?(roomId: string, avatarUrl: string, extraContent?: MatrixEventContent): Promise<void>;
  /** Current m.room.avatar state event content, or undefined when unset/unreadable. */
  getRoomAvatarContent?(roomId: string): Promise<MatrixEventContent | undefined>;
  /** Invite a user to a room. */
  invite?(roomId: string, target: string): Promise<void>;
  /** Kick a user from a room. */
  kick?(roomId: string, target: string): Promise<void>;
  /** Join a room (AppService direct join, no invite required). */
  join?(roomIdOrAlias: string): Promise<void>;
  /** Leave a room. */
  leave?(roomId: string): Promise<void>;
  /** Current room membership of a user ("join", "leave", …) or undefined when unknown. */
  getRoomMembership?(roomId: string, userId: string): Promise<string | undefined>;
  redactEvent?(roomId: string, eventId: string): Promise<void>;
  sendReadReceipt?(roomId: string, eventId: string): Promise<void>;
  /** Send a state event with an arbitrary state key (e.g. for m.space.child / m.space.parent). */
  sendRoomState?(roomId: string, eventType: string, stateKey: string, content: MatrixEventContent): Promise<void>;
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
  readonly creation_content?: Readonly<Record<string, unknown>>;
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
  /** Last display name written per ghost — avoids redundant profile PUTs on every message. */
  readonly #knownGhostDisplayNames = new Map<string, string>();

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

    const additionalMembers = options.initialMemberGhostUserIds ?? [];
    const room = await ghostIntent.createRoom({
      invite: [options.ownerMatrixUserId, this.#botMatrixUserId, ...additionalMembers],
      preset: "trusted_private_chat",
      name: options.roomName
    });
    return room.room_id;
  }

  public async setRoomAvatar(
    roomId: string,
    ghostMatrixUserId: string,
    avatarBytes: Uint8Array,
    contentSha256?: string
  ): Promise<void> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    if (intent.uploadContent === undefined || intent.setRoomAvatar === undefined) return;
    const mimeType = detectImageMimeType(avatarBytes);
    const ext = mimeType === "image/png" ? "png" : "jpg";
    const uploaded = await intent.uploadContent(Buffer.from(avatarBytes), {
      name: `group-avatar.${ext}`,
      type: mimeType
    });
    await intent.setRoomAvatar(
      roomId,
      uploaded.content_uri,
      contentSha256 !== undefined ? { [ROOM_AVATAR_SHA256_CONTENT_KEY]: contentSha256 } : undefined
    );
  }

  public async clearRoomAvatar(roomId: string, ghostMatrixUserId: string): Promise<void> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    if (intent.setRoomAvatar === undefined) return;
    // Empty url removes the avatar; the empty hash marks "no avatar" so a restart does not
    // mistake the cleared state for a never-synced room.
    await intent.setRoomAvatar(roomId, "", { [ROOM_AVATAR_SHA256_CONTENT_KEY]: "" });
  }

  public async getRoomAvatarHash(roomId: string, ghostMatrixUserId: string): Promise<string | undefined> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    const content = await intent.getRoomAvatarContent?.(roomId).catch(() => undefined);
    const hash = content?.[ROOM_AVATAR_SHA256_CONTENT_KEY];
    return typeof hash === "string" ? hash : undefined;
  }

  public async inviteGhostToRoom(roomId: string, ghostMatrixUserId: string): Promise<void> {
    // AppService users can join rooms directly — no invite-accept dance needed.
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    // Skip when already joined: a redundant AS join writes a fresh m.room.member event without
    // a displayname, which surfaces as "changed their display name" noise in clients (the
    // in-memory member cache is empty after a bridge restart, so the first group message
    // re-syncs every member).
    const membership = await intent.getRoomMembership?.(roomId, ghostMatrixUserId).catch(() => undefined);
    if (membership === "join") {
      return;
    }
    await intent.join?.(roomId);
  }

  public async kickGhostFromRoom(roomId: string, ghostMatrixUserId: string): Promise<void> {
    // Ghost leaves on its own behalf — no admin rights required.
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    await intent.leave?.(roomId);
  }

  public async sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const sent = await this.#intents.getIntent(options.ghostMatrixUserId).sendEvent(options.roomId, "m.room.message", {
      msgtype: "m.text",
      body: options.text
    });
    return { matrixEventId: sent.event_id };
  }

  public async uploadAndSendMediaAsGhost(
    options: SendMediaAsGhostOptions
  ): Promise<{ readonly matrixEventId: string }> {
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

  public async sendReactionAsGhost(options: SendReactionAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const sent = await this.#intents.getIntent(options.ghostMatrixUserId).sendEvent(options.roomId, "m.reaction", {
      "m.relates_to": {
        rel_type: "m.annotation",
        event_id: options.targetEventId,
        key: options.emoji
      }
    });
    return { matrixEventId: sent.event_id };
  }

  public async redactEventAsGhost(options: RedactEventAsGhostOptions): Promise<void> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    if (intent.redactEvent === undefined) {
      throw new Error("Matrix AppService intent does not support event redaction");
    }
    await intent.redactEvent(options.roomId, options.eventId);
  }

  public async sendReadReceiptAsGhost(options: SendReadReceiptAsGhostOptions): Promise<void> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    await intent.sendReadReceipt?.(options.roomId, options.eventId);
  }

  public async ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void> {
    // Multiple callers run per incoming message (sender path + member sync, per login) — only
    // write the global profile when the name actually changes. On a cold cache compare against
    // the server-side profile first so restarts do not re-PUT an unchanged name.
    if (this.#knownGhostDisplayNames.get(ghostUserId) === displayName) {
      return;
    }
    const intent = this.#intents.getIntent(ghostUserId);
    const current = await intent.getProfileInfo?.().catch(() => undefined);
    if (current?.displayname !== displayName) {
      await intent.setDisplayName?.(displayName);
    }
    this.#knownGhostDisplayNames.set(ghostUserId, displayName);
  }

  public async ensureGhostAvatar(ghostUserId: string, avatarBytes: Uint8Array): Promise<void> {
    const intent = this.#intents.getIntent(ghostUserId);
    if (!intent.uploadContent || !intent.setAvatarUrl) return;
    const mimeType = detectImageMimeType(avatarBytes);
    const ext = mimeType === "image/png" ? "png" : "jpg";
    const uploaded = await intent.uploadContent(Buffer.from(avatarBytes), { name: `avatar.${ext}`, type: mimeType });
    await intent.setAvatarUrl(uploaded.content_uri);
  }

  public async setRoomName(roomId: string, ghostMatrixUserId: string, name: string): Promise<void> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    await intent.setRoomName?.(roomId, name);
  }

  public async ensureSpaceRoom(options: {
    readonly name: string;
    readonly ownerMatrixUserId: string;
  }): Promise<string> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.createRoom === undefined) {
      throw new Error("Matrix AppService intent does not support room creation");
    }
    const room = await intent.createRoom({
      invite: [options.ownerMatrixUserId],
      preset: "trusted_private_chat",
      name: options.name,
      creation_content: { type: "m.space" }
    });
    return room.room_id;
  }

  public async addRoomToSpace(options: {
    readonly spaceRoomId: string;
    readonly childRoomId: string;
    readonly via: readonly string[];
  }): Promise<void> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.sendRoomState === undefined) return;
    // Only the m.space.child event (in the space room, where the bot is the creator → PL100) is
    // needed for clients to nest the portal under the space. The reverse m.space.parent back-link
    // would have to be written *inside the portal room*, where the bot is typically PL0 / not a
    // member, so it is intentionally omitted (it is optional per the Matrix spec).
    await intent.sendRoomState(options.spaceRoomId, "m.space.child", options.childRoomId, {
      via: [...options.via]
    });
  }

  public async setSpaceAvatar(spaceRoomId: string, avatarBytes: Uint8Array, contentSha256?: string): Promise<void> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.uploadContent === undefined || intent.setRoomAvatar === undefined) return;
    const mimeType = detectImageMimeType(avatarBytes);
    const ext = mimeType === "image/png" ? "png" : "jpg";
    const uploaded = await intent.uploadContent(Buffer.from(avatarBytes), {
      name: `space-avatar.${ext}`,
      type: mimeType
    });
    await intent.setRoomAvatar(
      spaceRoomId,
      uploaded.content_uri,
      contentSha256 !== undefined ? { [ROOM_AVATAR_SHA256_CONTENT_KEY]: contentSha256 } : undefined
    );
  }
}

function detectImageMimeType(bytes: Uint8Array): "image/jpeg" | "image/png" {
  return bytes[0] === 0x89 && bytes[1] === 0x50 ? "image/png" : "image/jpeg";
}

function mediaMsgtype(type: string, mimeType?: string): string {
  // Threema Desktop v2 sends all media as type="file" with a proper MIME type.
  // Check mimeType first so photos/videos/audio show correctly in Matrix clients.
  if (mimeType?.startsWith("image/")) return "m.image";
  if (mimeType?.startsWith("video/")) return "m.video";
  if (mimeType?.startsWith("audio/")) return "m.audio";
  switch (type) {
    case "image":
      return "m.image";
    case "video":
      return "m.video";
    case "audio":
      return "m.audio";
    default:
      return "m.file";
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
