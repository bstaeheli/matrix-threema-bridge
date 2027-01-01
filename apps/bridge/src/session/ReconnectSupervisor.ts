import type { Logger } from "pino";
import { PairingInProgressError, WorkerStillRunningError } from "../threema/ThreemaBridgeClient.js";
import { SessionRefusedError } from "./sessionRefusal.js";

export interface ReconnectTarget {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
}

export interface ReconnectSupervisorOptions {
  /**
   * Performs the actual kill + re-fork for a login (e.g.
   * `sessionManager.reconnectSession`). Must resolve once the session is back
   * up and reject if the attempt failed.
   */
  readonly reconnect: (target: ReconnectTarget) => Promise<void>;
  /** Delay before the first retry; doubles each subsequent attempt. Default 1000ms. */
  readonly baseDelayMs?: number;
  /** Upper bound on the (exponential) retry delay. Default 60000ms. */
  readonly maxDelayMs?: number;
  /** Give up after this many consecutive failed attempts. Default 10. */
  readonly maxAttempts?: number;
  /** Called once when the attempts are used up and the login stays offline. */
  readonly onGiveUp?: (target: ReconnectTarget) => void;
  readonly logger?: Logger;
  // Injectable timers for deterministic testing.
  readonly setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly now?: () => number;
}

interface ReconnectEntry {
  /** Number of attempts so far that failed or did not lead to a lasting session. */
  attempts: number;
  /** When the last attempt brought the session up. Undefined once the attempts are used up. */
  startedAt?: number | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  inFlight: boolean;
}

const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 10;

/**
 * Per-login reconnect orchestrator. On a connection loss it re-forks that
 * login's session child with exponential backoff and a retry cap, isolated to
 * the affected login. Reconnect is always a fresh process (never an in-process
 * reload), per the one-backend-per-process vendor constraint (ARC-08).
 *
 * Repeated loss notifications for the same login while a reconnect is already
 * scheduled or in flight are coalesced (a single drop can surface as both a
 * `connectionError` event and a child `exit`).
 */
export class ReconnectSupervisor {
  readonly #reconnect: (target: ReconnectTarget) => Promise<void>;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #maxAttempts: number;
  readonly #onGiveUp: ((target: ReconnectTarget) => void) | undefined;
  readonly #logger: Logger | undefined;
  readonly #setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  readonly #now: () => number;
  readonly #entries = new Map<string, ReconnectEntry>();

  public constructor(options: ReconnectSupervisorOptions) {
    this.#reconnect = options.reconnect;
    this.#baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.#maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.#maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.#onGiveUp = options.onGiveUp;
    this.#logger = options.logger;
    this.#setTimeout = options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.#clearTimeout = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
    this.#now = options.now ?? Date.now;
  }

  /** Report that a login's connection was lost; schedules a backed-off reconnect. */
  public notifyConnectionLost(target: ReconnectTarget): void {
    const existing = this.#entries.get(target.loginId);
    if (
      existing !== undefined &&
      (existing.timer !== undefined || existing.inFlight || existing.startedAt === undefined)
    ) {
      // Already scheduled, running or given up — coalesce.
      return;
    }

    // A session that dies soon after each start must not start a fresh backoff every time.
    const lasted = existing?.startedAt !== undefined && this.#now() - existing.startedAt >= 2 * this.#maxDelayMs;
    const entry: ReconnectEntry =
      existing === undefined || lasted ? { attempts: 0, timer: undefined, inFlight: false } : existing;
    this.#entries.set(target.loginId, entry);
    this.#schedule(target, entry);
  }

  /** Cancel any pending reconnect for a login (e.g. on a deliberate stop). True if there was one. */
  public cancel(loginId: string): boolean {
    const entry = this.#entries.get(loginId);
    const wasPending = entry !== undefined && (entry.timer !== undefined || entry.inFlight);
    if (entry?.timer !== undefined) {
      this.#clearTimeout(entry.timer);
    }
    this.#entries.delete(loginId);
    return wasPending;
  }

  /** True while the session of this login is down and the bridge still tries to bring it up. */
  public isReconnecting(loginId: string): boolean {
    const entry = this.#entries.get(loginId);
    return entry !== undefined && (entry.timer !== undefined || entry.inFlight);
  }

  /** Start a session without a pending reconnect interrupting it; reconnect only if the start fails. */
  public async startInstead<T>(target: ReconnectTarget, start: () => Promise<T>): Promise<T> {
    this.cancel(target.loginId);
    try {
      return await start();
    } catch (err) {
      if (!(err instanceof SessionRefusedError)) this.notifyConnectionLost(target);
      throw err;
    }
  }

  /** Cancel all pending reconnects (e.g. on shutdown). */
  public cancelAll(): void {
    for (const entry of this.#entries.values()) {
      if (entry.timer !== undefined) {
        this.#clearTimeout(entry.timer);
      }
    }
    this.#entries.clear();
  }

  #schedule(
    target: ReconnectTarget,
    entry: ReconnectEntry,
    delay = Math.min(this.#baseDelayMs * 2 ** entry.attempts, this.#maxDelayMs)
  ): void {
    if (entry.attempts >= this.#maxAttempts) {
      this.#logger?.error(
        { loginId: target.loginId, attempts: entry.attempts },
        "Giving up reconnecting Threema session after exhausting retries"
      );
      entry.startedAt = undefined; // the entry stays until cancel(), so that a late report starts no new round
      this.#onGiveUp?.(target);
      return;
    }

    this.#logger?.warn(
      { loginId: target.loginId, attempt: entry.attempts + 1, delayMs: delay },
      "Scheduling Threema session reconnect"
    );
    entry.timer = this.#setTimeout(() => {
      void this.#run(target, entry);
    }, delay);
  }

  async #run(target: ReconnectTarget, entry: ReconnectEntry): Promise<void> {
    entry.timer = undefined;
    entry.inFlight = true;
    try {
      await this.#reconnect(target);
      entry.inFlight = false;
      entry.attempts += 1; // forgotten by notifyConnectionLost once the session has lasted
      entry.startedAt = this.#now();
      this.#logger?.info({ loginId: target.loginId }, "Reconnected Threema session");
    } catch (err) {
      entry.inFlight = false;
      if (this.#entries.get(target.loginId) !== entry) return; // canceled meanwhile
      if (err instanceof PairingInProgressError || err instanceof WorkerStillRunningError) {
        // Not a failed attempt: the profile can still be good after that.
        this.#schedule(target, entry, this.#maxDelayMs);
        return;
      }
      entry.attempts += 1;
      this.#logger?.error(
        { err, loginId: target.loginId, attempts: entry.attempts },
        "Threema session reconnect attempt failed"
      );
      this.#schedule(target, entry);
    }
  }
}
