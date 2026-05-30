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
      matrixUserId: input.matrixUserId ?? createGhostMatrixUserId(input.loginId, input.threemaIdentity, this.#homeserverDomain),
      displayName: input.displayName ?? existing?.displayName,
      avatarHash: input.avatarHash ?? existing?.avatarHash,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    };
    this.#remoteUsers.set(key, remoteUser);
    return remoteUser;
  }
}

export function createGhostMatrixUserId(loginId: string, threemaIdentity: string, homeserverDomain: string): string {
  return `@threema_${sanitizeLocalpart(loginId)}_${sanitizeLocalpart(threemaIdentity)}:${homeserverDomain}`;
}

function remoteUserKey(ownerMatrixUserId: string, loginId: string, threemaIdentity: string): string {
  return `${ownerMatrixUserId}\0${loginId}\0${threemaIdentity}`;
}

function sanitizeLocalpart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._=-]/g, "_");
}
