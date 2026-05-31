import { createHash } from "node:crypto";

export type UserLoginStatus = "created" | "pairing" | "paired" | "disabled" | "error";

export interface UserLogin {
  readonly loginId: string;
  readonly ownerMatrixUserId: string;
  readonly status: UserLoginStatus;
  readonly profileDir: string;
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
