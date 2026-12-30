/** What the user reads about the connection of a running session. */
export type ThreemaConnectionStatus = "connected" | "interrupted" | "failing";

/** Upstream's `ConnectionState`. In between are the steps after Threema's server was reached. */
const CONNECTING = 0;
const CONNECTED = 3;
const DISCONNECTED = 4;

/** Upstream tries again every 5 s. */
const MAX_FAILURES = 5;
const STABLE_AFTER_MS = 60_000;

/**
 * Upstream reconnects on its own and tells nobody, also if every connection ends at once because of the same
 * message in its queue. Connections that did not even reach the server do not count: that is the network, and
 * a restart of the bridge would not help.
 */
export class ConnectionTracker {
  #state: number | undefined;
  #connectedAt: number | undefined;
  #reachedServer = false;
  /** Connections in a row that reached the server and ended soon. */
  #failures = 0;

  public update(state: number): void {
    if (state === this.#state) return;
    this.#state = state;
    if (state === DISCONNECTED) {
      if (!this.#reachedServer || this.#isStable()) this.#failures = 0;
      else this.#failures += 1;
      this.#reachedServer = false;
      this.#connectedAt = undefined;
    } else if (state !== CONNECTING) {
      this.#reachedServer = true;
      if (state === CONNECTED) this.#connectedAt = Date.now();
    }
  }

  /** Undefined as long as nothing is known. */
  public get status(): ThreemaConnectionStatus | undefined {
    if (this.#state === undefined) return undefined;
    if (this.#failures >= MAX_FAILURES && !this.#isStable()) return "failing";
    return this.#state === CONNECTED ? "connected" : "interrupted";
  }

  #isStable(): boolean {
    return this.#connectedAt !== undefined && Date.now() - this.#connectedAt >= STABLE_AFTER_MS;
  }
}
