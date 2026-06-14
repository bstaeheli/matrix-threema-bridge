import { createProfileResolver, type ProfileResolver } from "./profile-paths.js";
import {
  createLoginId,
  type CreateUserLoginInput,
  DuplicateUserLoginError,
  type UserLogin,
  UserLoginNotFoundError,
  type UserLoginStatus,
  type UserLoginStore
} from "./user-logins.js";

export { DuplicateUserLoginError, UserLoginNotFoundError } from "./user-logins.js";

export interface InMemoryUserLoginStoreOptions {
  readonly profileRoot: string;
  readonly now?: () => Date;
}

export class InMemoryUserLoginStore implements UserLoginStore {
  readonly #profileResolver: ProfileResolver;
  readonly #now: () => Date;
  readonly #logins = new Map<string, UserLogin>();

  public constructor(options: InMemoryUserLoginStoreOptions) {
    this.#profileResolver = createProfileResolver(options.profileRoot);
    this.#now = options.now ?? (() => new Date());
  }

  public async getUserLogin(loginId: string): Promise<UserLogin | undefined> {
    return this.#logins.get(loginId);
  }

  public async getDefaultLogin(ownerMatrixUserId: string): Promise<UserLogin | undefined> {
    return Array.from(this.#logins.values()).find((login) => login.ownerMatrixUserId === ownerMatrixUserId);
  }

  public async listUserLogins(ownerMatrixUserId?: string): Promise<readonly UserLogin[]> {
    const logins = Array.from(this.#logins.values());
    if (ownerMatrixUserId === undefined) {
      return logins;
    }

    return logins.filter((login) => login.ownerMatrixUserId === ownerMatrixUserId);
  }

  public async createUserLogin(input: CreateUserLoginInput): Promise<UserLogin> {
    const loginId = input.loginId ?? createLoginId(input.ownerMatrixUserId);
    if (this.#logins.has(loginId)) {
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

    this.#logins.set(loginId, login);
    return login;
  }

  public async updateUserLoginStatus(loginId: string, status: UserLoginStatus): Promise<UserLogin> {
    const existingLogin = this.#logins.get(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedLogin = {
      ...existingLogin,
      status,
      updatedAt: this.#now()
    };

    this.#logins.set(loginId, updatedLogin);
    return updatedLogin;
  }

  public async setOwnThreemaIdentity(loginId: string, ownThreemaIdentity: string): Promise<UserLogin> {
    const existingLogin = this.#logins.get(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedLogin = { ...existingLogin, ownThreemaIdentity, updatedAt: this.#now() };
    this.#logins.set(loginId, updatedLogin);
    return updatedLogin;
  }

  public async setSpaceRoomId(loginId: string, spaceRoomId: string): Promise<UserLogin> {
    const existingLogin = this.#logins.get(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedLogin = { ...existingLogin, spaceRoomId, updatedAt: this.#now() };
    this.#logins.set(loginId, updatedLogin);
    return updatedLogin;
  }

  public async setManagementRoomId(loginId: string, managementRoomId: string): Promise<UserLogin> {
    const existingLogin = this.#logins.get(loginId);
    if (existingLogin === undefined) {
      throw new UserLoginNotFoundError(loginId);
    }

    const updatedLogin = { ...existingLogin, managementRoomId, updatedAt: this.#now() };
    this.#logins.set(loginId, updatedLogin);
    return updatedLogin;
  }

  public async deleteUserLogin(loginId: string): Promise<boolean> {
    return this.#logins.delete(loginId);
  }
}
