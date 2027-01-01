import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { IncomingThreemaMediaContent } from "../threema/HeadlessThreemaBackendHost.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import { DuplicatePortalError } from "../storage/portals.js";
import type { ReactionAction } from "../threema/ThreemaBridgeClient.js";
import { InMemoryReactionStore, type ReactionStore } from "../storage/reactions.js";
import type { RemoteUser, RemoteUserStore } from "../storage/remote-users.js";
import { describeError, wasRefused } from "./homeserverErrors.js";
import { stripReplyFallback } from "./MatrixAppServiceRuntime.js";
import type { SpaceManager } from "./SpaceManager.js";

export interface ThreemaIncomingTextEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  /** Human-readable display name for the sender, if available from Threema. */
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly text: string;
  /** Decimal Threema message id this message quotes (reply), if any. */
  readonly quotedThreemaMessageId?: string;
}

export interface ThreemaIncomingMediaEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly media: IncomingThreemaMediaContent;
}

export interface ThreemaGroupMember {
  readonly identity: string;
  readonly name?: string;
}

export interface ThreemaIncomingGroupTextEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly groupName: string;
  /** All current group members (excluding own identity). Used for membership sync. */
  readonly groupMembers?: readonly ThreemaGroupMember[];
  /** Raw bytes of the group's admin-defined avatar. */
  readonly groupAvatarBytes?: Uint8Array;
  readonly text: string;
  /** Decimal Threema message id this message quotes (reply), if any. */
  readonly quotedThreemaMessageId?: string;
}

export interface ThreemaIncomingGroupMediaEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly groupName: string;
  /** All current group members (excluding own identity). Used for membership sync. */
  readonly groupMembers?: readonly ThreemaGroupMember[];
  /** Raw bytes of the group's admin-defined avatar. */
  readonly groupAvatarBytes?: Uint8Array;
  readonly media: IncomingThreemaMediaContent;
}

export interface MatrixRoomService {
  ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string>;
  ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string>;
  sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  ensureGhostProfile(ghostUserId: string, displayName: string, roomId?: string): Promise<void>;
  /** Upload avatarBytes to the homeserver and set it as the ghost's Matrix avatar. */
  ensureGhostAvatar(ghostUserId: string, avatarBytes: Uint8Array): Promise<void>;
  /** Update a room's name. Called by the ghost user (room creator/admin). Non-fatal if it fails. */
  setRoomName(roomId: string, ghostMatrixUserId: string, name: string): Promise<void>;
  /** Upload avatarBytes to MXC and set it as the room's m.room.avatar. Non-fatal if unsupported. */
  setRoomAvatar(
    roomId: string,
    ghostMatrixUserId: string,
    avatarBytes: Uint8Array,
    contentSha256?: string
  ): Promise<void>;
  /** SHA-256 stored in the room's m.room.avatar content by a previous setRoomAvatar, if any. */
  getRoomAvatarHash(roomId: string, ghostMatrixUserId: string): Promise<string | undefined>;
  /** Remove the room's avatar (the Threema group avatar was deleted). Non-fatal if it fails. */
  clearRoomAvatar(roomId: string, ghostMatrixUserId: string): Promise<void>;
  /** Invite a ghost to an existing room (idempotent — no-op if already joined). */
  inviteGhostToRoom(roomId: string, ghostMatrixUserId: string): Promise<void>;
  /**
   * Re-invite the portal owner if they have left the room (#51). Best-effort, throttled per room.
   * The inviterGhost (room creator) issues the invite. No-op when the owner is already joined/invited.
   */
  ensureOwnerInvited(roomId: string, inviterGhostMatrixUserId: string, ownerMatrixUserId: string): Promise<void>;
  /** Remove a ghost from a room (they have left the Threema group). Non-fatal if it fails. */
  kickGhostFromRoom(roomId: string, ghostMatrixUserId: string): Promise<void>;
  /** Send an `m.reaction` (annotation) from a ghost, relating to an existing event. */
  sendReactionAsGhost(options: SendReactionAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  /** Send an `m.replace` edit from a ghost, replacing a previously sent event's text. */
  editTextAsGhost(options: EditTextAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  /** Redact an event previously sent by a ghost (used to withdraw a reaction or delete a message). */
  redactEventAsGhost(options: RedactEventAsGhostOptions): Promise<void>;
  /** Event IDs of the edits that this ghost made of its event. */
  getEditsAsGhost(options: RedactEventAsGhostOptions): Promise<readonly string[]>;
  /** Advance a ghost's read receipt to an event (Threema read → Matrix read marker). */
  sendReadReceiptAsGhost(options: SendReadReceiptAsGhostOptions): Promise<void>;
}

export interface SendReactionAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly targetEventId: string;
  readonly emoji: string;
  /** See {@link SendTextAsGhostOptions.transactionId}. */
  readonly transactionId?: string;
}

export interface EditTextAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  /** The original event id being replaced. */
  readonly targetEventId: string;
  readonly newText: string;
  /** Set for a media message: `newText` is its caption, empty if removed. */
  readonly media?: { readonly fileName?: string };
}

export interface RedactEventAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly eventId: string;
}

export interface SendReadReceiptAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly eventId: string;
}

export interface EnsureDirectRoomOptions {
  /** Identifies the portal, so that repeating a creation that got no answer finds the first room. */
  readonly portalKey: string;
  readonly ownerMatrixUserId: string;
  readonly ghostMatrixUserId: string;
  readonly suggestedName: string;
}

export interface EnsureGroupRoomOptions {
  /** See {@link EnsureDirectRoomOptions.portalKey}. */
  readonly portalKey: string;
  readonly ownerMatrixUserId: string;
  readonly ghostMatrixUserId: string;
  readonly roomName: string;
  /** Ghost user IDs of all current group members (excluding the sender). Invited at room creation. */
  readonly initialMemberGhostUserIds?: readonly string[];
}

export interface SendTextAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly text: string;
  /** When set, send as a Matrix rich reply (`m.in_reply_to`) to this event. */
  readonly inReplyToEventId?: string;
  /** The homeserver ignores a repeated send with the same ID and returns the first event. */
  readonly transactionId?: string;
}

export interface SendMediaAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  /** See {@link SendTextAsGhostOptions.transactionId}. */
  readonly transactionId?: string;
  readonly media: IncomingThreemaMediaContent;
}

/** Incoming Threema reaction targeting a previously bridged message (Threema → Matrix). */
export interface ThreemaIncomingReactionEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** Threema identity of the reactor (their ghost mirrors the reaction). */
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  /** The Threema message id the reaction targets. */
  readonly targetThreemaMessageId: string;
  readonly emoji: string;
  readonly action: ReactionAction;
  /** The same for each attempt, so that a reaction whose answer was lost is not refused as a duplicate. */
  readonly transactionId?: string;
}

/** Incoming Threema edit targeting a previously bridged message (Threema → Matrix). */
export interface ThreemaIncomingEditEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** Threema identity of the original message's sender (their ghost applies the edit). */
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  /** The Threema message id being edited. */
  readonly targetThreemaMessageId: string;
  readonly newText: string;
  /** Set for a media message: `newText` is its caption, empty if removed. */
  readonly media?: { readonly fileName?: string };
}

/** Incoming Threema delete (delete-for-everyone) targeting a previously bridged message. */
export interface ThreemaIncomingDeleteEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** Threema identity of the original message's sender (their ghost redacts the event). */
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  /** The Threema message id being deleted. */
  readonly targetThreemaMessageId: string;
  /** Delete the message even if it fails to find or delete its edits. They then stay readable. */
  readonly mayLeaveEdits?: boolean;
}

/** Incoming Threema read receipt: the remote party read a message the bridge sent (1:1 only). */
export interface ThreemaIncomingReadReceiptEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** The Threema message id that was read. */
  readonly threemaMessageId: string;
}

/** The owner's own Threema reaction (made on the phone) to mirror into Matrix as the owner (#23). */
export interface ThreemaOwnReactionEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** The owner's own Threema identity — the dedup key in the reactions store. */
  readonly senderThreemaIdentity: string;
  readonly targetThreemaMessageId: string;
  readonly emoji: string;
  readonly action: ReactionAction;
}

/** The owner read an inbound Threema message (e.g. on the phone); mirror as an owner receipt (#22). */
export interface ThreemaOwnReadReceiptEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** The Threema message id the owner read. */
  readonly threemaMessageId: string;
}

/**
 * The owner's own Threema message (typed/sent on the phone) to mirror into Matrix as the owner via
 * double puppeting (WP8/#60). Own message CREATE only (text + media) — edits/deletes are WP8b.
 */
export interface ThreemaOwnMessageEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly threemaMessageId: string;
  readonly body?: string;
  readonly media?: IncomingThreemaMediaContent;
  /** Decimal Threema message id this message quotes (reply), if any. */
  readonly quotedThreemaMessageId?: string;
  /** When it was written. */
  readonly createdAt: Date;
}

/** For how long a message from Matrix can be on its way to Threema: a large file is loaded from Matrix first. */
const UNFINISHED_SEND_MS = 10 * 60_000;
const DEFAULT_AVATAR_WAIT_MS = 5_000;

/**
 * Narrow owner-attribution surface of the DoublePuppetService (#26) — kept local so the router
 * depends only on what it calls (pattern: SpaceManager's SpaceRoomService). Sending returns undefined if the
 * homeserver refused it, and throws if it is worth another try.
 */
export interface OwnerPuppetService {
  isEnabled(): boolean;
  sendReadReceiptAsOwner(ownerMatrixUserId: string, roomId: string, eventId: string): Promise<void>;
  sendReactionAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    targetEventId: string,
    emoji: string
  ): Promise<{ readonly matrixEventId?: string } | undefined>;
  redactAsOwner(ownerMatrixUserId: string, roomId: string, eventId: string): Promise<void>;
  /** Send a text message as the owner (double puppeting, WP8/#60). */
  sendMessageAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    options: { readonly threemaMessageId: string; readonly text: string; readonly inReplyToEventId?: string }
  ): Promise<{ readonly matrixEventId: string } | undefined>;
  /** Upload and send a media message as the owner (double puppeting, WP8/#60). */
  sendMediaAsOwner(
    ownerMatrixUserId: string,
    roomId: string,
    media: IncomingThreemaMediaContent,
    threemaMessageId: string
  ): Promise<{ readonly matrixEventId: string } | undefined>;
  /** The content of a message in this room that the owner can read. */
  getMessageContent(
    ownerMatrixUserId: string,
    roomId: string,
    eventId: string
  ): Promise<Readonly<Record<string, unknown>> | undefined>;
}

export interface ThreemaIncomingTextRouterOptions {
  readonly portals: PortalStore;
  readonly remoteUsers: RemoteUserStore;
  readonly matrixRooms: MatrixRoomService;
  readonly events: BridgeEventStore;
  /** Reaction mapping/dedup store. Defaults to an in-memory store (suitable for tests). */
  readonly reactions?: ReactionStore;
  /** Go-style template string, e.g. "{{.Name}} (Threema)". Defaults to "{{.Name}}". */
  readonly displaynameTemplate?: string;
  /** Space manager for filing portal rooms under the login's personal space. */
  readonly spaces?: SpaceManager;
  /** Double-puppet owner attribution (#26). Omit/disabled → own-event routes are no-ops. */
  readonly doublePuppet?: OwnerPuppetService;
  readonly logger?: Pick<Logger, "info" | "warn">;
  readonly redactionRetryDelayMs?: number;
  /** How long a message waits for the changed picture of its sender. Default 5000ms. */
  readonly avatarWaitMs?: number;
}

/**
 * Format a ghost display name using the configured template.
 * Supports {{.Name}} and {{.Identity}} placeholders.
 * Falls back to identity when name is not available.
 */
export function formatGhostDisplayName(template: string, name: string | undefined, identity: string): string {
  return template.replaceAll("{{.Name}}", name ?? identity).replaceAll("{{.Identity}}", identity);
}

export interface RoutedThreemaTextMessage {
  readonly portal: Portal;
  readonly remoteUser: RemoteUser;
  readonly matrixEventId: string;
}

/** Shared base for both text and media incoming events (1:1). */
interface ThreemaIncomingBaseEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
}

/** Shared base for group message events. */
interface ThreemaIncomingGroupBaseEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly groupName: string;
  readonly groupMembers?: readonly ThreemaGroupMember[];
  readonly groupAvatarBytes?: Uint8Array;
}

export class ThreemaIncomingTextRouter {
  readonly #portals: PortalStore;
  readonly #remoteUsers: RemoteUserStore;
  readonly #matrixRooms: MatrixRoomService;
  readonly #events: BridgeEventStore;
  readonly #reactions: ReactionStore;
  readonly #displaynameTemplate: string;
  readonly #spaces: SpaceManager | undefined;
  readonly #doublePuppet: OwnerPuppetService | undefined;
  readonly #logger: Pick<Logger, "info" | "warn"> | undefined;
  /**
   * Cache of the last DM room name written per portal room, to avoid redundant setRoomName calls.
   * Keyed by room, not by ghost: a ghost is shared between owners while each portal belongs to one
   * owner, so a ghost-keyed cache made every owner alternation re-set the other owner's room to the
   * name it already had.
   */
  readonly #knownDisplayNames = new Map<string, string>();
  /** Cache of last-known avatar hash per ghost user, to avoid redundant uploads within a session. */
  readonly #knownAvatarHashes = new Map<string, string>();
  /** Per-conversation known group name (to detect changes and call setRoomName). */
  readonly #knownGroupNames = new Map<string, string>();
  /** Per-conversation known group avatar hash (to avoid redundant room-avatar uploads). */
  readonly #knownGroupAvatarHashes = new Map<string, string>();
  /** Per-conversation set of ghost user IDs that are currently members (for join/leave delta). */
  readonly #knownGroupMembers = new Map<string, Set<string>>();
  /**
   * In-memory mutexes (tail-promise chaining) by key. Per conversation: serializes the ghost+portal
   * provisioning, preventing a first-contact race where two concurrent messages each try to create
   * the same portal/room (COR-04). Per message: see {@link #routeOnce}.
   */
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #redactionRetryDelayMs: number;
  readonly #avatarWaitMs: number;
  /** Rooms created by this process that have not accepted a message yet: a 403 does not mean they are stale. */
  readonly #unusedRooms = new Set<string>();
  /** Messages that had a room replaced. If they are still refused, it is not because of the room. */
  readonly #replacedRoomFor = new Set<string>();

  public constructor(options: ThreemaIncomingTextRouterOptions) {
    this.#portals = options.portals;
    this.#redactionRetryDelayMs = options.redactionRetryDelayMs ?? 2_000;
    this.#avatarWaitMs = options.avatarWaitMs ?? DEFAULT_AVATAR_WAIT_MS;
    this.#remoteUsers = options.remoteUsers;
    this.#matrixRooms = options.matrixRooms;
    this.#events = options.events;
    this.#reactions = options.reactions ?? new InMemoryReactionStore();
    this.#displaynameTemplate = options.displaynameTemplate ?? "{{.Name}}";
    this.#spaces = options.spaces;
    this.#doublePuppet = options.doublePuppet;
    this.#logger = options.logger;
  }

  public async routeIncomingText(event: ThreemaIncomingTextEvent): Promise<RoutedThreemaTextMessage | undefined> {
    return this.#routeOnce(event, () => this.#sendIncomingText(event));
  }

  async #sendIncomingText(event: ThreemaIncomingTextEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal: initialPortal } = await this.#ensureGhostAndPortal(event);
    const inReplyToEventId = await this.#resolveQuotedEvent(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      event.threemaMessageId,
      () => this.#createDirectPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.sendTextAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          text: event.text,
          transactionId: transactionIdOf(event),
          ...(inReplyToEventId !== undefined ? { inReplyToEventId } : {})
        })
    );

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  /**
   * Resolve the Matrix event a quoted Threema message maps to, for rich-reply threading. Returns
   * undefined when there's no quote or the original isn't mapped (pre-bridge history) — the caller
   * then sends a plain message.
   */
  async #resolveQuotedEvent(event: {
    readonly ownerMatrixUserId: string;
    readonly loginId: string;
    readonly quotedThreemaMessageId?: string;
  }): Promise<string | undefined> {
    if (event.quotedThreemaMessageId === undefined) return undefined;
    return this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.quotedThreemaMessageId
    );
  }

  public async routeIncomingMedia(event: ThreemaIncomingMediaEvent): Promise<RoutedThreemaTextMessage | undefined> {
    return this.#routeOnce(event, () => this.#sendIncomingMedia(event));
  }

  async #sendIncomingMedia(event: ThreemaIncomingMediaEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal: initialPortal } = await this.#ensureGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      event.threemaMessageId,
      () => this.#createDirectPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.uploadAndSendMediaAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          media: event.media,
          transactionId: transactionIdOf(event)
        })
    );

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  public async routeIncomingGroupText(
    event: ThreemaIncomingGroupTextEvent
  ): Promise<RoutedThreemaTextMessage | undefined> {
    return this.#routeOnce(event, () => this.#sendIncomingGroupText(event));
  }

  async #sendIncomingGroupText(event: ThreemaIncomingGroupTextEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal: initialPortal } = await this.#ensureGroupGhostAndPortal(event);
    const inReplyToEventId = await this.#resolveQuotedEvent(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      event.threemaMessageId,
      () => this.#createGroupPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.sendTextAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          text: event.text,
          transactionId: transactionIdOf(event),
          ...(inReplyToEventId !== undefined ? { inReplyToEventId } : {})
        })
    );

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  public async routeIncomingGroupMedia(
    event: ThreemaIncomingGroupMediaEvent
  ): Promise<RoutedThreemaTextMessage | undefined> {
    return this.#routeOnce(event, () => this.#sendIncomingGroupMedia(event));
  }

  async #sendIncomingGroupMedia(event: ThreemaIncomingGroupMediaEvent): Promise<RoutedThreemaTextMessage> {
    const { remoteUser, portal: initialPortal } = await this.#ensureGroupGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      event.threemaMessageId,
      () => this.#createGroupPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.uploadAndSendMediaAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          media: event.media,
          transactionId: transactionIdOf(event)
        })
    );

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });

    return { portal, remoteUser, matrixEventId: sent.matrixEventId };
  }

  /**
   * Mirror a Threema reaction into Matrix as an `m.reaction` from the reactor's ghost. Self-reactions
   * are already dropped upstream in the runtime, so anything reaching here is from a remote party.
   * Degrades gracefully (no-op) when the target message or portal is unknown.
   *
   * If this throws, it can be called again.
   */
  public async routeIncomingReaction(event: ThreemaIncomingReactionEvent): Promise<void> {
    const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.targetThreemaMessageId
    );
    if (targetEventId === undefined) return this.#logDropped(event, "reaction");
    const portal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    if (portal === undefined) return;

    const remoteUser = await this.#remoteUsers.upsertRemoteUser({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaIdentity: event.senderThreemaIdentity,
      displayName: event.senderName
    });
    const key = {
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      targetThreemaMessageId: event.targetThreemaMessageId,
      senderIdentity: event.senderThreemaIdentity,
      emoji: event.emoji
    };

    if (event.action === "withdraw") {
      const existing = await this.#reactions.findByContent(key);
      if (existing?.matrixReactionEventId !== undefined) {
        await this.#matrixRooms.redactEventAsGhost({
          roomId: portal.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          eventId: existing.matrixReactionEventId
        });
      }
      await this.#reactions.deleteByContent(key);
      return;
    }

    const { inserted } = await this.#reactions.recordReaction({ ...key, direction: "threema-to-matrix" });
    // Already mirrored (observer re-fire / restart), unless the bridge ended before it knew the event ID.
    if (!inserted && (await this.#reactions.findByContent(key))?.matrixReactionEventId !== undefined) return;

    const formattedDisplayName = formatGhostDisplayName(
      this.#displaynameTemplate,
      remoteUser.displayName,
      event.senderThreemaIdentity
    );
    try {
      await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName, portal.matrixRoomId);
      const sent = await this.#matrixRooms.sendReactionAsGhost({
        roomId: portal.matrixRoomId,
        ghostMatrixUserId: remoteUser.matrixUserId,
        targetEventId,
        emoji: event.emoji,
        transactionId: event.transactionId
      });
      await this.#reactions.setMatrixReactionEventId(key, sent.matrixEventId);
    } catch (error) {
      // Roll back the dedup row so a later retry can re-send.
      await this.#reactions.deleteByContent(key);
      throw error;
    }
  }

  /**
   * Mirror a Threema message edit into Matrix as an `m.replace` from the original sender's ghost.
   * Self-edits (the bridge applying a Matrix edit to its own outbound Threema message) never reach
   * here — the observer only emits for inbound messages. No-op when the original isn't mapped.
   */
  public async routeIncomingEdit(event: ThreemaIncomingEditEvent): Promise<void> {
    const { ownerMatrixUserId, loginId, targetThreemaMessageId } = event;
    // One after the other per message: the last edit must win.
    await this.#withLock(`${ownerMatrixUserId}|${loginId}|message:${targetThreemaMessageId}`, async () => {
      const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
        ownerMatrixUserId,
        loginId,
        targetThreemaMessageId
      );
      if (targetEventId === undefined) return this.#logDropped(event, "edit");
      const portal = await this.#portals.getPortalByConversation(
        ownerMatrixUserId,
        loginId,
        event.threemaConversationId
      );
      if (portal === undefined) return;

      const remoteUser = await this.#remoteUsers.upsertRemoteUser({
        ownerMatrixUserId,
        loginId,
        threemaIdentity: event.senderThreemaIdentity,
        displayName: event.senderName
      });
      await this.#matrixRooms.editTextAsGhost({
        roomId: portal.matrixRoomId,
        ghostMatrixUserId: remoteUser.matrixUserId,
        targetEventId,
        newText: event.newText,
        ...(event.media !== undefined && { media: event.media })
      });
    });
  }

  /**
   * Mirror a Threema delete-for-everyone into Matrix by redacting the mirrored event and its edits, sent by
   * the original sender's ghost. No-op when the original isn't mapped. Redacting only the original would
   * leave the text of the edits readable on the homeserver (#130).
   *
   * If this throws, it is to be called again: the message, or an edit of it, is still readable.
   */
  public async routeIncomingDelete(event: ThreemaIncomingDeleteEvent): Promise<void> {
    const { ownerMatrixUserId, loginId, targetThreemaMessageId } = event;
    // Not while the message or an edit of it is still being sent.
    await this.#withLock(`${ownerMatrixUserId}|${loginId}|message:${targetThreemaMessageId}`, async () => {
      const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
        ownerMatrixUserId,
        loginId,
        targetThreemaMessageId
      );
      if (targetEventId === undefined) return this.#logDropped(event, "deletion");
      const portal = await this.#portals.getPortalByConversation(
        ownerMatrixUserId,
        loginId,
        event.threemaConversationId
      );
      if (portal === undefined) return;

      const remoteUser = await this.#remoteUsers.upsertRemoteUser({
        ownerMatrixUserId,
        loginId,
        threemaIdentity: event.senderThreemaIdentity,
        displayName: event.senderName
      });
      const target = { roomId: portal.matrixRoomId, ghostMatrixUserId: remoteUser.matrixUserId };
      const logContext = { loginId, tag: event.threemaConversationId, threemaMessageId: targetThreemaMessageId };
      const readEdits = () => this.#matrixRooms.getEditsAsGhost({ ...target, eventId: targetEventId });
      const mayLeave = (err: unknown) => event.mayLeaveEdits === true || wasRefused(err);
      const redact = async (eventIds: readonly string[], repeat = true): Promise<void> => {
        const failed = new Map<string, unknown>();
        for (const eventId of eventIds) {
          await this.#matrixRooms
            .redactEventAsGhost({ ...target, eventId })
            .catch((err: unknown) => void failed.set(eventId, err));
        }
        if (failed.size > 0 && repeat) {
          await delay(this.#redactionRetryDelayMs);
          await redact([...failed.keys()], false);
          return;
        }
        for (const [eventId, err] of failed) {
          if (eventId === targetEventId || !mayLeave(err)) throw err;
          this.#logger?.warn({ err, ...logContext, eventId }, "Could not redact an edit of a deleted message");
        }
      };
      // The original comes last: once it is redacted, the homeserver does not return its edits any more, so
      // what failed until then stays readable for good.
      const editEventIds = await readEdits()
        .catch(async () => {
          await delay(this.#redactionRetryDelayMs);
          return await readEdits();
        })
        .catch((err: unknown) => {
          if (!mayLeave(err)) throw err;
          this.#logger?.warn({ err, ...logContext }, "Could not look for edits of a deleted message; they may remain");
          return [];
        });
      await redact(editEventIds);
      await redact([targetEventId]);
    });
  }

  /**
   * Mirror a Threema read receipt (remote read a message the bridge sent) into a Matrix read receipt
   * from the contact's ghost. 1:1 only — the conversation tag identifies the reader. Idempotent.
   */
  public async routeIncomingReadReceipt(event: ThreemaIncomingReadReceiptEvent): Promise<void> {
    if (!event.threemaConversationId.startsWith("contact-")) return; // groups not supported (v1)
    const readerIdentity = event.threemaConversationId.slice("contact-".length);
    const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaMessageId
    );
    if (targetEventId === undefined) return;
    const portal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    if (portal === undefined) return;

    const remoteUser = await this.#remoteUsers.upsertRemoteUser({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaIdentity: readerIdentity
    });
    await this.#matrixRooms
      .sendReadReceiptAsGhost({
        roomId: portal.matrixRoomId,
        ghostMatrixUserId: remoteUser.matrixUserId,
        eventId: targetEventId
      })
      .catch(() => {});
  }

  /**
   * Mirror the owner's own Threema read (phone) into Matrix as an owner read receipt via double
   * puppeting (#22). Best-effort: no-op on unknown mapping, unknown portal, or disabled service.
   */
  public async routeOwnReadReceipt(event: ThreemaOwnReadReceiptEvent): Promise<void> {
    const doublePuppet = this.#doublePuppet;
    if (doublePuppet === undefined || !doublePuppet.isEnabled()) return;
    const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaMessageId
    );
    if (targetEventId === undefined) return;
    const portal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    if (portal === undefined) return;

    await doublePuppet
      .sendReadReceiptAsOwner(event.ownerMatrixUserId, portal.matrixRoomId, targetEventId)
      .catch(() => {});
  }

  /**
   * Mirror the owner's own Threema reaction (phone) into Matrix as an owner m.reaction via double
   * puppeting (#23). Mirrors {@link routeIncomingReaction}: deduped through the reactions store
   * keyed by the owner's own Threema identity (no collision with the MATRIX_SELF_REACTOR
   * sentinel). The homeserver delivers the mirrored reaction to the bridge again, possibly before its
   * event id is stored here: see {@link AppServiceTextMessageRouter.acceptMirrored}.
   *
   * If this throws, it can be called again. The row of the reaction stays in between, so that the event ID is
   * stored if the reaction arrived and only the answer was lost. A row without an event ID is sent again; the
   * homeserver refuses a reaction that is already there.
   */
  public async routeOwnReaction(event: ThreemaOwnReactionEvent): Promise<void> {
    const doublePuppet = this.#doublePuppet;
    if (doublePuppet === undefined || !doublePuppet.isEnabled()) return;
    const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.targetThreemaMessageId
    );
    if (targetEventId === undefined) return this.#logDropped(event, "own reaction");
    const portal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    if (portal === undefined) return;

    const key = {
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      targetThreemaMessageId: event.targetThreemaMessageId,
      senderIdentity: event.senderThreemaIdentity,
      emoji: event.emoji
    };

    if (event.action === "withdraw") {
      const existing = await this.#reactions.findByContent(key);
      if (existing?.matrixReactionEventId !== undefined) {
        await doublePuppet.redactAsOwner(event.ownerMatrixUserId, portal.matrixRoomId, existing.matrixReactionEventId);
      }
      await this.#reactions.deleteByContent(key);
      return;
    }

    const { inserted } = await this.#reactions.recordReaction({ ...key, direction: "threema-to-matrix" });
    if (!inserted && (await this.#reactions.findByContent(key))?.matrixReactionEventId !== undefined) {
      return; // already mirrored (observer re-fire / restart / echo)
    }

    const sent = await doublePuppet.sendReactionAsOwner(
      event.ownerMatrixUserId,
      portal.matrixRoomId,
      targetEventId,
      event.emoji
    );
    if (sent === undefined) {
      // Degraded single-puppet fallback: roll back the dedup row so a later reaction can be sent.
      await this.#reactions.deleteByContent(key);
    } else if (sent.matrixEventId !== undefined) {
      await this.#reactions.setMatrixReactionEventId(key, sent.matrixEventId);
    }
  }

  /** Its message was given up, or is older than the bridge. */
  #logDropped(
    event: {
      readonly loginId: string;
      readonly threemaConversationId: string;
      readonly targetThreemaMessageId: string;
    },
    kind: string
  ): void {
    const { loginId, threemaConversationId: tag, targetThreemaMessageId: threemaMessageId } = event;
    this.#logger?.info(
      { loginId, tag, threemaMessageId, kind },
      "Not brought to Matrix: the message it is for is not there"
    );
  }

  /**
   * Mirror the owner's own Threema message (typed/sent on the phone) into Matrix as the owner via
   * double puppeting (WP8/#60). Own message CREATE only — edits/deletes are WP8b.
   *
   * Echo defense, two layers (layer 1 is the adapter's pending-set; this is the restart-safe
   * backstop): a bridge-sent Matrix→Threema message already has a mapping row for this
   * threemaMessageId (recorded by AppServiceTextMessageRouter, threema_message_id attached once the
   * send resolves) — {@link BridgeEventStore.getMatrixEventIdForThreemaMessage} is direction-agnostic
   * and finds it regardless of which side created the row, so it doubles as the right check here (NOT
   * {@link BridgeEventStore.hasEventForThreemaMessage}, which filters to threema-to-matrix rows only
   * and would never match a bridge-sent message's matrix-to-threema row). A phone-typed message has
   * no such mapping and proceeds. If the bridge ended before it stored the mapping, {@link #isFromMatrix} finds the
   * message.
   *
   * Returns false if the message is not to be sent, and another call would not change that.
   *
   * If this throws, it can be called again: what arrived in the meantime is not sent twice, as its echo has
   * stored the mapping. No-op when doublePuppet is absent/disabled. Handles both 1:1 (`contact-`) and group
   * (`group-`) conversation tags.
   */
  public async routeOwnMessage(event: ThreemaOwnMessageEvent): Promise<boolean> {
    const doublePuppet = this.#doublePuppet;
    if (doublePuppet === undefined || !doublePuppet.isEnabled()) return false;
    if (event.body === undefined && event.media === undefined) return false;

    const alreadyBridged = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaMessageId
    );
    if (alreadyBridged !== undefined) return false; // bridge-sent echo (Matrix→Threema round trip)

    const logContext = {
      loginId: event.loginId,
      tag: event.threemaConversationId,
      threemaMessageId: event.threemaMessageId
    };
    let portal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    if (portal !== undefined && (await this.#isFromMatrix(event, portal, doublePuppet))) {
      this.#logger?.info(logContext, "Own Threema message not mirrored: it is from Matrix");
      return false;
    }
    if (event.threemaConversationId.startsWith("group-")) {
      // ponytail: own-message events carry no group name/member metadata (unlike inbound), so a
      // brand-new group whose very first bridge-visible activity is a phone-typed own message
      // cannot have its portal created here. Rare edge case — the portal is created normally as
      // soon as any inbound group activity arrives. No-op rather than synthesizing a ghost-of-owner
      // as the room creator.
      if (portal === undefined) {
        this.#logger?.warn(logContext, "Own Threema message not mirrored: the group has no Matrix room yet");
        return false;
      }
    } else {
      // 1:1: the contact identity is parseable straight from the tag and is safe to use as the
      // ghost/portal key regardless of message direction (same as the inbound 1:1 path, where
      // "senderThreemaIdentity" is always the counterparty, never literally who typed the message).
      const contactIdentity = event.threemaConversationId.slice("contact-".length);
      const ensured = await this.#ensureGhostAndPortal({
        ownerMatrixUserId: event.ownerMatrixUserId,
        loginId: event.loginId,
        threemaConversationId: event.threemaConversationId,
        senderThreemaIdentity: contactIdentity
      });
      portal = ensured.portal;
    }

    const inReplyToEventId = await this.#resolveQuotedEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      quotedThreemaMessageId: event.quotedThreemaMessageId
    });

    const sent =
      event.media !== undefined
        ? await doublePuppet.sendMediaAsOwner(
            event.ownerMatrixUserId,
            portal.matrixRoomId,
            event.media,
            event.threemaMessageId
          )
        : await doublePuppet.sendMessageAsOwner(event.ownerMatrixUserId, portal.matrixRoomId, {
            threemaMessageId: event.threemaMessageId,
            text: event.body!,
            ...(inReplyToEventId !== undefined ? { inReplyToEventId } : {})
          });
    if (sent === undefined) {
      this.#logger?.warn(logContext, "Own Threema message not mirrored: the homeserver refused it");
      return false; // degraded single-puppet fallback
    }

    await this.#events.recordEvent({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      direction: "threema-to-matrix",
      matrixEventId: sent.matrixEventId,
      threemaMessageId: event.threemaMessageId
    });
    return true;
  }

  /**
   * The bridge learns the Threema ID of a message from Matrix only after it is in Threema. If the bridge was killed in
   * between, the Matrix event without a Threema ID tells that this message is from there, and gets the ID now.
   */
  async #isFromMatrix(event: ThreemaOwnMessageEvent, portal: Portal, service: OwnerPuppetService): Promise<boolean> {
    const { ownerMatrixUserId, loginId, createdAt } = event;
    const from = new Date(createdAt.getTime() - UNFINISHED_SEND_MS);
    const until = new Date(createdAt.getTime() + 1_000);
    for (const eventId of await this.#events.listUnfinishedSends(ownerMatrixUserId, loginId, from, until)) {
      if ((await this.#reactions.findByMatrixReactionEventId(ownerMatrixUserId, loginId, eventId)) !== undefined) {
        continue;
      }
      const content = await service.getMessageContent(ownerMatrixUserId, portal.matrixRoomId, eventId);
      if (content === undefined || !isSameMessage(content, event)) continue;
      await this.#events.attachThreemaMessageId(ownerMatrixUserId, loginId, eventId, event.threemaMessageId);
      return true;
    }
    // It was still being sent when the caller asked for the ID.
    const { threemaMessageId } = event;
    return (
      (await this.#events.getMatrixEventIdForThreemaMessage(ownerMatrixUserId, loginId, threemaMessageId)) !== undefined
    );
  }

  /**
   * Try to send via sendFn. If the ghost user is forbidden from the room (stale portal),
   * delete the portal record, recreate the room, and retry once. A room that was only just created is
   * not stale: the homeserver refuses the message, and every repeat would leave one more empty room. For the
   * same reason, each message replaces a room at most once.
   */
  async #sendWithPortalRecovery<T>(
    portal: Portal,
    messageId: string,
    recreateFn: () => Promise<Portal>,
    sendFn: (p: Portal) => Promise<T>
  ): Promise<{ result: T; portal: Portal }> {
    const send = async (p: Portal) => {
      const result = await sendFn(p);
      this.#unusedRooms.delete(p.matrixRoomId);
      return { result, portal: p };
    };
    try {
      return await send(portal);
    } catch (error: unknown) {
      const message = `${portalKeyOf(portal)}|${messageId}`;
      if (
        !isRoomForbiddenError(error) ||
        this.#unusedRooms.has(portal.matrixRoomId) ||
        this.#replacedRoomFor.has(message)
      ) {
        throw error;
      }
      this.#replacedRoomFor.add(message);
      // Stale portal: ghost can no longer send to the persisted room. Delete and recreate.
      await this.#portals.deletePortal(portal.ownerMatrixUserId, portal.loginId, portal.threemaConversationId);
      let newPortal: Portal;
      try {
        newPortal = await recreateFn();
      } catch (createErr: unknown) {
        if (createErr instanceof DuplicatePortalError) {
          // Another concurrent message already recreated the portal; fetch and use it.
          const fetched = await this.#portals.getPortalByConversation(
            portal.ownerMatrixUserId,
            portal.loginId,
            portal.threemaConversationId
          );
          if (fetched === undefined) throw createErr;
          newPortal = fetched;
        } else {
          throw createErr;
        }
      }
      return await send(newPortal);
    }
  }

  /**
   * Serialize an async task per conversation key via tail-promise chaining. The map entry is
   * removed once the whole chain settles to avoid an unbounded leak.
   */
  async #withConversationLock<T>(
    ownerMatrixUserId: string,
    loginId: string,
    conversationId: string,
    task: () => Promise<T>
  ): Promise<T> {
    return this.#withLock(`${ownerMatrixUserId}|${loginId}|${conversationId}`, task);
  }

  async #withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    // Track the tail so the next caller chains after this one; swallow rejection in the tracker
    // so a failed task doesn't poison the chain (callers still see the real rejection via `run`).
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.#locks.set(key, tail);
    void tail.then(() => {
      if (this.#locks.get(key) === tail) {
        this.#locks.delete(key);
      }
    });
    return run;
  }

  /**
   * Run `send` unless this Threema message is already bridged. The observer and the offline backfill
   * can deliver the same message at the same time, and the events row is written only after the send,
   * so check and send must be serialized per message. If the first attempt fails, the second one sends.
   */
  async #routeOnce(
    event: { readonly ownerMatrixUserId: string; readonly loginId: string; readonly threemaMessageId: string },
    send: () => Promise<RoutedThreemaTextMessage>
  ): Promise<RoutedThreemaTextMessage | undefined> {
    const { ownerMatrixUserId, loginId, threemaMessageId } = event;
    return this.#withLock(`${ownerMatrixUserId}|${loginId}|message:${threemaMessageId}`, async () =>
      (await this.#events.hasEventForThreemaMessage(ownerMatrixUserId, loginId, threemaMessageId)) ? undefined : send()
    );
  }

  async #ensureGhostAndPortal(event: ThreemaIncomingBaseEvent): Promise<{ remoteUser: RemoteUser; portal: Portal }> {
    return this.#withConversationLock(event.ownerMatrixUserId, event.loginId, event.threemaConversationId, () =>
      this.#ensureGhostAndPortalLocked(event)
    );
  }

  async #ensureGhostAndPortalLocked(
    event: ThreemaIncomingBaseEvent
  ): Promise<{ remoteUser: RemoteUser; portal: Portal }> {
    const remoteUser = await this.#remoteUsers.upsertRemoteUser({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaIdentity: event.senderThreemaIdentity,
      displayName: event.senderName
    });

    const formattedDisplayName = formatGhostDisplayName(
      this.#displaynameTemplate,
      remoteUser.displayName,
      event.senderThreemaIdentity
    );
    if (event.senderAvatarBytes !== undefined) {
      await this.#maybeUpdateGhostAvatar(remoteUser, event.senderAvatarBytes);
    }

    const existingPortal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    const portal = existingPortal ?? (await this.#createDirectPortalRecovering(event, remoteUser));
    await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName, portal.matrixRoomId);

    // Update the DM room name when the contact's display name changes; and re-invite the owner if they
    // have left the existing portal (#51) so new activity pulls them back in rather than vanishing into
    // an abandoned room. Both run in the background — never block message delivery.
    if (existingPortal !== undefined) {
      void this.#matrixRooms
        .ensureOwnerInvited(portal.matrixRoomId, remoteUser.matrixUserId, event.ownerMatrixUserId)
        .catch(() => {});
    }
    const roomId = portal.matrixRoomId;
    const cachedName = this.#knownDisplayNames.get(roomId);
    this.#knownDisplayNames.set(roomId, formattedDisplayName);
    if (existingPortal !== undefined && cachedName !== formattedDisplayName) {
      await this.#matrixRooms
        .setRoomName(roomId, remoteUser.matrixUserId, formattedDisplayName)
        .catch((err: unknown) => {
          if (this.#isToRepeat(err, "room name", roomId)) this.#knownDisplayNames.delete(roomId);
        });
    }

    return { remoteUser, portal };
  }

  async #ensureGroupGhostAndPortal(
    event: ThreemaIncomingGroupBaseEvent
  ): Promise<{ remoteUser: RemoteUser; portal: Portal }> {
    return this.#withConversationLock(event.ownerMatrixUserId, event.loginId, event.threemaConversationId, () =>
      this.#ensureGroupGhostAndPortalLocked(event)
    );
  }

  async #ensureGroupGhostAndPortalLocked(
    event: ThreemaIncomingGroupBaseEvent
  ): Promise<{ remoteUser: RemoteUser; portal: Portal }> {
    const remoteUser = await this.#remoteUsers.upsertRemoteUser({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaIdentity: event.senderThreemaIdentity,
      displayName: event.senderName
    });

    const formattedDisplayName = formatGhostDisplayName(
      this.#displaynameTemplate,
      remoteUser.displayName,
      event.senderThreemaIdentity
    );
    if (event.senderAvatarBytes !== undefined) {
      await this.#maybeUpdateGhostAvatar(remoteUser, event.senderAvatarBytes);
    }

    const existingPortal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    const portal = existingPortal ?? (await this.#createGroupPortalRecovering(event, remoteUser));
    await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName, portal.matrixRoomId);

    const portalKey = `${event.ownerMatrixUserId}|${event.loginId}|${event.threemaConversationId}`;

    // Room-state sync runs in the background so it never delays message delivery.
    void this.#syncGroupRoomState(
      portalKey,
      portal,
      remoteUser.matrixUserId,
      existingPortal !== undefined,
      event
    ).catch(() => {});

    return { remoteUser, portal };
  }

  async #syncGroupRoomState(
    portalKey: string,
    portal: Portal,
    ghostMatrixUserId: string,
    roomAlreadyExisted: boolean,
    event: ThreemaIncomingGroupBaseEvent
  ): Promise<void> {
    // Re-invite the owner if they have left the existing group portal (#51) so new activity pulls them
    // back in rather than vanishing into an abandoned room. Best-effort, throttled in the room service.
    if (roomAlreadyExisted) {
      await this.#matrixRooms
        .ensureOwnerInvited(portal.matrixRoomId, ghostMatrixUserId, event.ownerMatrixUserId)
        .catch(() => {});
    }

    // Each change is remembered first, so that concurrent fires do not repeat it, and forgotten if it gets no answer.
    const cachedGroupName = this.#knownGroupNames.get(portalKey);
    if (cachedGroupName !== event.groupName) {
      this.#knownGroupNames.set(portalKey, event.groupName);
      if (roomAlreadyExisted) {
        await this.#matrixRooms
          .setRoomName(portal.matrixRoomId, ghostMatrixUserId, event.groupName)
          .catch((err: unknown) => {
            if (!this.#isToRepeat(err, "group name", portal.matrixRoomId)) return;
            if (this.#knownGroupNames.get(portalKey) === event.groupName) this.#knownGroupNames.delete(portalKey);
          });
      }
    }

    // Group avatar sync (hash-based dedup). Undefined bytes mean the avatar was
    // removed in Threema — the room avatar is cleared then.
    await this.#maybeUpdateGroupAvatar(portalKey, portal, ghostMatrixUserId, event.groupAvatarBytes);

    // Group member sync (invite new, kick removed).
    if (event.groupMembers !== undefined && event.groupMembers.length > 0) {
      await this.#syncGroupMembers(portalKey, portal, event);
    }
  }

  async #maybeUpdateGroupAvatar(
    portalKey: string,
    portal: Portal,
    ghostMatrixUserId: string,
    avatarBytes: Uint8Array | undefined
  ): Promise<void> {
    // "" is the sentinel for "no avatar" — it is also what clearRoomAvatar persists in the
    // m.room.avatar content, so a cleared avatar survives restarts like an uploaded one.
    const newHash = avatarBytes === undefined ? "" : createHash("sha256").update(avatarBytes).digest("hex");
    let prevHash = this.#knownGroupAvatarHashes.get(portalKey);
    if (prevHash === undefined) {
      // Cold cache (fresh bridge start): the hash of the last upload is persisted in the
      // m.room.avatar content, so an unchanged avatar doesn't get re-uploaded every restart.
      try {
        prevHash = await this.#matrixRooms.getRoomAvatarHash(portal.matrixRoomId, ghostMatrixUserId);
      } catch (err) {
        if (this.#isToRepeat(err, "current group picture", portal.matrixRoomId)) return;
      }
      if (prevHash !== undefined) {
        this.#knownGroupAvatarHashes.set(portalKey, prevHash);
      }
    }
    if (prevHash === newHash) return;
    this.#knownGroupAvatarHashes.set(portalKey, newHash);
    // Never had a bridge-set avatar (no persisted hash) — nothing to clear.
    if (avatarBytes === undefined && prevHash === undefined) return;
    try {
      const { matrixRoomId } = portal;
      if (avatarBytes === undefined) await this.#matrixRooms.clearRoomAvatar(matrixRoomId, ghostMatrixUserId);
      else await this.#matrixRooms.setRoomAvatar(matrixRoomId, ghostMatrixUserId, avatarBytes, newHash);
    } catch (err) {
      if (!this.#isToRepeat(err, "group picture", portal.matrixRoomId)) return;
      if (this.#knownGroupAvatarHashes.get(portalKey) === newHash) this.#knownGroupAvatarHashes.delete(portalKey);
    }
  }

  async #syncGroupMembers(portalKey: string, portal: Portal, event: ThreemaIncomingGroupBaseEvent): Promise<void> {
    const members = event.groupMembers!;
    const currentGhostIds = new Set<string>();

    for (const member of members) {
      const remoteUser = await this.#remoteUsers.upsertRemoteUser({
        ownerMatrixUserId: event.ownerMatrixUserId,
        loginId: event.loginId,
        threemaIdentity: member.identity,
        displayName: member.name
      });
      const memberDisplayName = formatGhostDisplayName(
        this.#displaynameTemplate,
        remoteUser.displayName,
        member.identity
      );
      await this.#matrixRooms
        .ensureGhostProfile(remoteUser.matrixUserId, memberDisplayName, portal.matrixRoomId)
        .catch(() => {});
      currentGhostIds.add(remoteUser.matrixUserId);
    }

    const previousGhostIds = this.#knownGroupMembers.get(portalKey) ?? new Set<string>();
    this.#knownGroupMembers.set(portalKey, currentGhostIds);

    for (const ghostId of currentGhostIds) {
      if (previousGhostIds.has(ghostId)) continue;
      await this.#matrixRooms.inviteGhostToRoom(portal.matrixRoomId, ghostId).catch((err: unknown) => {
        if (!this.#isToRepeat(err, "new group member", portal.matrixRoomId)) return;
        this.#knownGroupMembers.get(portalKey)?.delete(ghostId);
      });
    }

    for (const ghostId of previousGhostIds) {
      if (currentGhostIds.has(ghostId)) continue;
      await this.#matrixRooms.kickGhostFromRoom(portal.matrixRoomId, ghostId).catch((err: unknown) => {
        if (!this.#isToRepeat(err, "removed group member", portal.matrixRoomId)) return;
        this.#knownGroupMembers.get(portalKey)?.add(ghostId);
      });
    }
  }

  /** For a change that failed. False if it was refused: the next message would only get the same answer. */
  #isToRepeat(err: unknown, change: string, target: string): boolean {
    const toRepeat = !wasRefused(err);
    this.#logger?.warn({ ...describeError(err), change, target, toRepeat }, "Could not bring a change to Matrix");
    return toRepeat;
  }

  /**
   * Create a direct portal, recovering from a concurrent creator. If another in-flight task
   * already created the portal (DuplicatePortalError), re-fetch and use the persisted one. This
   * mirrors the recovery in {@link #sendWithPortalRecovery} and is belt-and-suspenders alongside
   * the per-conversation lock.
   */
  async #maybeUpdateGhostAvatar(remoteUser: RemoteUser, avatarBytes: Uint8Array): Promise<void> {
    const newHash = createHash("sha256").update(avatarBytes).digest("hex");
    const cached = this.#knownAvatarHashes.get(remoteUser.matrixUserId);
    // On cold cache, seed from DB so we don't re-upload on every restart when the avatar hasn't changed.
    const prevHash = cached ?? remoteUser.avatarHash;
    if (prevHash === newHash) {
      if (cached === undefined) this.#knownAvatarHashes.set(remoteUser.matrixUserId, newHash);
      return;
    }
    this.#knownAvatarHashes.set(remoteUser.matrixUserId, newHash);
    // The picture is there before the message, unless that takes too long.
    const update = this.#updateGhostAvatar(remoteUser, avatarBytes, newHash);
    await Promise.race([update, delay(this.#avatarWaitMs, undefined, { ref: false })]);
  }

  /** Never rejects. */
  async #updateGhostAvatar(remoteUser: RemoteUser, avatarBytes: Uint8Array, avatarHash: string): Promise<void> {
    const { matrixUserId } = remoteUser;
    try {
      await this.#matrixRooms.ensureGhostAvatar(matrixUserId, avatarBytes);
    } catch (err) {
      const toRepeat = this.#isToRepeat(err, "picture of a contact", matrixUserId);
      if (toRepeat && this.#knownAvatarHashes.get(matrixUserId) === avatarHash) {
        this.#knownAvatarHashes.delete(matrixUserId);
      }
      return;
    }
    await this.#remoteUsers
      .upsertRemoteUser({
        ownerMatrixUserId: remoteUser.ownerMatrixUserId,
        loginId: remoteUser.loginId,
        threemaIdentity: remoteUser.threemaIdentity,
        avatarHash
      })
      .catch(() => {});
  }

  async #createDirectPortalRecovering(event: ThreemaIncomingBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    try {
      return await this.#createDirectPortal(event, remoteUser);
    } catch (error: unknown) {
      if (!(error instanceof DuplicatePortalError)) throw error;
      const fetched = await this.#portals.getPortalByConversation(
        event.ownerMatrixUserId,
        event.loginId,
        event.threemaConversationId
      );
      if (fetched === undefined) throw error;
      return fetched;
    }
  }

  async #createGroupPortalRecovering(event: ThreemaIncomingGroupBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    try {
      return await this.#createGroupPortal(event, remoteUser);
    } catch (error: unknown) {
      if (!(error instanceof DuplicatePortalError)) throw error;
      const fetched = await this.#portals.getPortalByConversation(
        event.ownerMatrixUserId,
        event.loginId,
        event.threemaConversationId
      );
      if (fetched === undefined) throw error;
      return fetched;
    }
  }

  async #createDirectPortal(event: ThreemaIncomingBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    const displayName = formatGhostDisplayName(
      this.#displaynameTemplate,
      remoteUser.displayName,
      event.senderThreemaIdentity
    );
    const roomId = await this.#matrixRooms.ensureDirectRoom({
      portalKey: portalKeyOf(event),
      ownerMatrixUserId: event.ownerMatrixUserId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      suggestedName: displayName
    });

    const portal = await this.#portals.createPortal({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaConversationId: event.threemaConversationId,
      matrixRoomId: roomId,
      conversationType: "direct"
    });
    this.#unusedRooms.add(roomId);
    void this.#spaces
      ?.ensurePortalInSpace({
        ownerMatrixUserId: event.ownerMatrixUserId,
        loginId: event.loginId,
        portalRoomId: roomId
      })
      .catch(() => {});
    return portal;
  }

  async #createGroupPortal(event: ThreemaIncomingGroupBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    // Resolve ghost IDs for all known members so they are invited at room creation.
    const memberGhostIds: string[] = [];
    if (event.groupMembers !== undefined && event.groupMembers.length > 0) {
      for (const member of event.groupMembers) {
        const memberUser = await this.#remoteUsers.upsertRemoteUser({
          ownerMatrixUserId: event.ownerMatrixUserId,
          loginId: event.loginId,
          threemaIdentity: member.identity,
          displayName: member.name
        });
        if (memberUser.matrixUserId !== remoteUser.matrixUserId) {
          memberGhostIds.push(memberUser.matrixUserId);
        }
      }
    }

    const roomId = await this.#matrixRooms.ensureGroupRoom({
      portalKey: portalKeyOf(event),
      ownerMatrixUserId: event.ownerMatrixUserId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      roomName: event.groupName,
      initialMemberGhostUserIds: memberGhostIds.length > 0 ? memberGhostIds : undefined
    });

    const portal = await this.#portals.createPortal({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaConversationId: event.threemaConversationId,
      matrixRoomId: roomId,
      conversationType: "group"
    });
    this.#unusedRooms.add(roomId);
    void this.#spaces
      ?.ensurePortalInSpace({
        ownerMatrixUserId: event.ownerMatrixUserId,
        loginId: event.loginId,
        portalRoomId: roomId
      })
      .catch(() => {});

    // Seed in-memory member tracking so the first post-creation message can detect deltas.
    if (event.groupMembers !== undefined && event.groupMembers.length > 0) {
      const portalKey = `${event.ownerMatrixUserId}|${event.loginId}|${event.threemaConversationId}`;
      const allGhostIds = new Set([remoteUser.matrixUserId, ...memberGhostIds]);
      this.#knownGroupMembers.set(portalKey, allGhostIds);
      this.#knownGroupNames.set(portalKey, event.groupName);
    }

    return portal;
  }
}

/** In doubt, false: a message from Matrix may then appear twice, but none from the phone is lost. */
function isSameMessage(content: Readonly<Record<string, unknown>>, { body, media }: ThreemaOwnMessageEvent): boolean {
  if (media === undefined) {
    const text = content["body"];
    if (content["msgtype"] !== "m.text" || typeof text !== "string") return false;
    const relation = content["m.relates_to"] as
      { readonly "m.in_reply_to"?: { readonly event_id?: unknown } } | undefined;
    const isReply = typeof relation?.["m.in_reply_to"]?.event_id === "string";
    return (isReply ? stripReplyFallback(text) : text) === body; // what was sent to Threema
  }
  const info = content["info"] as { readonly size?: unknown } | undefined;
  return content["url"] !== undefined && info?.size === media.bytes.length;
}

/** Threema message IDs are unique per sender. The path of the request adds the room. */
function transactionIdOf(event: { readonly senderThreemaIdentity: string; readonly threemaMessageId: string }): string {
  return `threema-${event.senderThreemaIdentity}-${event.threemaMessageId}`;
}

function portalKeyOf(
  event: Pick<ThreemaIncomingBaseEvent, "ownerMatrixUserId" | "loginId" | "threemaConversationId">
): string {
  return `${event.ownerMatrixUserId}|${event.loginId}|${event.threemaConversationId}`;
}

function isRoomForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as unknown as Record<string, unknown>;
  return e["errcode"] === "M_FORBIDDEN" || e["httpStatus"] === 403 || e["statusCode"] === 403;
}
