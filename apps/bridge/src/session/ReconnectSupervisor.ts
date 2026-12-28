import type { Logger } from "pino";
import { PairingInProgressError } from "../threema/ThreemaBridgeClient.js";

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
  readonly logger?: Logger;
  // Injectable timers for deterministic testing.
  readonly setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface ReconnectEntry {
  /** Number of failed attempts so far (0 = the first retry has not failed yet). */
  attempts: number;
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
  readonly #logger: Logger | undefined;
  readonly #setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  readonly #entries = new Map<string, ReconnectEntry>();

  public constructor(options: ReconnectSupervisorOptions) {
    this.#reconnect = options.reconnect;
    this.#baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.#maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.#maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.#logger = options.logger;
    this.#setTimeout = options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.#clearTimeout = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
  }

  /** Report that a login's connection was lost; schedules a backed-off reconnect. */
  public notifyConnectionLost(target: ReconnectTarget): void {
    const existing = this.#entries.get(target.loginId);
    if (existing !== undefined && (existing.timer !== undefined || existing.inFlight)) {
      // Already scheduled or running — coalesce.
      return;
    }

    const entry: ReconnectEntry = existing ?? { attempts: 0, timer: undefined, inFlight: false };
    this.#entries.set(target.loginId, entry);
    this.#schedule(target, entry);
  }

  /** Cancel any pending reconnect for a login (e.g. on a deliberate stop). */
  public cancel(loginId: string): void {
    const entry = this.#entries.get(loginId);
    if (entry?.timer !== undefined) {
      this.#clearTimeout(entry.timer);
    }
    this.#entries.delete(loginId);
  }

  /** Start a session without a pending reconnect interrupting it; reconnect only if the start fails. */
  public async startInstead<T>(target: ReconnectTarget, start: () => Promise<T>): Promise<T> {
    this.cancel(target.loginId);
    try {
      return await start();
    } catch (err) {
      this.notifyConnectionLost(target);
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
      this.#entries.delete(target.loginId);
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
      // Success — reset state so a future loss starts a fresh backoff.
      this.#entries.delete(target.loginId);
      this.#logger?.info({ loginId: target.loginId }, "Reconnected Threema session");
    } catch (err) {
      entry.inFlight = false;
      if (err instanceof PairingInProgressError) {
        // Not a failed attempt: the old profile is still good if the pairing fails.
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
