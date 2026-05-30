import {
  createGhostMatrixUserId,
  type RemoteUser,
  type RemoteUserStore,
  type UpsertRemoteUserInput
} from "./remote-users.js";
import { optionalString, requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

interface RemoteUserRow extends SqlRow {
  readonly owner_matrix_user_id: string;
  readonly login_id: string;
  readonly threema_identity: string;
  readonly matrix_user_id: string;
  readonly display_name: string | null;
  readonly avatar_hash: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export class SqlRemoteUserStore implements RemoteUserStore {
  readonly #executor: SqlExecutor;
  readonly #homeserverDomain: string;
  readonly #now: () => Date;

  public constructor(options: {
    readonly executor: SqlExecutor;
    readonly homeserverDomain: string;
    readonly now?: () => Date;
  }) {
    this.#executor = options.executor;
    this.#homeserverDomain = options.homeserverDomain;
    this.#now = options.now ?? (() => new Date());
  }

  public async getRemoteUser(
    ownerMatrixUserId: string,
    loginId: string,
    threemaIdentity: string
  ): Promise<RemoteUser | undefined> {
    const row = await this.#executor.get<RemoteUserRow>(
      `SELECT owner_matrix_user_id, login_id, threema_identity, matrix_user_id,
              display_name, avatar_hash, created_at, updated_at
       FROM remote_users
       WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_identity = ?`,
      [ownerMatrixUserId, loginId, threemaIdentity]
    );
    return row === undefined ? undefined : remoteUserFromRow(row);
  }

  public async upsertRemoteUser(input: UpsertRemoteUserInput): Promise<RemoteUser> {
    const existing = await this.getRemoteUser(input.ownerMatrixUserId, input.loginId, input.threemaIdentity);
    const timestamp = this.#now();
    const remoteUser: RemoteUser = {
      ownerMatrixUserId: input.ownerMatrixUserId,
      loginId: input.loginId,
      threemaIdentity: input.threemaIdentity,
      matrixUserId:
        input.matrixUserId ?? existing?.matrixUserId ??
        createGhostMatrixUserId(input.loginId, input.threemaIdentity, this.#homeserverDomain),
      displayName: input.displayName ?? existing?.displayName,
      avatarHash: input.avatarHash ?? existing?.avatarHash,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    };

    if (existing === undefined) {
      await this.#executor.run(
        `INSERT INTO remote_users
         (owner_matrix_user_id, login_id, threema_identity, matrix_user_id,
          display_name, avatar_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          remoteUser.ownerMatrixUserId,
          remoteUser.loginId,
          remoteUser.threemaIdentity,
          remoteUser.matrixUserId,
          remoteUser.displayName ?? null,
          remoteUser.avatarHash ?? null,
          toIsoTimestamp(remoteUser.createdAt),
          toIsoTimestamp(remoteUser.updatedAt)
        ]
      );
      return remoteUser;
    }

    await this.#executor.run(
      `UPDATE remote_users
       SET matrix_user_id = ?, display_name = ?, avatar_hash = ?, updated_at = ?
       WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_identity = ?`,
      [
        remoteUser.matrixUserId,
        remoteUser.displayName ?? null,
        remoteUser.avatarHash ?? null,
        toIsoTimestamp(remoteUser.updatedAt),
        remoteUser.ownerMatrixUserId,
        remoteUser.loginId,
        remoteUser.threemaIdentity
      ]
    );
    return remoteUser;
  }
}

function remoteUserFromRow(row: RemoteUserRow): RemoteUser {
  return {
    ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
    loginId: requireString(row, "login_id"),
    threemaIdentity: requireString(row, "threema_identity"),
    matrixUserId: requireString(row, "matrix_user_id"),
    displayName: optionalString(row, "display_name"),
    avatarHash: optionalString(row, "avatar_hash"),
    createdAt: requireDate(row, "created_at"),
    updatedAt: requireDate(row, "updated_at")
  };
}
