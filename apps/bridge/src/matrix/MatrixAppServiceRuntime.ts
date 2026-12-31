import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type {
  ManagementCommandHandler,
  ManagementImageMessage,
  ManagementMessenger
} from "../management/ManagementCommandHandler.js";
import type { BridgeStateStore } from "../storage/bridge-state.js";
import type { Portal } from "../storage/portals.js";
import { describeCommandFailure, describeFailure, toError } from "../userMessage.js";
import { withTimeout } from "../worker/ChildWorkerClient.js";
import { MatrixPortalNotFoundError, type AppServiceTextMessageRouter } from "./AppServiceTextMessageRouter.js";
import { MessageNotReadableError } from "./homeserverErrors.js";
import type { ManagementRoomManager } from "./ManagementRoomManager.js";
import type {
  EditTextAsGhostOptions,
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
import type { MirroredMarker } from "./DoublePuppet.js";
import { RoomEventQueue } from "./RoomEventQueue.js";

const NOT_IN_THREEMA =
  "The bridge does not know this message in Threema. It was never sent, or it is older than the bridge.";

export interface MatrixAppServiceMessageEvent {
  readonly eventId: string;
  readonly roomId: string;
  readonly sender: string;
  readonly type: string;
  /** When the homeserver received the event, epoch ms. */
  readonly sentAtMs?: number;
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
      /** Rich-reply target (nested `m.in_reply_to.event_id`). */
      readonly inReplyToEventId?: string;
    };
    /** Replacement plain-text body from `m.new_content.body` (present on `m.replace` edits). */
    readonly newContentBody?: string;
    /** Present if a bridge sent the event as its sender (double puppeting). */
    readonly mirrored?: MirroredMarker;
  };
  /** Present on `m.room.redaction` events: the event id being redacted. */
  readonly redacts?: string;
}

/** A Matrix read receipt (m.read) extracted from an ephemeral `m.receipt` event. */
export interface MatrixAppServiceReadReceipt {
  readonly roomId: string;
  readonly sender: string;
  /** The events that the sender read. */
  readonly eventIds: readonly string[];
}

/** The time after a read receipt was passed on, in which others of the same room and sender wait. */
interface ReadReceiptInterval {
  readonly timer: NodeJS.Timeout;
  readonly passedOnEventIds: ReadonlySet<string>;
  readonly waitingEventIds: Set<string>;
}

export type MatrixAppServiceRuntimeResult =
  | {
      readonly kind: "ignored";
      readonly reason:
        | "unsupported-event"
        | "bridge-sender"
        | "ghost-sender"
        | "unauthorized-user"
        | "not-the-owner"
        | "duplicate-event"
        | "unlinked-room";
    }
  | { readonly kind: "management-command" }
  /** A read receipt that is passed on at the end of the current interval. */
  | { readonly kind: "deferred" }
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
  /** Provisions/tracks bridge-owned unencrypted management rooms (#43). Omit to disable handling. */
  readonly managementRooms?: ManagementRoomManager;
  /** Remembers across restarts which rooms got the notice for other people, and which were portals. */
  readonly bridgeState: BridgeStateStore;
  readonly logger?: Pick<Logger, "warn">;
  /** True if the bridge itself sent this read receipt for the user (double puppeting). */
  readonly isMirroredReadReceipt?: (matrixUserId: string, eventId: string) => boolean;
  /** Reads an event that may be redacted, to tell whose message a deletion was for. */
  readonly getEvent?: (roomId: string, eventId: string) => Promise<{ readonly type: string; readonly sender: string }>;
}

/** In `bridge_state`, followed by the room ID. */
const OTHER_PEOPLE_NOTICE_KEY = "other_people_notice:";

/** In `bridge_state`, followed by the room ID. Instead of a login ID, which nobody knows any more, it has this. */
const FORMER_PORTAL_KEY = "former_portal:";
const FORMER_PORTAL_LOGIN_ID = "-";
/** In `bridge_state`: the owner knows that the homeserver encrypts all new rooms. */
const FORCED_ENCRYPTION_NOTICE_KEY = "forced_encryption_notice";

/** Anybody can invite the bot, so the log must not grow without limit. */
const MAX_DECLINED_INVITERS = 1_000;

export class MatrixAppServiceRuntime {
  readonly #botUserId: string;
  readonly #isAllowedUser: (matrixUserId: string) => boolean | Promise<boolean>;
  readonly #isGhostUser: (matrixUserId: string) => boolean;
  readonly #managementCommands: ManagementCommandHandler;
  readonly #outgoingText: AppServiceTextMessageRouter;
  readonly #failureMessenger: ManagementMessenger | undefined;
  /** Being sent right now. They never reject. */
  readonly #notices = new Set<Promise<void>>();
  /** Events that let the next one of the room go on before they are over, and can still need a notice. */
  readonly #afterQueue = new Set<Promise<unknown>>();
  readonly #features: MatrixAppServiceFeatureFlags;
  readonly #managementRooms: ManagementRoomManager | undefined;
  readonly #bridgeState: BridgeStateStore;
  /** Portals whose notice for other people was sent, or tried, since the start. */
  readonly #otherPeopleNotices = new Set<string>();
  readonly #logger: Pick<Logger, "warn"> | undefined;
  /** Running read-receipt intervals per room and sender (m.receipt fires frequently). */
  readonly #readReceiptIntervals = new Map<string, ReadReceiptInterval>();
  /** Whose invitations were declined, to log it only once for each user. */
  readonly #declinedInviters = new Set<string>();
  readonly #isMirroredReadReceipt: (matrixUserId: string, eventId: string) => boolean;
  readonly #getEvent: MatrixAppServiceRuntimeOptions["getEvent"];
  readonly #queue = new RoomEventQueue();
  /** Messages that were deleted before they were delivered, until their deletion is. No notices about these. */
  readonly #deletedOnArrival = new Set<string>();

  public constructor(options: MatrixAppServiceRuntimeOptions) {
    this.#botUserId = options.botUserId;
    this.#isAllowedUser = options.isAllowedUser ?? (() => true);
    this.#isGhostUser = options.isGhostUser;
    this.#managementCommands = options.managementCommands;
    this.#outgoingText = options.outgoingText;
    this.#failureMessenger = options.failureMessenger;
    this.#features = options.features ?? { reactions: true, readReceipts: true };
    this.#managementRooms = options.managementRooms;
    this.#bridgeState = options.bridgeState;
    this.#logger = options.logger;
    this.#isMirroredReadReceipt = options.isMirroredReadReceipt ?? (() => false);
    this.#getEvent = options.getEvent;
  }

  /**
   * A real (non-bridge) user invited the bot into a room (#43). The bridge has no E2EE yet (#26):
   * - If the room is encrypted, the bot cannot read it — decline (leave) and instead provision a
   *   fresh UNENCRYPTED management room and invite the owner.
   * - Otherwise adopt the room as the owner's management room (mautrix behaviour: the DM you start
   *   with the bot becomes the management room) and welcome them.
   *
   * Internal invites (ghost-created portals) are auto-joined by the bridge controller and never
   * reach here.
   */
  public async handleBotInvite(params: {
    readonly roomId: string;
    readonly inviter: string;
    readonly isEncryptedHint: boolean;
  }): Promise<void> {
    const mgmt = this.#managementRooms;
    if (mgmt === undefined) return;

    // Decline invites from users not allowed to use the bridge — never sit in their rooms.
    if (!(await this.#isAllowedUser(params.inviter))) {
      if (!this.#declinedInviters.has(params.inviter) && this.#declinedInviters.size < MAX_DECLINED_INVITERS) {
        this.#declinedInviters.add(params.inviter);
        this.#logger?.warn({}, `Declined an invitation from ${params.inviter}: not in bridge.allowed_users.`);
      }
      await mgmt.leaveRoom(params.roomId).catch(() => {});
      return;
    }

    // Encrypted per the invite's stripped state: do not even join — decline and provision instead.
    if (params.isEncryptedHint) {
      await mgmt.leaveRoom(params.roomId).catch(() => {});
      await mgmt.ensureManagementRoom({ ownerMatrixUserId: params.inviter });
      return;
    }

    // Looks unencrypted: join, then double-check (encryption may have been enabled post-invite).
    let isEncrypted: boolean;
    try {
      await mgmt.joinRoom(params.roomId);
      isEncrypted = await mgmt.isRoomEncrypted(params.roomId);
    } catch (err) {
      const text = "Could not find out whether a room is encrypted; not using it as the management room";
      this.#logger?.warn({ err: toError(err), roomId: params.roomId }, text);
      isEncrypted = true;
    }
    if (isEncrypted) {
      await mgmt.leaveRoom(params.roomId).catch(() => {});
      await mgmt.ensureManagementRoom({ ownerMatrixUserId: params.inviter });
      return;
    }
    await mgmt.adoptManagementRoom({ ownerMatrixUserId: params.inviter, roomId: params.roomId });
  }

  /**
   * A room the bot is in gained `m.room.encryption` (#43). A portal is ended (#151); a former portal, which still
   * has ghost members, is left alone. For a bot+owner-only room (a management room) the bot leaves it and
   * re-provisions a fresh unencrypted one for the owner. If the homeserver would encrypt that too, the bot stays.
   */
  public async handleRoomEncryption(params: { readonly roomId: string }): Promise<void> {
    if ((await this.#outgoingText.getPortal(params.roomId)) !== undefined) {
      await this.#endEncryptedPortal(params.roomId);
      return;
    }
    const mgmt = this.#managementRooms;
    if (mgmt === undefined) return;

    const members = await mgmt.getJoinedMembers(params.roomId).catch(() => [] as readonly string[]);
    if (!members.includes(this.#botUserId)) {
      this.#logger?.warn(params, "Not leaving an encrypted room: its members cannot be read, or the bot is not in it");
      return; // it can be a former portal
    }
    // A former portal carries ghost members; do not disturb it.
    if (members.some((member) => this.#isGhostUser(member))) return;
    if (await mgmt.encryptsNewRooms()) return;

    let owner: string | undefined;
    for (const member of members) {
      if (member === this.#botUserId) continue;
      if (await this.#isAllowedUser(member)) {
        owner = member;
        break;
      }
    }

    await mgmt.leaveRoom(params.roomId).catch(() => {});
    if (owner !== undefined) {
      await mgmt.ensureManagementRoom({ ownerMatrixUserId: owner });
    }
  }

  /**
   * The bridge cannot read this message. In a portal, that means that the encryption was turned on before the bridge
   * could react to it, for example by an older version (#151).
   */
  public async handleEncryptedMessage({ roomId, sender }: { roomId: string; sender: string }): Promise<void> {
    const portal = await this.#outgoingText.getPortal(roomId);
    if (portal?.ownerMatrixUserId === sender) await this.#endEncryptedPortal(roomId);
  }

  /** After the messages from before the encryption, which still go to Threema. */
  async #endEncryptedPortal(roomId: string): Promise<void> {
    await this.#queue.run(roomId, async () => {
      const portal = await this.#outgoingText.getPortal(roomId);
      if (portal === undefined) return; // ended by an earlier event
      const { ownerMatrixUserId, loginId, threemaConversationId } = portal;
      // Then another room would be of no more use than this one.
      if (await this.#managementRooms?.encryptsNewRooms()) {
        await this.#tellAboutForcedEncryption(portal);
        return;
      }
      await this.#bridgeState.delete(ownerMatrixUserId, loginId, FORCED_ENCRYPTION_NOTICE_KEY);
      const describe = (where: string, here: string, room: string) =>
        `Encryption was turned on in ${where}. The bridge cannot read what you write ${here}, so nothing of it ` +
        `reaches Threema. Encryption cannot be turned off again, so ${room} is no longer linked to Threema. The next ` +
        "message of this chat from Threema opens a new room. Until then, you cannot write to this chat from Matrix. " +
        "Use the Threema app meanwhile.";
      const told = await this.#notify(roomId, describe("this room", "here", "this room"));
      const toldInManagementRoom = await this.#notifyOwner(
        { ownerMatrixUserId, loginId },
        describe(`the room of a Threema chat: https://matrix.to/#/${roomId}`, "there", "the room")
      );
      // Otherwise the messages of the user would be lost silently. Their next one tries again.
      if (!told && !toldInManagementRoom) return;
      if ((await this.#outgoingText.getPortal(roomId)) === undefined) return; // replaced meanwhile
      await this.endPortal(portal);
      this.#logger?.warn(
        { roomId, loginId, threemaConversationId },
        "Encryption was turned on in a portal; ended the portal"
      );
    });
  }

  /** Once for all chats, also if several are encrypted at the same time. */
  async #tellAboutForcedEncryption({ ownerMatrixUserId, loginId }: Portal): Promise<void> {
    const key = FORCED_ENCRYPTION_NOTICE_KEY;
    await this.#queue.run(`${key}:${loginId}`, async () => {
      if ((await this.#bridgeState.get(ownerMatrixUserId, loginId, key)) !== undefined) return;
      const told = await this.#notifyOwner(
        { ownerMatrixUserId, loginId },
        "Your homeserver encrypts all new rooms by itself. The bridge cannot read encrypted rooms, so nothing that you " +
          "write in encrypted rooms reaches Threema. Messages from Threema still arrive in Matrix. " +
          "Please tell the administrator of your homeserver to turn this off and then to restart the bridge. Use the " +
          "Threema app meanwhile."
      );
      if (told) await this.#bridgeState.set(ownerMatrixUserId, loginId, key, new Date().toISOString());
    });
  }

  /** The next message from Threema opens a new room. In the old one, only the former owner still gets answers. */
  public async endPortal(portal: Portal): Promise<void> {
    const { ownerMatrixUserId, matrixRoomId } = portal;
    const key = `${FORMER_PORTAL_KEY}${matrixRoomId}`;
    await this.#bridgeState.set(ownerMatrixUserId, FORMER_PORTAL_LOGIN_ID, key, new Date().toISOString());
    await this.#outgoingText.deletePortal(portal);
  }

  async #formerOwners(roomId: string): Promise<readonly string[]> {
    const former = await this.#bridgeState.list(FORMER_PORTAL_LOGIN_ID, `${FORMER_PORTAL_KEY}${roomId}`);
    return former.map(({ ownerMatrixUserId }) => ownerMatrixUserId);
  }

  /** In the management room. Best effort, false if it failed. */
  async #notifyOwner(login: Pick<Portal, "ownerMatrixUserId" | "loginId">, body: string): Promise<boolean> {
    if (this.#managementRooms === undefined) return false;
    try {
      return await this.#notify(await this.#managementRooms.ensureManagementRoom(login), body);
    } catch (err) {
      this.#logger?.warn({ err: toError(err), loginId: login.loginId }, "Could not open the management room");
      return false;
    }
  }

  /**
   * The events of a room are handled in the order of the calls, so that none overtakes the message it belongs to
   * (#147). Commands with the prefix do not wait.
   */
  public async handleMatrixEvent(event: MatrixAppServiceMessageEvent): Promise<MatrixAppServiceRuntimeResult> {
    const { body } = event.content;
    if (canBeCommand(event.content) && body !== undefined && this.#managementCommands.hasPrefix(body)) {
      return await this.#handleInOrder(event, () => {});
    }
    return await this.#queue.run(event.roomId, (release) => this.#handleInOrder(event, release));
  }

  /** For the shutdown: waits for the events that are being handled, or wait for that, and for their failure notices. */
  public async finishEvents(timeoutMs: number): Promise<void> {
    const end = Date.now() + timeoutMs;
    if (!(await this.#queue.finish(timeoutMs))) {
      this.#logger?.warn({}, "Some Matrix events are lost by the shutdown");
    }
    const notices = Promise.allSettled(this.#afterQueue).then(async () => await Promise.all(this.#notices));
    await withTimeout(notices, Math.max(0, end - Date.now()), "timeout").catch(() => {
      this.#logger?.warn({}, "Some notices about failed Matrix events are lost by the shutdown");
    });
  }

  /** For {@link finishEvents}. */
  async #track<T>(event: Promise<T>): Promise<T> {
    this.#afterQueue.add(event);
    try {
      return await event;
    } finally {
      this.#afterQueue.delete(event);
    }
  }

  /** `release` lets the next event of the room start before this one is over. */
  async #handleInOrder(
    event: MatrixAppServiceMessageEvent,
    release: () => void
  ): Promise<MatrixAppServiceRuntimeResult> {
    if (event.type !== "m.room.message" && event.type !== "m.reaction" && event.type !== "m.room.redaction") {
      return { kind: "ignored", reason: "unsupported-event" };
    }
    if (event.sender === this.#botUserId) {
      return { kind: "ignored", reason: "bridge-sender" };
    }
    if (this.#isGhostUser(event.sender)) {
      return { kind: "ignored", reason: "ghost-sender" };
    }

    let portal: Portal | undefined;
    let isOwner = true;
    let isFormerPortal = false;
    let lookupError: unknown;
    try {
      portal = await this.#outgoingText.getPortal(event.roomId);
      const owners = portal === undefined ? await this.#formerOwners(event.roomId) : [portal.ownerMatrixUserId];
      isFormerPortal =
        portal === undefined &&
        owners.length > 0 &&
        // Somebody can invite the bot again to use the room for commands.
        !(await this.#managementRooms?.isManagementRoom(event.roomId, event.sender, this.#botUserId));
      isOwner = (portal === undefined && !isFormerPortal) || owners.includes(event.sender);
    } catch (error) {
      lookupError = error;
      this.#logger?.warn({ err: toError(error), roomId: event.roomId }, "Could not find out whose room this is");
    }
    if (!isOwner) {
      release();
      // A deletion can also come from a moderator.
      if (portal !== undefined && event.type !== "m.room.redaction") await this.#tellOtherPeople(portal);
      return { kind: "ignored", reason: "not-the-owner" };
    }
    if (!(await this.#isAllowedUser(event.sender))) {
      release();
      if (lookupError === undefined) {
        await this.#failureMessenger?.sendNotice(event.roomId, "You are not authorized to use this Threema bridge.");
      }
      return { kind: "ignored", reason: "unauthorized-user" };
    }

    const { mirrored, relatesTo: relation } = event.content;
    if (
      mirrored?.source === this.#botUserId &&
      (await this.#outgoingText.acceptMirrored({ ...event, mirrored, relatesTo: relation }))
    ) {
      return { kind: "ignored", reason: "duplicate-event" };
    }

    if (event.type === "m.reaction") {
      return await this.#handleReaction(event, release);
    }
    if (event.type === "m.room.redaction") {
      return await this.#track(this.#handleRedaction(event, release, isFormerPortal));
    }

    // An m.replace edit rides inside an m.room.message; route it as a Threema edit before the
    // body is treated as a plain message or a management command.
    const relatesTo = event.content.relatesTo;
    if (relatesTo?.rel_type === "m.replace" && typeof relatesTo.event_id === "string") {
      return await this.#track(this.#handleEdit(event, relatesTo.event_id, release));
    }

    const body = event.content.body;
    if (typeof body !== "string") {
      if (event.content.msgtype === undefined) this.#deletedOnArrival.add(event.eventId);
      return { kind: "ignored", reason: "unsupported-event" };
    }

    const purpose = await this.#purposeOf(event, body, portal !== undefined || lookupError !== undefined);
    if (purpose !== "message") release(); // stop-pairing must not wait for the pairing
    if (purpose === "unlinked-room") return await this.#answerInUnlinkedRoom(event.roomId, body);
    if (purpose === "command") {
      try {
        if (lookupError !== undefined) throw toError(lookupError); // it could be somebody else's portal
        await this.#managementCommands.handle({
          body,
          roomId: event.roomId,
          sender: event.sender
        });
      } catch (error) {
        this.#logger?.warn({ err: toError(error), roomId: event.roomId }, "A command failed");
        await this.#notify(event.roomId, describeCommandFailure(error));
      }
      return { kind: "management-command" };
    }

    const msgtype = event.content.msgtype;
    if (typeof msgtype !== "string") {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    const inReplyToEventId = event.content.relatesTo?.inReplyToEventId;
    // When replying, strip the Matrix rich-reply fallback (leading "> …" lines) so Threema doesn't
    // get a doubled quote — the vendor adds its own "> quote #…" prefix from the quoted message id.
    const outgoingBody = inReplyToEventId !== undefined ? stripReplyFallback(body) : body;

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixEvent({
        eventId: event.eventId,
        roomId: event.roomId,
        sender: event.sender,
        content: {
          msgtype,
          body: outgoingBody,
          url: event.content.url,
          filename: event.content.filename,
          info: event.content.info,
          inReplyToEventId
        }
      });
    } catch (error) {
      release();
      if (error instanceof MatrixPortalNotFoundError) return await this.#track(this.#answerWithoutPortal(event, body));
      await this.#notify(event.roomId, describeFailure("message", error));
      throw error;
    }
    if (routed.deduplicated === true) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    return { kind: "matrix-to-threema" };
  }

  /**
   * Only text is a command, never a caption, a file name or an edit. Without the prefix, it counts only in the
   * management room: anywhere else it can be a message that just starts with such a word (#139).
   * "unlinked-room" is a command word in a room that is neither the management room nor a portal.
   */
  async #purposeOf(
    { roomId, sender, content }: MatrixAppServiceMessageEvent,
    body: string,
    mayBePortal: boolean
  ): Promise<"command" | "message" | "unlinked-room"> {
    if (!canBeCommand(content)) return "message";
    if (this.#managementCommands.hasPrefix(body)) return "command";
    if (mayBePortal || !this.#managementCommands.matches(body)) return "message";
    try {
      const isManagementRoom = await this.#managementRooms?.isManagementRoom(roomId, sender, this.#botUserId);
      return isManagementRoom === true ? "command" : "unlinked-room";
    } catch (err) {
      this.#logger?.warn({ err, roomId }, "Could not tell whether this is a management room; not running a command");
      return "message";
    }
  }

  /**
   * Best effort, false if it failed. An error that this is about is thrown by the caller, which gets its details
   * into the log.
   */
  async #notify(roomId: string, body: string): Promise<boolean> {
    let sent = true;
    const notice = this.#failureMessenger?.sendNotice(roomId, body).catch((err: unknown) => {
      sent = false;
      this.#logger?.warn({ err: toError(err), roomId }, "Could not send a notice to a room");
    });
    if (notice === undefined) return false;
    this.#notices.add(notice);
    await notice;
    this.#notices.delete(notice);
    return sent;
  }

  /**
   * One notice per room, whoever writes there: another bridge in the room can pass it on to its network (#170).
   * Never rejects. If it cannot be sent, the next try is after a restart.
   */
  async #tellOtherPeople({ ownerMatrixUserId, loginId, matrixRoomId }: Portal): Promise<void> {
    if (this.#otherPeopleNotices.has(matrixRoomId)) return;
    this.#otherPeopleNotices.add(matrixRoomId);
    const key = `${OTHER_PEOPLE_NOTICE_KEY}${matrixRoomId}`;
    try {
      if ((await this.#bridgeState.get(ownerMatrixUserId, loginId, key)) !== undefined) return;
      const sent = await this.#notify(
        matrixRoomId,
        "Only the owner of this room can write to Threema here. Messages and reactions of other people are not sent " +
          "to Threema. This notice appears only once."
      );
      if (sent) await this.#bridgeState.set(ownerMatrixUserId, loginId, key, new Date().toISOString());
    } catch (err) {
      this.#logger?.warn({ err, roomId: matrixRoomId }, "Could not remember the notice for other people in a room");
    }
  }

  async #answerInUnlinkedRoom(roomId: string, body: string): Promise<MatrixAppServiceRuntimeResult> {
    const command = this.#managementCommands.withPrefix(body);
    await this.#notify(
      roomId,
      `This room is not linked to a Threema chat. To use a command here, send \`${command}\`.`
    );
    return { kind: "ignored", reason: "unlinked-room" };
  }

  /** A message that is neither a command nor for a contact: probably a mistyped command. */
  async #answerWithoutPortal(
    { roomId, sender, content }: MatrixAppServiceMessageEvent,
    body: string
  ): Promise<MatrixAppServiceRuntimeResult> {
    const isManagementRoom =
      content.msgtype === "m.text" &&
      (await this.#managementRooms?.isManagementRoom(roomId, sender, this.#botUserId).catch(() => false));
    if (isManagementRoom !== true) return await this.#answerInUnlinkedRoom(roomId, body);
    await this.#managementCommands.sendUnknownCommand(roomId);
    return { kind: "management-command" };
  }

  async #handleReaction(
    event: MatrixAppServiceMessageEvent,
    release: () => void
  ): Promise<MatrixAppServiceRuntimeResult> {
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
      release();
      // For example a reaction to a notice in the management room.
      if (error instanceof MatrixPortalNotFoundError) return { kind: "ignored", reason: "unlinked-room" };
      await this.#notify(event.roomId, describeFailure("reaction", error));
      throw error;
    }
    if (routed.deduplicated === true) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    return { kind: "matrix-to-threema" };
  }

  async #handleEdit(
    event: MatrixAppServiceMessageEvent,
    targetEventId: string,
    release: () => void
  ): Promise<MatrixAppServiceRuntimeResult> {
    // Prefer the clean m.new_content body; fall back to stripping the "* " reply-fallback prefix.
    const newText = event.content.newContentBody ?? stripEditFallback(event.content.body);
    if (typeof newText !== "string" || newText.length === 0) {
      return { kind: "ignored", reason: "unsupported-event" };
    }

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixEdit(
        { eventId: event.eventId, roomId: event.roomId, sender: event.sender, targetEventId, newText },
        release
      );
    } catch (error) {
      release();
      if (error instanceof MatrixPortalNotFoundError) return await this.#answerInUnlinkedRoom(event.roomId, newText);
      await this.#notify(event.roomId, describeFailure("edit", error));
      throw error;
    }
    if (routed.unknownTarget !== true) return { kind: "matrix-to-threema" };
    release();
    if (!this.#deletedOnArrival.has(targetEventId)) {
      await this.#notify(event.roomId, `Not changed in Threema. ${NOT_IN_THREEMA}`);
    }
    return { kind: "ignored", reason: "unsupported-event" };
  }

  async #handleRedaction(
    event: MatrixAppServiceMessageEvent,
    release: () => void,
    isFormerPortal: boolean
  ): Promise<MatrixAppServiceRuntimeResult> {
    // Message deletion works regardless of the reaction toggle; reaction-withdraw is naturally
    // gated (no reaction is ever recorded when reactions are off).
    if (typeof event.redacts !== "string") {
      return { kind: "ignored", reason: "unsupported-event" };
    }
    // A message is encrypted, its deletion is not. So the user could think that it worked.
    if (isFormerPortal) {
      release();
      if (await this.#isOwnMessage(event, event.redacts)) {
        await this.#notify(
          event.roomId,
          "Not deleted in Threema. This room is no longer linked to Threema. Delete the message in the Threema app."
        );
      }
      return { kind: "ignored", reason: "unlinked-room" };
    }
    // It can be in Threema all the same: written there and mirrored, or sent when it was delivered before.
    const deletedOnArrival = this.#deletedOnArrival.delete(event.redacts);

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixRedaction(
        { eventId: event.eventId, roomId: event.roomId, sender: event.sender, redactsEventId: event.redacts },
        release
      );
    } catch (error) {
      release();
      await this.#notify(event.roomId, describeFailure("deletion", error));
      throw error;
    }
    if (routed.handled) return { kind: "matrix-to-threema" };
    release();
    if (routed.unknownTarget === true && !deletedOnArrival && (await this.#isOwnMessage(event, event.redacts))) {
      await this.#notify(
        event.roomId,
        `Not deleted in Threema. ${NOT_IN_THREEMA} A single edit cannot be deleted in Threema either.`
      );
    }
    return { kind: "ignored", reason: "unsupported-event" };
  }

  /** A redaction can also be for a reaction, a notice of the bot or a message of a contact. */
  async #isOwnMessage({ roomId, sender }: MatrixAppServiceMessageEvent, eventId: string): Promise<boolean> {
    try {
      const target = await this.#getEvent?.(roomId, eventId);
      return target?.type === "m.room.message" && target.sender === sender;
    } catch (err) {
      this.#logger?.warn({ err, roomId }, "Could not tell whose message was deleted; not reporting that it failed");
      return false;
    }
  }

  /**
   * Handle a Matrix read receipt (from an ephemeral `m.receipt`). Marks the Threema conversation read
   * when read receipts are enabled. m.receipt fires often, so per room and sender the first one is
   * passed on immediately and all others within the interval together at its end (#114).
   *
   * That delayed call also marks messages as read that arrived in the meantime, so only receipts that
   * tell something new may cause it: not a second one for the same event, and not the echo of what the
   * bridge mirrored from Threema, where these messages are read already.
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

    const interval = this.#readReceiptIntervals.get(readReceiptKey(event));
    const newEventIds = event.eventIds.filter(
      (eventId) =>
        !this.#isMirroredReadReceipt(event.sender, eventId) && interval?.passedOnEventIds.has(eventId) !== true
    );
    if (newEventIds.length === 0) {
      return { kind: "ignored", reason: "duplicate-event" };
    }
    if (interval !== undefined) {
      for (const eventId of newEventIds) interval.waitingEventIds.add(eventId);
      return { kind: "deferred" };
    }
    this.#startReadReceiptInterval(event, new Set(newEventIds));

    let routed;
    try {
      routed = await this.#outgoingText.routeMatrixReadReceipt({ roomId: event.roomId, sender: event.sender });
    } catch {
      // Read receipts are best-effort; do not surface a notice or rethrow.
      return { kind: "ignored", reason: "unsupported-event" };
    }
    return routed.handled ? { kind: "matrix-to-threema" } : { kind: "ignored", reason: "unsupported-event" };
  }

  /** For the shutdown: drops the read receipts that wait for the end of their interval. */
  public cancelDelayedReadReceipts(): void {
    for (const { timer } of this.#readReceiptIntervals.values()) clearTimeout(timer);
    this.#readReceiptIntervals.clear();
  }

  #startReadReceiptInterval(
    { roomId, sender }: Pick<MatrixAppServiceReadReceipt, "roomId" | "sender">,
    passedOnEventIds: ReadonlySet<string>
  ): void {
    const key = readReceiptKey({ roomId, sender });
    const waitingEventIds = new Set<string>();
    const timer = setTimeout(() => {
      this.#readReceiptIntervals.delete(key);
      if (waitingEventIds.size === 0) return;
      this.#startReadReceiptInterval({ roomId, sender }, new Set([...passedOnEventIds, ...waitingEventIds]));
      this.#outgoingText.routeMatrixReadReceipt({ roomId, sender }).catch((err: unknown) => {
        this.#logger?.warn({ err, roomId }, "Failed to pass on a delayed read receipt to Threema");
      });
    }, READ_RECEIPT_INTERVAL_MS);
    timer.unref();
    this.#readReceiptIntervals.set(key, { timer, passedOnEventIds, waitingEventIds });
  }
}

const READ_RECEIPT_INTERVAL_MS = 1500;

function readReceiptKey({ roomId, sender }: Pick<MatrixAppServiceReadReceipt, "roomId" | "sender">): string {
  return `${roomId}|${sender}`;
}

/** Re-invite membership check is done at most once per room per this window (#51). */
const OWNER_INVITE_CHECK_THROTTLE_MS = 60_000;

/**
 * True for room versions whose creators hold implicit, immutable power (MSC4291, room v12+). There the
 * trusted_private_chat preset makes every invitee an additional_creator, so the bot is already supreme
 * and post-creation power_levels writes naming it would be rejected. Unknown / unstable version strings
 * are treated as non-privileged (the safe default for the legacy bot-power back-fill).
 */
function hasPrivilegedCreator(roomVersion: string): boolean {
  const numeric = Number.parseInt(roomVersion, 10);
  return Number.isInteger(numeric) && numeric >= 12 && String(numeric) === roomVersion;
}

/**
 * Custom field in m.room.avatar content carrying the SHA-256 of the source Threema avatar bytes.
 * Lets the bridge skip re-uploading an unchanged group avatar after a restart (the in-memory
 * hash cache is empty then; without this, every restart would mint a new MXC URI and emit a
 * spurious "room avatar changed" state event).
 */
export const ROOM_AVATAR_SHA256_CONTENT_KEY = "li.bstaehe.threema.avatar_sha256";

/** Custom field in the content of m.room.create, see MatrixAppServiceRoomService. */
export const CREATION_ID_CONTENT_KEY = "li.bstaehe.threema.creation_id";
/** How long after a creation without an answer its room may still appear. */
const CREATION_MAY_RUN_MS = 2 * 60_000;

function isDefiniteRefusal(error: unknown): boolean {
  const { errcode, statusCode } = error as { readonly errcode?: string; readonly statusCode?: number };
  return errcode !== undefined && statusCode !== undefined && statusCode >= 400 && statusCode < 500;
}

/** The request never reached the homeserver. */
function hadNoConnection(error: unknown): boolean {
  const { code } = error as { readonly code?: unknown };
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

export interface MatrixAppServiceIntentProvider {
  getIntent(matrixUserId?: string): MatrixAppServiceIntent;
}

export interface MatrixAppServiceIntent {
  /** With a transaction ID, a repeated send returns the first event as long as the homeserver remembers the ID. */
  sendEvent(
    roomId: string,
    eventType: string,
    content: MatrixEventContent,
    transactionId?: string
  ): Promise<{ readonly event_id: string }>;
  createRoom?(options: MatrixCreateRoomOptions): Promise<{ readonly room_id: string }>;
  /** Room IDs this user is in. */
  getJoinedRooms?(): Promise<readonly string[]>;
  uploadContent?(data: string | Buffer, options: MatrixUploadContentOptions): Promise<{ readonly content_uri: string }>;
  register?(): Promise<void>;
  /** Registers the user unless that is known to be done. */
  ensureRegistered?(): Promise<void>;
  setDisplayName?(displayName: string): Promise<void>;
  setAvatarUrl?(url: string): Promise<void>;
  getProfileInfo?(): Promise<{ readonly displayname?: string; readonly avatar_url?: string }>;
  setRoomName?(roomId: string, name: string): Promise<void>;
  /** Set a room's avatar via m.room.avatar state event; extraContent is merged into the event content. */
  setRoomAvatar?(roomId: string, avatarUrl: string, extraContent?: MatrixEventContent): Promise<void>;
  /** Current m.room.avatar state event content, or undefined when unset/unreadable. */
  getRoomAvatarContent?(roomId: string): Promise<MatrixEventContent | undefined>;
  /** Arbitrary room state event content, or undefined when unset/unreadable (e.g. m.room.encryption). */
  getRoomStateContent?(roomId: string, eventType: string, stateKey: string): Promise<MatrixEventContent | undefined>;
  /** User IDs currently joined to a room, or empty when unreadable. */
  getJoinedMembers?(roomId: string): Promise<readonly string[]>;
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
  /** Content of an event; fails if it cannot be read, and is empty if the event was redacted. */
  getEventContent?(roomId: string, eventId: string): Promise<MatrixEventContent>;
  redactEvent?(roomId: string, eventId: string): Promise<void>;
  /** All `m.replace` events of an event. */
  getEdits?(
    roomId: string,
    eventId: string
  ): Promise<readonly { readonly event_id: string; readonly sender: string }[]>;
  sendReadReceipt?(roomId: string, eventId: string): Promise<void>;
  /** Send a state event with an arbitrary state key (e.g. for m.space.child / m.space.parent). */
  sendRoomState?(roomId: string, eventType: string, stateKey: string, content: MatrixEventContent): Promise<void>;
}

export type MatrixEventContent = Readonly<Record<string, unknown>>;

/** The parts of `m.room.power_levels` that decide who may change it. */
interface PowerLevels {
  readonly users?: Readonly<Record<string, number>>;
  readonly users_default?: number;
  readonly events?: Readonly<Record<string, number>>;
  readonly state_default?: number;
}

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
  /** Overlaid onto the room's initial m.room.power_levels (e.g. to grant the bot PL 100). */
  readonly power_level_content_override?: Readonly<Record<string, unknown>>;
}

export class MatrixAppServiceMessenger implements ManagementMessenger {
  readonly #intents: MatrixAppServiceIntentProvider;
  readonly #botUserId: string;

  public constructor(options: { readonly intents: MatrixAppServiceIntentProvider; readonly botUserId: string }) {
    this.#intents = options.intents;
    this.#botUserId = options.botUserId;
  }

  /** For `transactionId`, see {@link MatrixAppServiceIntent.sendEvent}. */
  public async sendNotice(roomId: string, body: string, transactionId?: string): Promise<void> {
    await this.#botIntent().sendEvent(roomId, "m.room.message", { msgtype: "m.notice", body }, transactionId);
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

/**
 * Narrow owner-join surface of the DoublePuppetService (#26) — kept local so this file depends
 * only on what it calls (pattern: ThreemaIncomingTextRouter's OwnerPuppetService).
 */
export interface RoomJoinPuppetService {
  isEnabled(): boolean;
  joinRoomAsOwner(ownerMatrixUserId: string, roomId: string): Promise<boolean>;
}

export class MatrixAppServiceRoomService implements MatrixRoomService {
  readonly #intents: MatrixAppServiceIntentProvider;
  readonly #botMatrixUserId: string;
  readonly #doublePuppet: RoomJoinPuppetService | undefined;
  /** Last display name written per `${roomId}\0${ghostUserId}` — avoids redundant member rewrites. */
  readonly #knownGhostRoomDisplayNames = new Map<string, string>();
  /** Ghosts whose global profile this process has already checked — the check runs once, not per message. */
  readonly #globalNameSeeded = new Set<string>();
  /** Last time the owner's membership was checked per room — throttles the re-invite GET (Part B, #51). */
  readonly #ownerInviteCheckedAt = new Map<string, number>();
  /** By portal: the creation that got no answer, so its room may exist. */
  readonly #unansweredCreations = new Map<
    string,
    {
      readonly ghostMatrixUserId: string;
      readonly id: string;
      readonly at: number;
      /** Since when the homeserver answers the search, but one of the rooms cannot be read. */
      unreadableSince?: number | undefined;
    }
  >();

  public constructor(options: {
    readonly intents: MatrixAppServiceIntentProvider;
    readonly botMatrixUserId: string;
    /** Owner auto-join via double puppeting (#26). Omit/disabled → invite-only, unchanged from today. */
    readonly doublePuppet?: RoomJoinPuppetService;
  }) {
    this.#intents = options.intents;
    this.#botMatrixUserId = options.botMatrixUserId;
    this.#doublePuppet = options.doublePuppet;
  }

  /**
   * Best-effort, fire-and-forget owner auto-join (#26): the invite from createRoom already covers
   * clients that surface it, but some clients hide space/group invites, so join the owner directly
   * on top when double puppeting is available. Never blocks or throws — a failure here must not
   * affect room creation, which already invited the owner.
   */
  #joinOwnerInBackground(roomId: string, ownerMatrixUserId: string): void {
    const doublePuppet = this.#doublePuppet;
    if (doublePuppet === undefined || !doublePuppet.isEnabled()) return;
    void doublePuppet.joinRoomAsOwner(ownerMatrixUserId, roomId).catch(() => {});
  }

  public async ensureDirectRoom(options: EnsureDirectRoomOptions): Promise<string> {
    // No power_level_content_override: the trusted_private_chat preset already grants every invitee
    // (owner + bot) the creator's power level. We must NOT hand-roll a users map at creation — the rules
    // for whether the creator may appear in it are room-version-specific and contradictory across Synapse
    // configs (v11 requires the creator in users; v12/MSC4291 rejects it as implicitly privileged), so
    // any explicit map breaks on one or the other. The bot's authority for the m.space.parent back-link
    // (#44) is the creator's PL 100 (v11) or an implicit additional_creator (v12) — both from the preset.
    const roomId = await this.#createPortalRoom(options, {
      invite: [options.ownerMatrixUserId, this.#botMatrixUserId],
      is_direct: true,
      preset: "trusted_private_chat",
      name: options.suggestedName
    });
    this.#joinOwnerInBackground(roomId, options.ownerMatrixUserId);
    return roomId;
  }

  public async ensureGroupRoom(options: EnsureGroupRoomOptions): Promise<string> {
    // See ensureDirectRoom: no power_level_content_override — the preset grants invitees (owner, bot,
    // additional ghosts) the creator's PL (v11) or makes them additional_creators (v12); either way the
    // bot has the authority it needs for the m.space.parent back-link (#44).
    const additionalMembers = options.initialMemberGhostUserIds ?? [];
    const roomId = await this.#createPortalRoom(options, {
      invite: [options.ownerMatrixUserId, this.#botMatrixUserId, ...additionalMembers],
      preset: "trusted_private_chat",
      name: options.roomName
    });
    this.#joinOwnerInBackground(roomId, options.ownerMatrixUserId);
    return roomId;
  }

  /**
   * Creates a room as the ghost. Matrix has no transaction IDs for this, so if the answer is lost (for
   * example because a slow homeserver runs into a timeout), each repeat would create another room with
   * another invitation. The creation event therefore carries an ID that the repeat looks for first.
   */
  async #createPortalRoom(
    { portalKey, ghostMatrixUserId }: { readonly portalKey: string; readonly ghostMatrixUserId: string },
    options: MatrixCreateRoomOptions
  ): Promise<string> {
    const unanswered = this.#unansweredCreations.get(portalKey);
    if (unanswered !== undefined) {
      const { unreadableSince = Date.now() } = unanswered;
      unanswered.unreadableSince = undefined;
      const { roomId, failure } = await this.#findCreatedRoom(unanswered.ghostMatrixUserId, unanswered.id);
      if (failure !== undefined) {
        // Usually soon over. But a room that can never be read must not hold up the chat for ever.
        unanswered.unreadableSince = unreadableSince;
        if (Date.now() - unreadableSince < CREATION_MAY_RUN_MS) throw failure.err;
      } else if (roomId === undefined && Date.now() - unanswered.at < CREATION_MAY_RUN_MS) {
        throw new Error("The homeserver may still be creating the room");
      }
      this.#unansweredCreations.delete(portalKey);
      if (roomId !== undefined) return roomId;
    }
    const ghostIntent = this.#intents.getIntent(ghostMatrixUserId);
    if (ghostIntent.createRoom === undefined) {
      throw new Error("Matrix AppService intent does not support room creation");
    }
    await ghostIntent.ensureRegistered?.(); // if this fails, no room was asked for
    const id = randomUUID();
    try {
      const room = await ghostIntent.createRoom({ ...options, creation_content: { [CREATION_ID_CONTENT_KEY]: id } });
      return room.room_id;
    } catch (error) {
      if (!isDefiniteRefusal(error) && !hadNoConnection(error)) {
        this.#unansweredCreations.set(portalKey, { ghostMatrixUserId, id, at: Date.now() });
      }
      throw error;
    }
  }

  /** `failure`: not found, but not every room could be read. Rejects if the homeserver does not list the rooms. */
  async #findCreatedRoom(
    ghostMatrixUserId: string,
    id: string
  ): Promise<{ readonly roomId?: string; readonly failure?: { readonly err: unknown } }> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    let failure: { readonly err: unknown } | undefined;
    for (const roomId of (await intent.getJoinedRooms?.()) ?? []) {
      let creation: MatrixEventContent | undefined;
      try {
        creation = await intent.getRoomStateContent?.(roomId, "m.room.create", "");
      } catch (err) {
        failure ??= { err }; // it may be this room, but it can also be one of the others
        continue;
      }
      if (creation?.[CREATION_ID_CONTENT_KEY] !== id) continue;
      // The homeserver sends the invitations last. Without them, it is not finished, or it broke off.
      return (await intent.getRoomMembership?.(roomId, this.#botMatrixUserId)) === undefined ? {} : { roomId };
    }
    return failure === undefined ? {} : { failure };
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

  /** Fails if the homeserver does not answer. */
  public async getRoomAvatarHash(roomId: string, ghostMatrixUserId: string): Promise<string | undefined> {
    const intent = this.#intents.getIntent(ghostMatrixUserId);
    const content = await intent.getRoomAvatarContent?.(roomId);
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
    const content: Record<string, unknown> = {
      msgtype: "m.text",
      body: options.text
    };
    if (options.inReplyToEventId !== undefined) {
      // Rich reply: m.in_reply_to threads it to the original. The html fallback gives clients that
      // don't follow the relation a clickable quote link (we don't fetch the original's body).
      content["m.relates_to"] = { "m.in_reply_to": { event_id: options.inReplyToEventId } };
      content["format"] = "org.matrix.custom.html";
      content["formatted_body"] =
        `<mx-reply><blockquote><a href="https://matrix.to/#/${options.roomId}/${options.inReplyToEventId}">In reply to</a></blockquote></mx-reply>` +
        escapeHtml(options.text);
    }
    const sent = await this.#intents
      .getIntent(options.ghostMatrixUserId)
      .sendEvent(options.roomId, "m.room.message", content, options.transactionId);
    return { matrixEventId: sent.event_id };
  }

  public async editTextAsGhost(options: EditTextAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    const newContent =
      options.media === undefined
        ? { msgtype: "m.text", body: options.newText }
        : withCaption(
            await intent.getEventContent?.(options.roomId, options.targetEventId),
            options.newText,
            options.media.fileName
          );
    // m.replace edit: clients that don't apply the edit show the outer content, text with "* …";
    // m.new_content carries the replacement.
    const content: Record<string, unknown> = {
      ...newContent,
      ...(newContent.msgtype === "m.text" && { body: `* ${newContent.body}` }),
      "m.new_content": newContent,
      "m.relates_to": { rel_type: "m.replace", event_id: options.targetEventId }
    };
    const sent = await intent.sendEvent(options.roomId, "m.room.message", content);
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
      name: media.fileName ?? fallbackFileName(media.mimeType),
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

    const sent = await intent.sendEvent(roomId, "m.room.message", content, options.transactionId);

    return { matrixEventId: sent.event_id };
  }

  public async sendReactionAsGhost(options: SendReactionAsGhostOptions): Promise<{ readonly matrixEventId: string }> {
    const content = {
      "m.relates_to": { rel_type: "m.annotation", event_id: options.targetEventId, key: options.emoji }
    };
    const sent = await this.#intents
      .getIntent(options.ghostMatrixUserId)
      .sendEvent(options.roomId, "m.reaction", content, options.transactionId);
    return { matrixEventId: sent.event_id };
  }

  public async redactEventAsGhost(options: RedactEventAsGhostOptions): Promise<void> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    if (intent.redactEvent === undefined) {
      throw new Error("Matrix AppService intent does not support event redaction");
    }
    await intent.redactEvent(options.roomId, options.eventId);
  }

  public async getEditsAsGhost(options: RedactEventAsGhostOptions): Promise<readonly string[]> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    const edits = (await intent.getEdits?.(options.roomId, options.eventId)) ?? [];
    return edits.filter(({ sender }) => sender === options.ghostMatrixUserId).map(({ event_id: eventId }) => eventId);
  }

  public async sendReadReceiptAsGhost(options: SendReadReceiptAsGhostOptions): Promise<void> {
    const intent = this.#intents.getIntent(options.ghostMatrixUserId);
    await intent.sendReadReceipt?.(options.roomId, options.eventId);
  }

  /**
   * Carry the ghost's display name in the room's own `m.room.member` state instead of the global
   * profile.
   *
   * One Threema identity maps to one Matrix ghost shared by every owner bridging that contact, but
   * each owner knows the contact under their own name (a saved contact vs. Threema's `~nickname`
   * fallback). The global profile can only hold one of them, so writing it per message made two
   * owners overwrite each other indefinitely, and Synapse fanned every overwrite out as a member
   * event into every room the ghost is in. Portals are strictly per owner, so the per-room name
   * lets each owner see their own without any arbitration between them.
   *
   * The global profile is still seeded once while empty, as the fallback clients use where no room
   * state applies (mention pills, invite previews) — but it is never overwritten afterwards.
   */
  public async ensureGhostProfile(ghostUserId: string, displayName: string, roomId?: string): Promise<void> {
    const intent = this.#intents.getIntent(ghostUserId);

    if (!this.#globalNameSeeded.has(ghostUserId)) {
      this.#globalNameSeeded.add(ghostUserId);
      const current = await intent.getProfileInfo?.().catch(() => undefined);
      if (current?.displayname === undefined || current.displayname === "") {
        await intent.setDisplayName?.(displayName).catch(() => {});
      }
    }

    if (roomId === undefined || intent.sendRoomState === undefined || intent.getRoomStateContent === undefined) {
      return;
    }

    const cacheKey = `${roomId}\0${ghostUserId}`;
    if (this.#knownGhostRoomDisplayNames.get(cacheKey) === displayName) return;

    const member = await intent.getRoomStateContent(roomId, "m.room.member", ghostUserId).catch(() => undefined);
    // Not joined yet (invited, or the room is new): the join event carries the profile name, and the
    // next message for this room corrects it. Writing a join here would race the auto-join instead.
    if (member?.["membership"] !== "join") return;

    if (member["displayname"] !== displayName) {
      // Spread the current content so avatar_url (and anything else already on the event) survives.
      await intent.sendRoomState(roomId, "m.room.member", ghostUserId, {
        ...member,
        membership: "join",
        displayname: displayName
      });
    }
    this.#knownGhostRoomDisplayNames.set(cacheKey, displayName);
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
    this.#joinOwnerInBackground(room.room_id, options.ownerMatrixUserId);
    return room.room_id;
  }

  public async addRoomToSpace(options: {
    readonly spaceRoomId: string;
    readonly childRoomId: string;
    readonly via: readonly string[];
  }): Promise<void> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.sendRoomState === undefined) return;

    // m.space.child lives in the space room, where the bot is the creator (PL 100). This alone is
    // enough for clients to nest the child under the space.
    await intent.sendRoomState(options.spaceRoomId, "m.space.child", options.childRoomId, {
      via: [...options.via]
    });

    // m.space.parent is the back-link, written *inside* the child room. The bot now holds PL 100
    // there (granted at portal creation, or back-filled for existing portals), so it can write it.
    // Ensure the bot is joined first (portals invite the bot; auto-join is async) — in its own
    // try/catch so a redundant-join hiccup never skips the parent write.
    try {
      await intent.join?.(options.childRoomId);
    } catch {
      // Already joined / transient — the parent write below still attempts.
    }
    // Best-effort, with one retry: a freshly back-filled power-level grant may not be visible to the
    // very next write, so retry once before giving up. A failure here must not undo the child wiring.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await intent.sendRoomState(options.childRoomId, "m.space.parent", options.spaceRoomId, {
          via: [...options.via],
          canonical: true
        });
        return;
      } catch {
        if (attempt === 0) await delay(750);
      }
    }
  }

  /**
   * Back-fill the bridge bot to PL 100 in a portal so it can write the m.space.parent back-link (#44).
   * Older portals were created with the bot at PL 0; the creator ghost (room admin) re-keys the levels.
   * Idempotent and best-effort.
   *
   * Skipped on room versions with privileged creators (v12+ / MSC4291): there the trusted_private_chat
   * preset makes every invitee — including the bot — an additional_creator with implicit infinite power,
   * so the bot is already supreme and MUST NOT appear in content.users (Synapse would reject the write).
   * On older versions the bot is a normal invitee that the preset already grants the creator's PL 100, so
   * this only does real work for legacy portals created before the bot was invited at creation.
   *
   * (A mautrix-style owner=50 demotion is not attempted: on v12 the owner is likewise an immutable
   * additional_creator, and on older versions the creator ghost sits at the owner's PL 100 and cannot
   * demote a same-level user. Strict owner least-privilege would require creating the owner as a normal
   * member — tracked as a #51 follow-up.)
   *
   * Returns true if the bot was given PL 100 or already had it.
   */
  public async ensureBotPowerInRoom(roomId: string, ghostMatrixUserId: string): Promise<boolean> {
    const ghostIntent = this.#intents.getIntent(ghostMatrixUserId);
    if (ghostIntent.getRoomStateContent === undefined || ghostIntent.sendRoomState === undefined) return false;

    if ((await this.#readCreators(ghostIntent, roomId)).arePrivileged) return false;

    const current = await ghostIntent.getRoomStateContent(roomId, "m.room.power_levels", "").catch(() => undefined);
    if (current === undefined) return false;

    const users = { ...((current["users"] as Record<string, number> | undefined) ?? {}) };
    if (users[this.#botMatrixUserId] === 100) return true; // already elevated — nothing to do

    users[this.#botMatrixUserId] = 100;
    return await ghostIntent.sendRoomState(roomId, "m.room.power_levels", "", { ...current, users }).then(
      () => true,
      () => false
    );
  }

  /**
   * Make the bot admin of an older portal (#44), acting only as a ghost that is joined and has the power
   * for it. The ghost named in the Threema conversation ID may be neither (#109): it is the group's
   * creator, who can be the login itself or have left, while the room was created by the ghost of
   * whoever sent the first bridged message. Returns whether the bot is admin afterwards.
   */
  public async elevateBotInRoom(roomId: string, isGhostUser: (matrixUserId: string) => boolean): Promise<boolean> {
    const botIntent = this.#intents.getIntent(this.#botMatrixUserId);
    try {
      // Accepts a pending invite: only a joined bot can read the room.
      await botIntent.join?.(roomId);
    } catch {
      return false;
    }
    const creators = await this.#readCreators(botIntent, roomId);
    if (creators.arePrivileged && creators.additional.includes(this.#botMatrixUserId)) return true;

    const levels = (await botIntent.getRoomStateContent?.(roomId, "m.room.power_levels", "").catch(() => undefined)) as
      PowerLevels | undefined;
    if (levels === undefined) return false;
    const powerOf = (userId: string): number => levels.users?.[userId] ?? levels.users_default ?? 0;
    if (powerOf(this.#botMatrixUserId) >= 100) return true;
    if (creators.arePrivileged) return false; // v12+ rooms are never changed

    // Nobody can grant more power than they have.
    const required = Math.max(100, levels.events?.["m.room.power_levels"] ?? levels.state_default ?? 50);
    const members = await this.getJoinedMembers(roomId);
    const ghost = members.find((userId) => isGhostUser(userId) && powerOf(userId) >= required);
    if (ghost === undefined) return false;
    return await this.ensureBotPowerInRoom(roomId, ghost);
  }

  async #readCreators(
    intent: MatrixAppServiceIntent,
    roomId: string
  ): Promise<{ readonly arePrivileged: boolean; readonly additional: readonly unknown[] }> {
    const createContent = await intent.getRoomStateContent?.(roomId, "m.room.create", "").catch(() => undefined);
    const roomVersion = createContent?.["room_version"];
    const additional = createContent?.["additional_creators"];
    return {
      arePrivileged: hasPrivilegedCreator(typeof roomVersion === "string" ? roomVersion : "1"),
      additional: Array.isArray(additional) ? additional : []
    };
  }

  /**
   * Re-invite the portal owner when they have left the room and new activity arrives (#51). Matches
   * mautrix: the durable portal↔room mapping is kept and the owner is pulled back into the existing room
   * (history intact) rather than provisioning a new one. The inviter is the creator ghost (always has
   * invite power). Throttled per room and best-effort so it never blocks message delivery.
   */
  public async ensureOwnerInvited(
    roomId: string,
    inviterGhostMatrixUserId: string,
    ownerMatrixUserId: string
  ): Promise<void> {
    const now = Date.now();
    const last = this.#ownerInviteCheckedAt.get(roomId);
    if (last !== undefined && now - last < OWNER_INVITE_CHECK_THROTTLE_MS) return;
    this.#ownerInviteCheckedAt.set(roomId, now);

    const ghostIntent = this.#intents.getIntent(inviterGhostMatrixUserId);
    if (ghostIntent.getRoomMembership === undefined || ghostIntent.invite === undefined) return;

    const membership = await ghostIntent.getRoomMembership(roomId, ownerMatrixUserId).catch(() => undefined);
    if (membership === "join" || membership === "invite") return;

    // Double puppeting (#26): prefer joining the owner directly — this also lazily adopts
    // portals/spaces created before double puppeting was enabled, bounded by the throttle above.
    // Fall back to the existing ghost invite when disabled or the join attempt fails.
    if (this.#doublePuppet !== undefined && this.#doublePuppet.isEnabled()) {
      const joined = await this.#doublePuppet.joinRoomAsOwner(ownerMatrixUserId, roomId).catch(() => false);
      if (joined) return;
    }

    await ghostIntent.invite(roomId, ownerMatrixUserId).catch(() => {});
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

  // --- Management room (#43) ---

  /**
   * Create an UNENCRYPTED management room owned by the bot (creator → PL 100) and invite the owner.
   * The bridge has no E2EE yet (#26), so the management room must never carry m.room.encryption —
   * we simply never request it. A homeserver can still add it to all new rooms, see {@link encryptsNewRooms}.
   */
  public async createManagementRoom(options: {
    readonly name: string;
    readonly ownerMatrixUserId: string;
  }): Promise<string> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.createRoom === undefined) {
      throw new Error("Matrix AppService intent does not support room creation");
    }
    const room = await intent.createRoom({
      invite: [options.ownerMatrixUserId],
      is_direct: true,
      preset: "trusted_private_chat",
      name: options.name
    });
    return room.room_id;
  }

  /**
   * True if the room carries an m.room.encryption state event (i.e. the bot cannot operate in it). Fails if the
   * homeserver does not answer.
   */
  public async isRoomEncrypted(roomId: string): Promise<boolean> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.getRoomStateContent === undefined) return false;
    const content = await intent.getRoomStateContent(roomId, "m.room.encryption", "");
    return content !== undefined;
  }

  /**
   * A stored management room is reusable only if it is unencrypted, the bot is joined, and the owner
   * is still joined or invited. Otherwise the caller provisions a fresh one.
   */
  public async isManagementRoomUsable(
    roomId: string,
    ownerMatrixUserId: string,
    evenIfEncrypted = false
  ): Promise<boolean> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    // Fails if the homeserver is away, so that the caller does not replace a good room.
    const botMembership = await intent.getRoomMembership?.(roomId, this.#botMatrixUserId);
    if (botMembership !== "join") return false;
    const ownerMembership = await intent.getRoomMembership?.(roomId, ownerMatrixUserId);
    if (ownerMembership !== "join" && ownerMembership !== "invite") return false;
    return evenIfEncrypted || !(await this.isRoomEncrypted(roomId));
  }

  /** Asks with an empty room, as the homeserver tells it nowhere, and has no way to leave a room out of that. */
  public async encryptsNewRooms(): Promise<boolean> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    if (intent.createRoom === undefined || intent.getRoomStateContent === undefined) return false;
    const name = "Threema Bridge: check for encryption";
    const { room_id: roomId } = await intent.createRoom({ invite: [], preset: "trusted_private_chat", name });
    try {
      return (await intent.getRoomStateContent(roomId, "m.room.encryption", "")) !== undefined;
    } finally {
      await this.leaveRoom(roomId).catch(() => {});
    }
  }

  /** Bot leaves a room (e.g. to decline/abandon an encrypted room it cannot operate in). */
  public async leaveRoom(roomId: string): Promise<void> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    await intent.leave?.(roomId);
  }

  /** Bot joins a room it was invited to (AppService direct join). */
  public async joinRoom(roomId: string): Promise<void> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    await intent.join?.(roomId);
  }

  /** User IDs currently joined to a room (used to discover the owner of an existing room). */
  public async getJoinedMembers(roomId: string): Promise<readonly string[]> {
    const intent = this.#intents.getIntent(this.#botMatrixUserId);
    return (await intent.getJoinedMembers?.(roomId).catch(() => [])) ?? [];
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Strip the Matrix rich-reply plain-text fallback: the leading block of "> …" quote lines and the
 * blank line that separates it from the real reply. No fallback present → returned unchanged.
 */
export function stripReplyFallback(body: string): string {
  if (!body.startsWith("> ")) return body;
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith("> ")) i++;
  if (i < lines.length && lines[i] === "") i++; // drop the separating blank line
  return lines.slice(i).join("\n");
}

function canBeCommand({ msgtype, relatesTo }: MatrixAppServiceMessageEvent["content"]): boolean {
  return msgtype === "m.text" && relatesTo?.rel_type !== "m.replace";
}

/** Strip the `* ` prefix Matrix clients prepend to an edit's plain-text fallback body. */
function stripEditFallback(body: string | undefined): string | undefined {
  if (typeof body !== "string") return undefined;
  return body.startsWith("* ") ? body.slice(2) : body;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function detectImageMimeType(bytes: Uint8Array): "image/jpeg" | "image/png" {
  return bytes[0] === 0x89 && bytes[1] === 0x50 ? "image/png" : "image/jpeg";
}

function fallbackFileName(mimeType: string): string {
  return `threema-media.${mimeType.split("/")[1] ?? "bin"}`;
}

/**
 * The content of a bridged media event with another caption, none if it is empty. m.new_content replaces
 * the original content entirely, so it has to repeat the media.
 */
function withCaption(
  original: MatrixEventContent | undefined,
  caption: string,
  fileName: string | undefined
): { readonly msgtype: string; readonly body: string; readonly filename?: string } {
  const { msgtype, body, url, info } = original ?? {};
  if (typeof msgtype !== "string" || typeof body !== "string") {
    throw new MessageNotReadableError("Cannot edit the caption: the original Matrix event has no readable content");
  }
  if (typeof url !== "string") {
    // The media itself was never bridged: the backfill sent its notice with the caption as text.
    const notice = /^\[Media unavailable: .*\]/.exec(body)?.[0];
    return { msgtype, body: [notice, caption].filter(Boolean).join("\n") };
  }
  const mimeType = (info as { readonly mimetype?: string } | undefined)?.mimetype ?? "";
  const name = fileName ?? fallbackFileName(mimeType);
  const media = { msgtype, url, info };
  return caption === "" ? { ...media, body: name } : { ...media, body: caption, filename: name };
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
