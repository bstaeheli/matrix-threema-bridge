import { createHash } from "node:crypto";
import type { IncomingThreemaMediaContent } from "../threema/HeadlessThreemaBackendHost.js";
import type { BridgeEventStore } from "../storage/events.js";
import type { Portal, PortalStore } from "../storage/portals.js";
import { DuplicatePortalError } from "../storage/portals.js";
import type { ReactionAction } from "../threema/ThreemaBridgeClient.js";
import { InMemoryReactionStore, type ReactionStore } from "../storage/reactions.js";
import type { RemoteUser, RemoteUserStore } from "../storage/remote-users.js";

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

export interface ThreemaIncomingGroupTextEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaMessageId: string;
  readonly threemaConversationId: string;
  readonly senderThreemaIdentity: string;
  readonly senderName?: string;
  readonly senderAvatarBytes?: Uint8Array;
  readonly groupName: string;
  readonly text: string;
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
  readonly media: IncomingThreemaMediaContent;
}

export interface MatrixRoomService {
  ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string>;
  ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string>;
  sendTextAsGhost(options: SendTextAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  uploadAndSendMediaAsGhost(options: SendMediaAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  ensureGhostProfile(ghostUserId: string, displayName: string): Promise<void>;
  /** Upload avatarBytes to the homeserver and set it as the ghost's Matrix avatar. */
  ensureGhostAvatar(ghostUserId: string, avatarBytes: Uint8Array): Promise<void>;
  /** Update a room's name. Called by the ghost user (room creator/admin). Non-fatal if it fails. */
  setRoomName(roomId: string, ghostMatrixUserId: string, name: string): Promise<void>;
  /** Send an `m.reaction` (annotation) from a ghost, relating to an existing event. */
  sendReactionAsGhost(options: SendReactionAsGhostOptions): Promise<{ readonly matrixEventId: string }>;
  /** Redact an event previously sent by a ghost (used to withdraw a reaction). */
  redactEventAsGhost(options: RedactEventAsGhostOptions): Promise<void>;
  /** Advance a ghost's read receipt to an event (Threema read → Matrix read marker). */
  sendReadReceiptAsGhost(options: SendReadReceiptAsGhostOptions): Promise<void>;
}

export interface SendReactionAsGhostOptions {
  readonly roomId: string;
  readonly ghostMatrixUserId: string;
  readonly targetEventId: string;
  readonly emoji: string;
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
  readonly ownerMatrixUserId: string;
  readonly ghostMatrixUserId: string;
  readonly suggestedName: string;
}

export interface EnsureGroupRoomOptions {
  readonly ownerMatrixUserId: string;
  readonly ghostMatrixUserId: string;
  readonly roomName: string;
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
}

/** Incoming Threema read receipt: the remote party read a message the bridge sent (1:1 only). */
export interface ThreemaIncomingReadReceiptEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  /** The Threema message id that was read. */
  readonly threemaMessageId: string;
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
}

export class ThreemaIncomingTextRouter {
  readonly #portals: PortalStore;
  readonly #remoteUsers: RemoteUserStore;
  readonly #matrixRooms: MatrixRoomService;
  readonly #events: BridgeEventStore;
  readonly #reactions: ReactionStore;
  readonly #displaynameTemplate: string;
  /** Cache of last-known formatted display name per ghost user, to avoid redundant setRoomName calls. */
  readonly #knownDisplayNames = new Map<string, string>();
  /** Cache of last-known avatar hash per ghost user, to avoid redundant uploads within a session. */
  readonly #knownAvatarHashes = new Map<string, string>();
  /**
   * Per-conversation in-memory mutex (tail-promise chaining) serializing the ghost+portal
   * provisioning for a single conversation. Prevents a first-contact race where two concurrent
   * messages each try to create the same portal/room (COR-04).
   */
  readonly #conversationLocks = new Map<string, Promise<unknown>>();

  public constructor(options: ThreemaIncomingTextRouterOptions) {
    this.#portals = options.portals;
    this.#remoteUsers = options.remoteUsers;
    this.#matrixRooms = options.matrixRooms;
    this.#events = options.events;
    this.#reactions = options.reactions ?? new InMemoryReactionStore();
    this.#displaynameTemplate = options.displaynameTemplate ?? "{{.Name}}";
  }

  public async routeIncomingText(event: ThreemaIncomingTextEvent): Promise<RoutedThreemaTextMessage | undefined> {
    if (await this.#events.hasEventForThreemaMessage(event.ownerMatrixUserId, event.loginId, event.threemaMessageId)) {
      return undefined;
    }
    const { remoteUser, portal: initialPortal } = await this.#ensureGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      () => this.#createDirectPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.sendTextAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          text: event.text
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

  public async routeIncomingMedia(event: ThreemaIncomingMediaEvent): Promise<RoutedThreemaTextMessage | undefined> {
    if (await this.#events.hasEventForThreemaMessage(event.ownerMatrixUserId, event.loginId, event.threemaMessageId)) {
      return undefined;
    }
    const { remoteUser, portal: initialPortal } = await this.#ensureGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      () => this.#createDirectPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.uploadAndSendMediaAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          media: event.media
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
    if (await this.#events.hasEventForThreemaMessage(event.ownerMatrixUserId, event.loginId, event.threemaMessageId)) {
      return undefined;
    }
    const { remoteUser, portal: initialPortal } = await this.#ensureGroupGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      () => this.#createGroupPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.sendTextAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          text: event.text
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
    if (await this.#events.hasEventForThreemaMessage(event.ownerMatrixUserId, event.loginId, event.threemaMessageId)) {
      return undefined;
    }
    const { remoteUser, portal: initialPortal } = await this.#ensureGroupGhostAndPortal(event);

    const { result: sent, portal } = await this.#sendWithPortalRecovery(
      initialPortal,
      () => this.#createGroupPortal(event, remoteUser),
      (p) =>
        this.#matrixRooms.uploadAndSendMediaAsGhost({
          roomId: p.matrixRoomId,
          ghostMatrixUserId: remoteUser.matrixUserId,
          media: event.media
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
   */
  public async routeIncomingReaction(event: ThreemaIncomingReactionEvent): Promise<void> {
    const targetEventId = await this.#events.getMatrixEventIdForThreemaMessage(
      event.ownerMatrixUserId,
      event.loginId,
      event.targetThreemaMessageId
    );
    if (targetEventId === undefined) return; // unknown original — drop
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
        await this.#matrixRooms
          .redactEventAsGhost({
            roomId: portal.matrixRoomId,
            ghostMatrixUserId: remoteUser.matrixUserId,
            eventId: existing.matrixReactionEventId
          })
          .catch(() => {});
      }
      await this.#reactions.deleteByContent(key);
      return;
    }

    const { inserted } = await this.#reactions.recordReaction({ ...key, direction: "threema-to-matrix" });
    if (!inserted) return; // already mirrored (observer re-fire / restart)

    const formattedDisplayName = formatGhostDisplayName(
      this.#displaynameTemplate,
      remoteUser.displayName,
      event.senderThreemaIdentity
    );
    await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName);
    try {
      const sent = await this.#matrixRooms.sendReactionAsGhost({
        roomId: portal.matrixRoomId,
        ghostMatrixUserId: remoteUser.matrixUserId,
        targetEventId,
        emoji: event.emoji
      });
      await this.#reactions.setMatrixReactionEventId(key, sent.matrixEventId);
    } catch (error) {
      // Roll back the dedup row so a later retry can re-send.
      await this.#reactions.deleteByContent(key);
      throw error;
    }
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
   * Try to send via sendFn. If the ghost user is forbidden from the room (stale portal),
   * delete the portal record, recreate the room, and retry once.
   */
  async #sendWithPortalRecovery<T>(
    portal: Portal,
    recreateFn: () => Promise<Portal>,
    sendFn: (p: Portal) => Promise<T>
  ): Promise<{ result: T; portal: Portal }> {
    try {
      return { result: await sendFn(portal), portal };
    } catch (error: unknown) {
      if (!isRoomForbiddenError(error)) throw error;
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
      return { result: await sendFn(newPortal), portal: newPortal };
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
    const key = `${ownerMatrixUserId}|${loginId}|${conversationId}`;
    const previous = this.#conversationLocks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    // Track the tail so the next caller chains after this one; swallow rejection in the tracker
    // so a failed task doesn't poison the chain (callers still see the real rejection via `run`).
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.#conversationLocks.set(key, tail);
    void tail.then(() => {
      if (this.#conversationLocks.get(key) === tail) {
        this.#conversationLocks.delete(key);
      }
    });
    return run;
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
    await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName);
    if (event.senderAvatarBytes !== undefined) {
      await this.#maybeUpdateGhostAvatar(remoteUser, event.senderAvatarBytes);
    }

    const existingPortal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    const portal = existingPortal ?? (await this.#createDirectPortalRecovering(event, remoteUser));

    // Update the DM room name when the contact's display name changes.
    if (existingPortal !== undefined) {
      const cachedName = this.#knownDisplayNames.get(remoteUser.matrixUserId);
      if (cachedName !== formattedDisplayName) {
        await this.#matrixRooms
          .setRoomName(portal.matrixRoomId, remoteUser.matrixUserId, formattedDisplayName)
          .catch(() => {});
      }
    }
    this.#knownDisplayNames.set(remoteUser.matrixUserId, formattedDisplayName);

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
    await this.#matrixRooms.ensureGhostProfile(remoteUser.matrixUserId, formattedDisplayName);
    this.#knownDisplayNames.set(remoteUser.matrixUserId, formattedDisplayName);
    if (event.senderAvatarBytes !== undefined) {
      await this.#maybeUpdateGhostAvatar(remoteUser, event.senderAvatarBytes);
    }

    const existingPortal = await this.#portals.getPortalByConversation(
      event.ownerMatrixUserId,
      event.loginId,
      event.threemaConversationId
    );
    const portal = existingPortal ?? (await this.#createGroupPortalRecovering(event, remoteUser));

    return { remoteUser, portal };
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
    await this.#matrixRooms.ensureGhostAvatar(remoteUser.matrixUserId, avatarBytes).catch(() => {});
    this.#knownAvatarHashes.set(remoteUser.matrixUserId, newHash);
    await this.#remoteUsers
      .upsertRemoteUser({
        ownerMatrixUserId: remoteUser.ownerMatrixUserId,
        loginId: remoteUser.loginId,
        threemaIdentity: remoteUser.threemaIdentity,
        avatarHash: newHash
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
      ownerMatrixUserId: event.ownerMatrixUserId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      suggestedName: displayName
    });

    return await this.#portals.createPortal({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaConversationId: event.threemaConversationId,
      matrixRoomId: roomId,
      conversationType: "direct"
    });
  }

  async #createGroupPortal(event: ThreemaIncomingGroupBaseEvent, remoteUser: RemoteUser): Promise<Portal> {
    const roomId = await this.#matrixRooms.ensureGroupRoom({
      ownerMatrixUserId: event.ownerMatrixUserId,
      ghostMatrixUserId: remoteUser.matrixUserId,
      roomName: event.groupName
    });

    return await this.#portals.createPortal({
      ownerMatrixUserId: event.ownerMatrixUserId,
      loginId: event.loginId,
      threemaConversationId: event.threemaConversationId,
      matrixRoomId: roomId,
      conversationType: "group"
    });
  }
}

function isRoomForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as unknown as Record<string, unknown>;
  return e["errcode"] === "M_FORBIDDEN" || e["httpStatus"] === 403 || e["statusCode"] === 403;
}
