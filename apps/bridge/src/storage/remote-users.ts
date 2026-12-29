export interface RemoteUser {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaIdentity: string;
  readonly matrixUserId: string;
  readonly displayName?: string;
  readonly avatarHash?: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UpsertRemoteUserInput {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaIdentity: string;
  readonly matrixUserId?: string;
  readonly displayName?: string;
  readonly avatarHash?: string;
}

export interface RemoteUserStore {
  getRemoteUser(ownerMatrixUserId: string, loginId: string, threemaIdentity: string): Promise<RemoteUser | undefined>;
  upsertRemoteUser(input: UpsertRemoteUserInput): Promise<RemoteUser>;
}

export class InMemoryRemoteUserStore implements RemoteUserStore {
  readonly #now: () => Date;
  readonly #homeserverDomain: string;
  readonly #remoteUsers = new Map<string, RemoteUser>();

  public constructor(options: { readonly homeserverDomain: string; readonly now?: () => Date }) {
    this.#homeserverDomain = options.homeserverDomain;
    this.#now = options.now ?? (() => new Date());
  }

  public async getRemoteUser(
    ownerMatrixUserId: string,
    loginId: string,
    threemaIdentity: string
  ): Promise<RemoteUser | undefined> {
    return this.#remoteUsers.get(remoteUserKey(ownerMatrixUserId, loginId, threemaIdentity));
  }

  public async upsertRemoteUser(input: UpsertRemoteUserInput): Promise<RemoteUser> {
    const key = remoteUserKey(input.ownerMatrixUserId, input.loginId, input.threemaIdentity);
    const existing = this.#remoteUsers.get(key);
    const timestamp = this.#now();
    const remoteUser: RemoteUser = {
      ownerMatrixUserId: input.ownerMatrixUserId,
      loginId: input.loginId,
      threemaIdentity: input.threemaIdentity,
      matrixUserId: input.matrixUserId ?? createGhostMatrixUserId(input.threemaIdentity, this.#homeserverDomain),
      displayName: input.displayName ?? existing?.displayName,
      avatarHash: input.avatarHash ?? existing?.avatarHash,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    };
    this.#remoteUsers.set(key, remoteUser);
    return remoteUser;
  }
}

export function createGhostMatrixUserId(threemaIdentity: string, homeserverDomain: string): string {
  return `@threema_${sanitizeLocalpart(threemaIdentity)}:${homeserverDomain}`;
}

/**
 * Derive the Matrix ghost user id of the portal "owner" ghost from a stored threema_conversation_id
 * (`contact-<ID>` → that contact; `group-<CREATOR>-<suffix>` → the group creator). A group's creator
 * ghost is not always in the portal room or its admin: the login itself may have created the group, and
 * the room is created by the ghost of the first bridged sender. Returns undefined for unrecognised ids.
 */
export function ghostUserIdForConversation(
  threemaConversationId: string,
  homeserverDomain: string
): string | undefined {
  if (threemaConversationId.startsWith("contact-")) {
    return createGhostMatrixUserId(threemaConversationId.slice("contact-".length), homeserverDomain);
  }
  if (threemaConversationId.startsWith("group-")) {
    const creatorIdentity = threemaConversationId.slice("group-".length).split("-", 1)[0];
    return creatorIdentity === undefined || creatorIdentity === ""
      ? undefined
      : createGhostMatrixUserId(creatorIdentity, homeserverDomain);
  }
  return undefined;
}

function remoteUserKey(ownerMatrixUserId: string, loginId: string, threemaIdentity: string): string {
  return `${ownerMatrixUserId}\0${loginId}\0${threemaIdentity}`;
}

function sanitizeLocalpart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._=-]/g, "_");
}
