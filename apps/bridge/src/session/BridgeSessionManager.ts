import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { ThreemaClientRegistry } from "../matrix/AppServiceTextMessageRouter.js";
import { UserFacingError } from "../userMessage.js";
import type { UserLogin, UserLoginStore } from "../storage/user-logins.js";
import { WorkerStillRunningError, type ThreemaBridgeClient } from "../threema/ThreemaBridgeClient.js";
import { assertProfileReplaceable, profileDirs } from "../threema/profileDirectory.js";
import type { ThreemaConnectionStatus } from "./ConnectionTracker.js";
import type { ReconnectTarget } from "./ReconnectSupervisor.js";
import { SessionRefusedError } from "./sessionRefusal.js";

const DEFAULT_START_LIMIT_MS = 60_000;

export type UserBridgeSessionStatus = "created" | "starting" | "running" | "stopped" | "error";

export interface UserBridgeSessionSnapshot {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly profileDir: string;
  readonly loginStatus: UserLogin["status"];
  readonly sessionStatus: UserBridgeSessionStatus;
  /** Of a running session. Undefined if it is not known. */
  readonly connection?: ThreemaConnectionStatus | undefined;
  readonly lastError?: string;
  /** Why the session ended for good, written for the user. Every other error is only for the log. */
  readonly endReason?: string;
}

export interface BridgeSessionManagerOptions {
  readonly logins: UserLoginStore;
  readonly clientFactory: (login: UserLogin) => ThreemaBridgeClient;
  readonly logger?: Pick<Logger, "warn" | "error">;
  readonly keyStoragePasswordForLogin?: (login: UserLogin) => Promise<string>;
  /**
   * Awaited before every session start (boot, reconnect, after pairing), i.e. before the session can
   * deliver a message. The returned callback runs once the session is up; what it returns is awaited
   * before that session is stopped.
   */
  readonly onSessionStarting?: (login: UserLogin) => Promise<(client: ThreemaBridgeClient) => () => Promise<void>>;
  /** Called for each start that failed, but not if it was stopped meanwhile. Also if `unpair` stopped a session in vain. */
  readonly onStartFailed?: (target: ReconnectTarget, error: unknown) => void;
  /** How long stored sessions that are still loading hold up the events from Matrix at most. Default 60000ms. */
  readonly startLimitMs?: number;
}

export class BridgeSessionManager implements ThreemaClientRegistry {
  readonly #logins: UserLoginStore;
  readonly #clientFactory: (login: UserLogin) => ThreemaBridgeClient;
  readonly #keyStoragePasswordForLogin: (login: UserLogin) => Promise<string>;
  readonly #onSessionStarting: BridgeSessionManagerOptions["onSessionStarting"];
  readonly #onStartFailed: BridgeSessionManagerOptions["onStartFailed"];
  readonly #startLimitMs: number;
  readonly #logger: BridgeSessionManagerOptions["logger"];
  readonly #sessions = new Map<string, UserBridgeSession>();
  /** Set by {@link stopAllSessions}: no session starts any more. */
  #stopping = false;

  public constructor(options: BridgeSessionManagerOptions) {
    this.#logins = options.logins;
    this.#clientFactory = options.clientFactory;
    this.#keyStoragePasswordForLogin = options.keyStoragePasswordForLogin ?? (() => Promise.resolve(""));
    this.#onSessionStarting = options.onSessionStarting;
    this.#onStartFailed = options.onStartFailed;
    this.#startLimitMs = options.startLimitMs ?? DEFAULT_START_LIMIT_MS;
    this.#logger = options.logger;
  }

  public async getOrCreateDefaultLogin(ownerMatrixUserId: string): Promise<UserLogin> {
    return (
      (await this.#logins.getDefaultLogin(ownerMatrixUserId)) ??
      (await this.#logins.createUserLogin({ ownerMatrixUserId }))
    );
  }

  public async getClient(ownerMatrixUserId: string, loginId: string): Promise<ThreemaBridgeClient> {
    const session = await this.#getSession(ownerMatrixUserId, loginId);
    return session.client;
  }

  /** Stops a running pairing of this user. False if there is none that can still be stopped. */
  public async stopPairing(ownerMatrixUserId: string): Promise<boolean> {
    const login = await this.#logins.getDefaultLogin(ownerMatrixUserId);
    const session = login === undefined ? undefined : this.#sessions.get(login.loginId);
    return (await session?.client.stopPairing?.()) ?? false;
  }

  public async startSession(ownerMatrixUserId: string, loginId?: string): Promise<UserBridgeSessionSnapshot> {
    const login =
      loginId === undefined
        ? await this.getOrCreateDefaultLogin(ownerMatrixUserId)
        : await this.#requireOwnedLogin(ownerMatrixUserId, loginId);
    return await this.#startSession(login);
  }

  public async completePairing(ownerMatrixUserId: string, loginId?: string): Promise<UserBridgeSessionSnapshot> {
    const login =
      loginId === undefined
        ? await this.getOrCreateDefaultLogin(ownerMatrixUserId)
        : await this.#requireOwnedLogin(ownerMatrixUserId, loginId);

    // The client of the ended session, or of the pairing, cannot be used again.
    await this.stopSession(ownerMatrixUserId, login.loginId);

    // Mark login as paired in the database
    const updatedLogin = await this.#logins.updateUserLoginStatus(login.loginId, "paired");

    // Start the session (load identity + connect)
    return await this.#startSession(updatedLogin);
  }

  public async stopSession(
    ownerMatrixUserId: string,
    loginId?: string
  ): Promise<UserBridgeSessionSnapshot | undefined> {
    const login = await this.#getLoginForUser(ownerMatrixUserId, loginId);
    if (login === undefined) {
      return undefined;
    }

    const session = this.#sessions.get(login.loginId);
    if (session === undefined) {
      return {
        ownerMatrixUserId: login.ownerMatrixUserId,
        loginId: login.loginId,
        profileDir: login.profileDir,
        loginStatus: login.status,
        sessionStatus: "stopped"
      };
    }

    await session.stop();
    const snapshot = session.snapshot();
    // Evict so the next startSession builds a fresh client (and a fresh backend connection)
    // via #getOrCreateSession, rather than reusing a session whose backend is now torn down.
    // Unless another call has done so while this one waited: that new session must stay known.
    if (this.#sessions.get(login.loginId) === session) this.#sessions.delete(login.loginId);
    return snapshot;
  }

  public async reconnectSession(ownerMatrixUserId: string, loginId?: string): Promise<UserBridgeSessionSnapshot> {
    const stopped = await this.stopSession(ownerMatrixUserId, loginId);
    const targetLoginId = loginId ?? stopped?.loginId;
    return await this.startSession(ownerMatrixUserId, targetLoginId);
  }

  /**
   * Resolves once all have started or failed. `onWaitOver` is called once: at that time, or when the limit is over
   * (#188). Usually only one session at a time loads. A slow one gets its share of half the limit before the next one
   * starts, so that even the last one has the other half to load, however many hang.
   */
  public async startStoredSessions(onWaitOver = () => {}): Promise<readonly UserBridgeSessionSnapshot[]> {
    const logins = (await this.#logins.listUserLogins()).filter(({ status }) => status === "paired");
    const allStartedBy = Date.now() + this.#startLimitMs / 2;
    const loading = new Set<string>();
    let waiting = true;
    const endWait = (): void => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(limit);
      for (const loginId of loading) {
        this.#logger?.warn(
          { loginId },
          "A Threema session is still loading; no longer waiting for it before accepting Matrix events"
        );
      }
      onWaitOver();
    };
    const limit = setTimeout(endWait, this.#startLimitMs);
    limit.unref();

    const starts: Promise<UserBridgeSessionSnapshot>[] = [];
    for (const [index, login] of logins.entries()) {
      loading.add(login.loginId);
      const session = this.#getOrCreateSession(login);
      const start = this.#startSession(login).catch((error: unknown): UserBridgeSessionSnapshot => {
        if (!this.#stopping && !session.stopRequested) {
          this.#logger?.error({ err: error, loginId: login.loginId }, "Failed to restore Threema session");
        }
        return {
          ownerMatrixUserId: login.ownerMatrixUserId,
          loginId: login.loginId,
          profileDir: login.profileDir,
          loginStatus: login.status,
          sessionStatus: "error",
          lastError: error instanceof Error ? error.message : String(error)
        };
      });
      starts.push(start.finally(() => loading.delete(login.loginId)));
      const share = Math.max(0, allStartedBy - Date.now()) / (logins.length - index);
      await Promise.race([start, sleep(share, undefined, { ref: false })]);
    }
    const snapshots = await Promise.all(starts);
    endWait();
    return snapshots;
  }

  /** For the end of the bridge: also keeps {@link startStoredSessions} and others from starting more. */
  public async stopAllSessions(): Promise<readonly UserBridgeSessionSnapshot[]> {
    this.#stopping = true;
    // All at once, so their waiting times do not add up.
    const snapshots = await Promise.all(
      Array.from(this.#sessions.values(), async (session) => {
        await Promise.all([session.client.stopPairing?.(), session.stop({ finishSending: true })]);
        return session.snapshot();
      })
    );
    this.#sessions.clear();
    return snapshots;
  }

  /** Records that a session is down; its client has already stopped the worker. */
  public failSession(loginId: string, reason: string): void {
    this.#sessions.get(loginId)?.fail(reason);
  }

  /** Like {@link failSession}, for good: with `relink`, the login does not start again until it is paired. */
  public async endSession(loginId: string, reason: string, relink: boolean): Promise<void> {
    this.#sessions.get(loginId)?.end(reason);
    if (relink) await this.#logins.updateUserLoginStatus(loginId, "error");
  }

  /** Removes the login with its profile. False if there was no linked account, and no pairing either. */
  public async unpairUser(ownerMatrixUserId: string): Promise<boolean> {
    const login = await this.#logins.getDefaultLogin(ownerMatrixUserId);
    if (login === undefined) {
      return false;
    }

    // A running pairing would write the profile again.
    const session = this.#sessions.get(login.loginId);
    const pairingStopped = (await session?.client.stopPairing?.(true)) === true;
    const wasLinked = pairingStopped || login.status !== "created"; // the management room already creates a login

    // Check first, so that a profile that cannot be deleted completely is not touched at all.
    await assertProfileReplaceable(login.profileDir);

    // Stop session if running
    const wasUp = ["running", "starting"].includes(session?.snapshot().sessionStatus ?? "");
    if (session !== undefined) {
      await session.stop();
      if (this.#sessions.get(login.loginId) === session) this.#sessions.delete(login.loginId);
    }

    // Delete the login first: if the database fails, the profile is still complete.
    await this.#logins.deleteUserLogin(login.loginId).catch((error: unknown) => {
      if (wasUp) this.#onStartFailed?.({ ownerMatrixUserId, loginId: login.loginId }, error);
      throw error;
    });
    // A reconnect that had read the login before that can have started another session meanwhile.
    await this.#sessions.get(login.loginId)?.stop();
    this.#sessions.delete(login.loginId);
    const remaining: string[] = [];
    for (const dir of profileDirs(login.profileDir)) {
      await rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
        this.#logger?.error({ err, dir }, "Could not delete a Threema profile directory");
        remaining.push(dir);
      });
    }
    if (remaining.length > 0) {
      throw new UserFacingError(
        "Your Threema account was removed from the bridge, but some of its files could not be deleted. " +
          "Ask your bridge administrator to delete them. The bridge log names them."
      );
    }
    return wasLinked;
  }

  public async getStatus(ownerMatrixUserId: string, loginId?: string): Promise<UserBridgeSessionSnapshot | undefined> {
    const login = await this.#getLoginForUser(ownerMatrixUserId, loginId);
    if (login === undefined) {
      return undefined;
    }

    return {
      ownerMatrixUserId: login.ownerMatrixUserId,
      loginId: login.loginId,
      profileDir: login.profileDir,
      sessionStatus: "stopped",
      ...this.#sessions.get(login.loginId)?.snapshot(),
      loginStatus: login.status
    };
  }

  public async listStatuses(ownerMatrixUserId?: string): Promise<readonly UserBridgeSessionSnapshot[]> {
    const logins = await this.#logins.listUserLogins(ownerMatrixUserId);
    return logins.map(
      (login) =>
        this.#sessions.get(login.loginId)?.snapshot() ?? {
          ownerMatrixUserId: login.ownerMatrixUserId,
          loginId: login.loginId,
          profileDir: login.profileDir,
          loginStatus: login.status,
          sessionStatus: "stopped" as const
        }
    );
  }

  /** Calls at the same time (a pairing and a retry) share one start. */
  async #startSession(login: UserLogin): Promise<UserBridgeSessionSnapshot> {
    const session = this.#getOrCreateSession(login);
    session.starting ??= this.#prepareAndStart(login, session).finally(() => (session.starting = undefined));
    return await session.starting;
  }

  async #prepareAndStart(login: UserLogin, session: UserBridgeSession): Promise<UserBridgeSessionSnapshot> {
    session.client.isStarting = true;
    try {
      await session.beforeStop?.(); // starting a running session again replaces its work
      const onStarted = await this.#onSessionStarting?.(login);
      const password = await this.#keyStoragePasswordForLogin(login);
      if (this.#stopping) throw new Error("The bridge is stopping");
      await session.start(password);
      session.beforeStop = onStarted?.(session.client);
    } catch (error) {
      if (!this.#stopping && !session.stopRequested) {
        this.#onStartFailed?.({ ownerMatrixUserId: login.ownerMatrixUserId, loginId: login.loginId }, error);
      }
      throw error;
    } finally {
      session.client.isStarting = false;
    }
    await this.#persistOwnIdentity(login, session).catch(() => {});
    return session.snapshot();
  }

  async #getSession(ownerMatrixUserId: string, loginId: string): Promise<UserBridgeSession> {
    return this.#getOrCreateSession(await this.#requireOwnedLogin(ownerMatrixUserId, loginId));
  }

  async #getLoginForUser(ownerMatrixUserId: string, loginId?: string): Promise<UserLogin | undefined> {
    if (loginId !== undefined) {
      return await this.#requireOwnedLogin(ownerMatrixUserId, loginId);
    }
    return await this.#logins.getDefaultLogin(ownerMatrixUserId);
  }

  async #requireOwnedLogin(ownerMatrixUserId: string, loginId: string): Promise<UserLogin> {
    const login = await this.#logins.getUserLogin(loginId);
    if (login === undefined || login.ownerMatrixUserId !== ownerMatrixUserId) {
      throw new BridgeSessionOwnershipError(ownerMatrixUserId, loginId);
    }
    return login;
  }

  #getOrCreateSession(login: UserLogin): UserBridgeSession {
    const existing = this.#sessions.get(login.loginId);
    if (existing !== undefined) {
      return existing;
    }

    const session = new UserBridgeSession(login, this.#clientFactory(login));
    this.#sessions.set(login.loginId, session);
    return session;
  }

  async #persistOwnIdentity(login: UserLogin, session: UserBridgeSession): Promise<void> {
    const id = session.ownThreemaIdentity;
    if (id !== undefined && id !== login.ownThreemaIdentity) {
      await this.#logins.setOwnThreemaIdentity(login.loginId, id);
    }
  }
}

export class UserBridgeSession {
  readonly #login: UserLogin;
  readonly #client: ThreemaBridgeClient;
  #status: UserBridgeSessionStatus = "created";
  #lastError: string | undefined;
  #endReason: string | undefined;
  #ownThreemaIdentity: string | undefined;
  /** Winds down work that uses this session; awaited by {@link stop}. Safe to call twice. */
  public beforeStop: (() => Promise<void>) | undefined;
  /** The start that is running, if any. */
  public starting: Promise<UserBridgeSessionSnapshot> | undefined;
  /** Set by {@link stop}: a start that fails from then on was ended on purpose. */
  public stopRequested = false;

  public get ownThreemaIdentity(): string | undefined {
    return this.#ownThreemaIdentity;
  }

  public constructor(login: UserLogin, client: ThreemaBridgeClient) {
    this.#login = login;
    this.#client = client;
  }

  public get client(): ThreemaBridgeClient {
    return this.#client;
  }

  public async start(keyStoragePassword: string): Promise<void> {
    if (this.#status === "running" || this.#status === "starting") {
      return;
    }

    this.#status = "starting";
    this.#lastError = undefined;
    this.#endReason = undefined;
    try {
      const hasIdentity = await this.#client.hasIdentity();
      this.#assertNotStopped(); // there was no worker yet that a stop could have ended
      if (hasIdentity) {
        const loaded = await this.#client.loadExistingIdentity({ keyStoragePassword });
        this.#assertNotStopped(); // the worker got ready while it was being ended
        this.#ownThreemaIdentity = loaded.ownThreemaIdentity;
        this.#status = "running";
        return;
      }

      throw new SessionRefusedError("no-identity");
    } catch (error) {
      this.#status = "error";
      this.#lastError ??= error instanceof Error ? error.message : String(error); // keep what fail() reported
      if (error instanceof WorkerStillRunningError) {
        this.#endReason =
          `${error.message} The bridge tries again every minute and starts a new one after that. ` +
          "If this lasts, ask your bridge administrator.";
      }
      throw error;
    }
  }

  #assertNotStopped(): void {
    if (this.stopRequested) throw new Error("The session was stopped during its start");
  }

  public fail(reason: string): void {
    this.#status = "error";
    this.#lastError = reason;
    void this.beforeStop?.();
  }

  /** Like {@link fail}, for good. The user reads the reason in the status. */
  public end(reason: string): void {
    this.fail(reason);
    this.#endReason = reason;
  }

  /** Only the stop of the bridge needs `finishSending`: a reconnect or `unpair` must not wait. */
  public async stop({ finishSending = false } = {}): Promise<void> {
    this.stopRequested = true;
    try {
      await Promise.all([this.beforeStop?.(), finishSending && this.#client.finishSending?.()]);
      await this.#client.disconnect();
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
    }
    this.#status = "stopped";
  }

  public snapshot(): UserBridgeSessionSnapshot {
    return {
      ownerMatrixUserId: this.#login.ownerMatrixUserId,
      loginId: this.#login.loginId,
      profileDir: this.#login.profileDir,
      loginStatus: this.#login.status,
      // The preparation of a start comes before the worker.
      sessionStatus: this.#status === "created" && this.starting !== undefined ? "starting" : this.#status,
      connection: this.#client.connectionStatus,
      lastError: this.#lastError,
      endReason: this.#endReason
    };
  }
}

export class BridgeSessionOwnershipError extends Error {
  public constructor(ownerMatrixUserId: string, loginId: string) {
    super(`Login ${loginId} is not owned by Matrix user ${ownerMatrixUserId}`);
    this.name = "BridgeSessionOwnershipError";
  }
}
