/** What the user reads about the connection of a running session. */
export type ThreemaConnectionStatus = "connected" | "interrupted" | "failing";

/** Upstream's `ConnectionState`. In between are the steps after Threema's server was reached. */
const CONNECTING = 0;
const CONNECTED = 3;
const DISCONNECTED = 4;

/** Upstream tries again every 5 s. */
const MAX_FAILURES = 5;
const STABLE_AFTER_MS = 60_000;
/** Many problems end by themselves, for example because the message that causes them leaves the queue. */
const NOTICE_AFTER_MS = 5 * 60_000;
/** After a connection that lasted this long, a new failure is a new problem. */
const SOLVED_AFTER_MS = 3600_000;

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
  readonly #onFailing: () => void;
  #noticeTimer: NodeJS.Timeout | undefined;
  #isReported = false;

  /** `onFailing` is called once per problem, if the connection has been failing for 5 minutes. */
  public constructor(onFailing: () => void = () => {}) {
    this.#onFailing = onFailing;
  }

  public update(state: number): void {
    if (state === this.#state) return;
    this.#state = state;
    if (state === DISCONNECTED) {
      if (!this.#reachedServer || this.#isStable()) this.#failures = 0;
      else this.#failures += 1;
      if (this.#hasLasted(SOLVED_AFTER_MS)) this.#isReported = false;
      this.#reachedServer = false;
      this.#connectedAt = undefined;
    } else if (state !== CONNECTING) {
      this.#reachedServer = true;
      if (state === CONNECTED) this.#connectedAt = Date.now();
    }
    if (this.#failures < MAX_FAILURES) {
      clearTimeout(this.#noticeTimer);
      this.#noticeTimer = undefined;
    } else if (!this.#isReported) {
      this.#noticeTimer ??= setTimeout(() => {
        this.#noticeTimer = undefined;
        if (this.status !== "failing") return;
        this.#isReported = true;
        this.#onFailing();
      }, NOTICE_AFTER_MS).unref();
    }
  }

  /** Undefined as long as nothing is known. */
  public get status(): ThreemaConnectionStatus | undefined {
    if (this.#state === undefined) return undefined;
    if (this.#failures >= MAX_FAILURES && !this.#isStable()) return "failing";
    return this.#state === CONNECTED ? "connected" : "interrupted";
  }

  #isStable(): boolean {
    return this.#hasLasted(STABLE_AFTER_MS);
  }

  #hasLasted(ms: number): boolean {
    return this.#connectedAt !== undefined && Date.now() - this.#connectedAt >= ms;
  }
}
