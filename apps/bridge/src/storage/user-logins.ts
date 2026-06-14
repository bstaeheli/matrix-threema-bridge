import { createHash } from "node:crypto";

export type UserLoginStatus = "created" | "pairing" | "paired" | "disabled" | "error";

export interface UserLogin {
  readonly loginId: string;
  readonly ownerMatrixUserId: string;
  readonly status: UserLoginStatus;
  readonly profileDir: string;
  /** The login's own 8-char Threema ID, resolved at session load. Undefined until first load. */
  readonly ownThreemaIdentity?: string;
  /** Matrix room ID of this login's personal space, once created. Undefined until first portal. */
  readonly spaceRoomId?: string;
  /** Matrix room ID of this login's bridge-provisioned management room (#43). Undefined until created. */
  readonly managementRoomId?: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateUserLoginInput {
  readonly ownerMatrixUserId: string;
  readonly loginId?: string;
}

export interface UserLoginStore {
  getUserLogin(loginId: string): Promise<UserLogin | undefined>;
  getDefaultLogin(ownerMatrixUserId: string): Promise<UserLogin | undefined>;
  listUserLogins(ownerMatrixUserId?: string): Promise<readonly UserLogin[]>;
  createUserLogin(input: CreateUserLoginInput): Promise<UserLogin>;
  updateUserLoginStatus(loginId: string, status: UserLoginStatus): Promise<UserLogin>;
  /** Persist the login's own Threema identity (resolved at session load). */
  setOwnThreemaIdentity(loginId: string, ownThreemaIdentity: string): Promise<UserLogin>;
  /** Persist the Matrix room ID of this login's personal space. */
  setSpaceRoomId(loginId: string, spaceRoomId: string): Promise<UserLogin>;
  /** Persist the Matrix room ID of this login's bridge-provisioned management room (#43). */
  setManagementRoomId(loginId: string, managementRoomId: string): Promise<UserLogin>;
  deleteUserLogin(loginId: string): Promise<boolean>;
}

export class DuplicateUserLoginError extends Error {
  public constructor(loginId: string) {
    super(`User login already exists: ${loginId}`);
    this.name = "DuplicateUserLoginError";
  }
}

export class UserLoginNotFoundError extends Error {
  public constructor(loginId: string) {
    super(`User login does not exist: ${loginId}`);
    this.name = "UserLoginNotFoundError";
  }
}

export function createLoginId(ownerMatrixUserId: string): string {
  return createHash("sha256").update(ownerMatrixUserId).digest("base64url").slice(0, 22);
}
