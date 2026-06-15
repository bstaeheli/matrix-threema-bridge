import type { UserLogin, UserLoginStore } from "../storage/user-logins.js";
import { BOT_AVATAR_PNG } from "../botProfile.js";

export interface SpaceRoomService {
  ensureSpaceRoom(o: { name: string; ownerMatrixUserId: string }): Promise<string>;
  addRoomToSpace(o: { spaceRoomId: string; childRoomId: string; via: readonly string[] }): Promise<void>;
  setSpaceAvatar(spaceRoomId: string, avatarBytes: Uint8Array, contentSha256?: string): Promise<void>;
}

export class SpaceManager {
  readonly #logins: UserLoginStore;
  readonly #rooms: SpaceRoomService;
  readonly #homeserverDomain: string;
  readonly #enabled: boolean;
  readonly #nameTemplate: string;

  /** In-progress ensure promises per loginId — de-dupes concurrent space creation. */
  readonly #ensuring = new Map<string, Promise<string | undefined>>();
  /** In-memory cache: loginId → spaceRoomId. */
  readonly #spaceRoomByLogin = new Map<string, string>();
  /** loginId → set of portal room IDs already filed under the space. */
  readonly #wiredPortals = new Map<string, Set<string>>();

  public constructor(options: {
    readonly logins: UserLoginStore;
    readonly rooms: SpaceRoomService;
    readonly homeserverDomain: string;
    readonly enabled: boolean;
    readonly nameTemplate: string;
  }) {
    this.#logins = options.logins;
    this.#rooms = options.rooms;
    this.#homeserverDomain = options.homeserverDomain;
    this.#enabled = options.enabled;
    this.#nameTemplate = options.nameTemplate;
  }

  public async ensurePortalInSpace(options: {
    readonly ownerMatrixUserId: string;
    readonly loginId: string;
    readonly portalRoomId: string;
  }): Promise<void> {
    if (!this.#enabled) return;

    const spaceRoomId = await this.#ensureSpace(options.loginId, options.ownerMatrixUserId);
    if (spaceRoomId === undefined) return;

    // Optimistic dedup — set before the await to prevent concurrent duplicates.
    const wired = this.#wiredPortals.get(options.loginId) ?? new Set<string>();
    if (wired.has(options.portalRoomId)) return;
    wired.add(options.portalRoomId);
    this.#wiredPortals.set(options.loginId, wired);

    await this.#rooms.addRoomToSpace({
      spaceRoomId,
      childRoomId: options.portalRoomId,
      via: [this.#homeserverDomain]
    });
  }

  /**
   * File this login's bridge-provisioned management room (#43) under its personal space, the same
   * way portals are filed (#44). No-op when spaces are disabled, the space cannot be ensured, or the
   * login has no management room yet. Idempotent — dedups against the per-login wired-room set.
   */
  public async ensureManagementRoomInSpace(options: {
    readonly ownerMatrixUserId: string;
    readonly loginId: string;
  }): Promise<void> {
    if (!this.#enabled) return;

    const spaceRoomId = await this.#ensureSpace(options.loginId, options.ownerMatrixUserId);
    if (spaceRoomId === undefined) return;

    const login = await this.#logins.getUserLogin(options.loginId);
    const managementRoomId = login?.managementRoomId;
    if (managementRoomId === undefined) return;

    const wired = this.#wiredPortals.get(options.loginId) ?? new Set<string>();
    if (wired.has(managementRoomId)) return;
    wired.add(managementRoomId);
    this.#wiredPortals.set(options.loginId, wired);

    await this.#rooms.addRoomToSpace({
      spaceRoomId,
      childRoomId: managementRoomId,
      via: [this.#homeserverDomain]
    });
  }

  async #ensureSpace(loginId: string, ownerMatrixUserId: string): Promise<string | undefined> {
    const cached = this.#spaceRoomByLogin.get(loginId);
    if (cached !== undefined) return cached;

    const inflight = this.#ensuring.get(loginId);
    if (inflight !== undefined) return await inflight;

    const promise = (async (): Promise<string | undefined> => {
      const login = await this.#logins.getUserLogin(loginId);
      if (login === undefined) return undefined;

      if (login.spaceRoomId !== undefined) {
        this.#spaceRoomByLogin.set(loginId, login.spaceRoomId);
        return login.spaceRoomId;
      }

      const id = await this.#rooms.ensureSpaceRoom({
        name: this.#spaceName(login),
        ownerMatrixUserId
      });

      await this.#logins.setSpaceRoomId(loginId, id);
      void this.#rooms.setSpaceAvatar(id, BOT_AVATAR_PNG).catch(() => {});

      this.#spaceRoomByLogin.set(loginId, id);
      return id;
    })().finally(() => {
      this.#ensuring.delete(loginId);
    });

    this.#ensuring.set(loginId, promise);
    return await promise;
  }

  #spaceName(login: UserLogin): string {
    if (typeof login.ownThreemaIdentity === "string" && login.ownThreemaIdentity.length > 0) {
      return this.#nameTemplate.replace("{{identity}}", login.ownThreemaIdentity);
    }
    return (
      this.#nameTemplate
        .replace(/\s*\(\{\{identity\}\}\)/g, "")
        .replace(/\{\{identity\}\}/g, "")
        .trim() || "Threema"
    );
  }
}
