import type { Logger } from "pino";
import { toError } from "../userMessage.js";
import type { UserLoginStore } from "../storage/user-logins.js";
import type { ManagementMessenger } from "../management/ManagementCommandHandler.js";

/**
 * The room operations the management-room provisioning needs. Implemented structurally by
 * {@link MatrixAppServiceRoomService} — all operations run as the bridge bot.
 */
export interface ManagementRoomService {
  createManagementRoom(options: { readonly name: string; readonly ownerMatrixUserId: string }): Promise<string>;
  isManagementRoomUsable(roomId: string, ownerMatrixUserId: string, evenIfEncrypted?: boolean): Promise<boolean>;
  isRoomEncrypted(roomId: string): Promise<boolean>;
  /** True if the homeserver encrypts all new rooms by itself. Fails if that cannot be found out. */
  encryptsNewRooms(): Promise<boolean>;
  leaveRoom(roomId: string): Promise<void>;
  joinRoom(roomId: string): Promise<void>;
  getJoinedMembers(roomId: string): Promise<readonly string[]>;
}

export interface ManagementRoomManagerOptions {
  readonly logins: UserLoginStore;
  readonly rooms: ManagementRoomService;
  readonly messenger: ManagementMessenger;
  /** Resolve (creating if needed) the default login id for an owner — wired to the session manager. */
  readonly resolveDefaultLoginId: (ownerMatrixUserId: string) => Promise<string>;
  readonly roomName: string;
  readonly welcomeText: string;
  readonly logger?: Pick<Logger, "warn">;
  /** Called after a management room is created/adopted so it can be filed into the personal space (#44). */
  readonly onManagementRoomReady?: (options: {
    readonly ownerMatrixUserId: string;
    readonly loginId: string;
  }) => Promise<void>;
}

/**
 * Provisions and tracks the bridge-owned, UNENCRYPTED management room per login (#43).
 *
 * Clients (Element, FluffyChat) encrypt DMs by default, and the bridge has no E2EE yet (#26), so a
 * user who simply DMs the bot lands in an encrypted room the bot can never read. To unblock that,
 * the bridge provisions its own unencrypted management room and invites the owner; the owner just
 * accepts. The room id is persisted on the login so it is reused (and re-filed into the personal
 * space) across restarts instead of being recreated.
 */
export class ManagementRoomManager {
  readonly #logins: UserLoginStore;
  readonly #rooms: ManagementRoomService;
  readonly #messenger: ManagementMessenger;
  readonly #resolveDefaultLoginId: (ownerMatrixUserId: string) => Promise<string>;
  readonly #roomName: string;
  readonly #welcomeText: string;
  readonly #logger: ManagementRoomManagerOptions["logger"];
  readonly #onManagementRoomReady:
    ((options: { readonly ownerMatrixUserId: string; readonly loginId: string }) => Promise<void>) | undefined;

  /** In-progress ensure promises per loginId — de-dupes concurrent provisioning. */
  readonly #ensuring = new Map<string, Promise<string>>();
  /** Kept only while it is being checked, or if it is true. */
  #newRoomsAreEncrypted: Promise<boolean> | undefined;

  public constructor(options: ManagementRoomManagerOptions) {
    this.#logins = options.logins;
    this.#rooms = options.rooms;
    this.#messenger = options.messenger;
    this.#resolveDefaultLoginId = options.resolveDefaultLoginId;
    this.#roomName = options.roomName;
    this.#welcomeText = options.welcomeText;
    this.#logger = options.logger;
    this.#onManagementRoomReady = options.onManagementRoomReady;
  }

  /**
   * Ensure the owner has a usable (unencrypted, bot-joined, owner-present) management room, creating
   * and persisting one if necessary, and return its room id. Idempotent and concurrency-safe.
   */
  public async ensureManagementRoom(options: {
    readonly ownerMatrixUserId: string;
    readonly loginId?: string;
  }): Promise<string> {
    const loginId = options.loginId ?? (await this.#resolveDefaultLoginId(options.ownerMatrixUserId));

    const inflight = this.#ensuring.get(loginId);
    if (inflight !== undefined) return await inflight;

    const promise = this.#ensure(loginId, options.ownerMatrixUserId).finally(() => {
      this.#ensuring.delete(loginId);
    });
    this.#ensuring.set(loginId, promise);
    return await promise;
  }

  async #ensure(loginId: string, ownerMatrixUserId: string): Promise<string> {
    const login = await this.#logins.getUserLogin(loginId);
    const existing = login?.managementRoomId;
    if (existing !== undefined && (await this.#isUsable(existing, ownerMatrixUserId))) {
      // Reused across restarts — re-file into the space (idempotent) so the link survives.
      await this.#fileInSpace(ownerMatrixUserId, loginId);
      return existing;
    }

    const roomId = await this.#rooms.createManagementRoom({ name: this.#roomName, ownerMatrixUserId });
    await this.#logins.setManagementRoomId(loginId, roomId);
    await this.#messenger.sendNotice(roomId, this.#welcomeText).catch(() => {});
    if ((await this.#rooms.isRoomEncrypted(roomId).catch(() => false)) && (await this.encryptsNewRooms())) {
      const notice =
        "Your homeserver encrypts all new rooms by itself, also this one. So the bridge cannot read what you write " +
        "here, and commands do not work. Please tell the administrator of your homeserver to turn this off and then " +
        "to restart the bridge.";
      await this.#messenger.sendNotice(roomId, notice).catch(() => {});
    }
    await this.#fileInSpace(ownerMatrixUserId, loginId);
    return roomId;
  }

  /** The bot can still write in an encrypted room. So keep it if the next one would be encrypted too. */
  async #isUsable(roomId: string, ownerMatrixUserId: string): Promise<boolean> {
    return (
      (await this.#rooms.isManagementRoomUsable(roomId, ownerMatrixUserId)) ||
      ((await this.#rooms.isManagementRoomUsable(roomId, ownerMatrixUserId, true)) && (await this.encryptsNewRooms()))
    );
  }

  async #fileInSpace(ownerMatrixUserId: string, loginId: string): Promise<void> {
    await this.#onManagementRoomReady?.({ ownerMatrixUserId, loginId }).catch(() => {});
  }

  /**
   * Adopt an unencrypted room the owner invited the bot into as their management room (mautrix
   * behaviour: the DM you start with the bot becomes the management room). Records the id and sends
   * the welcome only when it is a new room, so a re-invite does not spam the welcome.
   */
  public async adoptManagementRoom(options: {
    readonly ownerMatrixUserId: string;
    readonly roomId: string;
    readonly loginId?: string;
  }): Promise<void> {
    const loginId = options.loginId ?? (await this.#resolveDefaultLoginId(options.ownerMatrixUserId));
    const login = await this.#logins.getUserLogin(loginId);
    if (login?.managementRoomId === options.roomId) return;

    await this.#logins.setManagementRoomId(loginId, options.roomId);
    await this.#messenger.sendNotice(options.roomId, this.#welcomeText).catch(() => {});
    await this.#fileInSpace(options.ownerMatrixUserId, loginId);
  }

  /**
   * True for the stored management room of the user. If none is stored (before the first adoption, or after
   * an unpair deleted the login), a room with nobody but the user and the bot counts.
   */
  public async isManagementRoom(roomId: string, matrixUserId: string, botUserId: string): Promise<boolean> {
    const logins = await this.#logins.listUserLogins(matrixUserId);
    const stored = logins.flatMap(({ managementRoomId }) => managementRoomId ?? []);
    if (stored.length > 0) return stored.includes(roomId);
    const members = await this.#rooms.getJoinedMembers(roomId);
    return members.length === 2 && members.includes(matrixUserId) && members.includes(botUserId);
  }

  /**
   * Whether the homeserver encrypts all new rooms by itself; false if that cannot be found out. Only one check at a
   * time, as its room is encrypted too.
   */
  public async encryptsNewRooms(): Promise<boolean> {
    this.#newRoomsAreEncrypted ??= this.#checkNewRooms();
    const encrypted = await this.#newRoomsAreEncrypted;
    if (!encrypted) this.#newRoomsAreEncrypted = undefined;
    return encrypted;
  }

  async #checkNewRooms(): Promise<boolean> {
    try {
      if (!(await this.#rooms.encryptsNewRooms())) return false;
    } catch (err) {
      this.#logger?.warn({ err: toError(err) }, "Could not find out whether the homeserver encrypts new rooms");
      return false;
    }
    this.#logger?.warn(
      {},
      "The homeserver encrypts all new rooms, so nobody can write to Threema there. Turn this off (in Synapse: " +
        "encryption_enabled_by_default_for_room_type) and restart the bridge."
    );
    return true;
  }

  // --- Thin pass-throughs so callers only depend on the manager, not the room service. ---

  public async joinRoom(roomId: string): Promise<void> {
    await this.#rooms.joinRoom(roomId);
  }

  public async leaveRoom(roomId: string): Promise<void> {
    await this.#rooms.leaveRoom(roomId);
  }

  public async isRoomEncrypted(roomId: string): Promise<boolean> {
    return await this.#rooms.isRoomEncrypted(roomId);
  }

  public async getJoinedMembers(roomId: string): Promise<readonly string[]> {
    return await this.#rooms.getJoinedMembers(roomId);
  }
}
