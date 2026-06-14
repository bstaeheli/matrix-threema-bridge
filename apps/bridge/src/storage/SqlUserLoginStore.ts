import { createProfileResolver, type ProfileResolver } from "./profile-paths.js";
import { optionalString, requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";
import {
  createLoginId,
  type CreateUserLoginInput,
  DuplicateUserLoginError,
  type UserLogin,
  UserLoginNotFoundError,
  type UserLoginStatus,
  type UserLoginStore
} from "./user-logins.js";

interface UserLoginRow extends SqlRow {
  readonly login_id: string;
  readonly owner_matrix_user_id: string;
  readonly status: string;
  readonly profile_dir: string;
  readonly own_threema_identity: string | null;
  readonly space_room_id: string | null;
  readonly management_room_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const USER_LOGIN_COLUMNS =
  "login_id, owner_matrix_user_id, status, profile_dir, own_threema_identity, space_room_id, management_room_id, created_at, updated_at";

export class SqlUserLoginStore implements UserLoginStore {
  readonly #executor: SqlExecutor;
  readonly #profileResolver: ProfileResolver;
  readonly #now: () => Date;

  public constructor(options: {
    readonly executor: SqlExecutor;
    readonly profileRoot: string;
    readonly now?: () => Date;
  }) {
    this.#executor = options.executor;
    this.#profileResolver = createProfileResolver(options.profileRoot);
    this.#now = options.now ?? (() => new Date());
  }

  public async getUserLogin(loginId: string): Promise<UserLogin | undefined> {
    const row = await this.#executor.get<UserLoginRow>(
      `SELECT ${USER_LOGIN_COLUMNS}
       FROM user_logins
       WHERE login_id = ?`,
      [loginId]
    );
    return row === undefined ? undefined : userLoginFromRow(row);
  }

  public async getDefaultLogin(ownerMatrixUserId: string): Promise<UserLogin | undefined> {
    const row = await this.#executor.get<UserLoginRow>(
      `SELECT ${USER_LOGIN_COLUMNS}
       FROM user_logins
       WHERE owner_matrix_user_id = ?
       ORDER BY created_at ASC, login_id ASC
       LIMIT 1`,
      [ownerMatrixUserId]
    );
    return row === undefined ? undefined : userLoginFromRow(row);
  }

  public async listUserLogins(ownerMatrixUserId?: string): Promise<readonly UserLogin[]> {
    const rows =
      ownerMatrixUserId === undefined
        ? await this.#executor.all<UserLoginRow>(
            `SELECT ${USER_LOGIN_COLUMNS}
             FROM user_logins
             ORDER BY created_at ASC, login_id ASC`
          )
        : await this.#executor.all<UserLoginRow>(
            `SELECT ${USER_LOGIN_COLUMNS}
             FROM user_logins
             WHERE owner_matrix_user_id = ?
             ORDER BY created_at ASC, login_id ASC`,
            [ownerMatrixUserId]
          );

    return rows.map(userLoginFromRow);
  }

  public async createUserLogin(input: CreateUserLoginInput): Promise<UserLogin> {
    const loginId = input.loginId ?? createLoginId(input.ownerMatrixUserId);
    if ((await this.getUserLogin(loginId)) !== undefined) {
      throw new DuplicateUserLoginError(loginId);
    }

    const timestamp = this.#now();
    const login: UserLogin = {
      loginId,
      ownerMatrixUserId: input.ownerMatrixUserId,
      status: "created",
      profileDir: this.#profileResolver.resolve(loginId),
      createdAt: timestamp,
      updatedAt: timestamp
    };
    await this.#executor.run(
      `INSERT INTO user_logins
       (login_id, owner_matrix_user_id, status, profile_dir, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        login.loginId,
        login.ownerMatrixUserId,
        login.status,
        login.profileDir,
        toIsoTimestamp(login.createdAt),
        toIsoTimestamp(login.updatedAt)
      ]
    );
    return login;
  }

  public async updateUserLoginStatus(loginId: string, status: UserLoginStatus): Promise<UserLogin> {
    const existingLogin = await this.getUserLogin(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedAt = this.#now();
    await this.#executor.run(
      `UPDATE user_logins
       SET status = ?, updated_at = ?
       WHERE login_id = ?`,
      [status, toIsoTimestamp(updatedAt), loginId]
    );
    return { ...existingLogin, status, updatedAt };
  }

  public async setOwnThreemaIdentity(loginId: string, ownThreemaIdentity: string): Promise<UserLogin> {
    const existingLogin = await this.getUserLogin(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedAt = this.#now();
    await this.#executor.run(
      `UPDATE user_logins
       SET own_threema_identity = ?, updated_at = ?
       WHERE login_id = ?`,
      [ownThreemaIdentity, toIsoTimestamp(updatedAt), loginId]
    );
    return { ...existingLogin, ownThreemaIdentity, updatedAt };
  }

  public async setSpaceRoomId(loginId: string, spaceRoomId: string): Promise<UserLogin> {
    const existingLogin = await this.getUserLogin(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedAt = this.#now();
    await this.#executor.run(
      `UPDATE user_logins
       SET space_room_id = ?, updated_at = ?
       WHERE login_id = ?`,
      [spaceRoomId, toIsoTimestamp(updatedAt), loginId]
    );
    return { ...existingLogin, spaceRoomId, updatedAt };
  }

  public async setManagementRoomId(loginId: string, managementRoomId: string): Promise<UserLogin> {
    const existingLogin = await this.getUserLogin(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedAt = this.#now();
    await this.#executor.run(
      `UPDATE user_logins
       SET management_room_id = ?, updated_at = ?
       WHERE login_id = ?`,
      [managementRoomId, toIsoTimestamp(updatedAt), loginId]
    );
    return { ...existingLogin, managementRoomId, updatedAt };
  }

  public async deleteUserLogin(loginId: string): Promise<boolean> {
    const existing = await this.getUserLogin(loginId);
    if (existing === undefined) {
      return false;
    }
    await this.#executor.run(`DELETE FROM user_logins WHERE login_id = ?`, [loginId]);
    return true;
  }
}

function userLoginFromRow(row: UserLoginRow): UserLogin {
  return {
    loginId: requireString(row, "login_id"),
    ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
    status: parseUserLoginStatus(requireString(row, "status")),
    profileDir: requireString(row, "profile_dir"),
    ownThreemaIdentity: optionalString(row, "own_threema_identity"),
    spaceRoomId: optionalString(row, "space_room_id"),
    managementRoomId: optionalString(row, "management_room_id"),
    createdAt: requireDate(row, "created_at"),
    updatedAt: requireDate(row, "updated_at")
  };
}

function parseUserLoginStatus(value: string): UserLoginStatus {
  if (value === "created" || value === "pairing" || value === "paired" || value === "disabled" || value === "error") {
    return value;
  }
  throw new TypeError(`Unknown user login status in database: ${value}`);
}
