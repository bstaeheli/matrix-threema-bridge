import type { AppService } from "matrix-appservice-bridge";

/** Synapse gives up on a request after 60 s. */
const HOLD_MS = 30_000;

/**
 * Keeps the homeserver's events at the homeserver until the bridge can handle them. The library confirms a
 * transaction before its events are handled, and the homeserver never sends a confirmed one again.
 *
 * A request waits here for a while, so that its events go through as soon as the gate opens: after a refused
 * request, the homeserver pauses, each time for longer.
 */
export class TransactionGate {
  readonly #holdMs: number;
  #state: "waiting" | "open" | "closed" = "waiting";
  readonly #release = new Set<() => void>();

  public constructor(options: { readonly holdMs?: number } = {}) {
    this.#holdMs = options.holdMs ?? HOLD_MS;
  }

  /** Call this right after the listener started. Everything but transactions, e.g. /health, stays available. */
  public guard(appService: AppService): void {
    // Runs before the library's own handler of the route, also if that was registered earlier.
    appService.expressApp.param("txnId", (_request, response, next) => {
      void this.#passed().then((passed) => {
        if (passed) return next();
        response.set("Connection", "close"); // an idle connection would delay the end of the listener
        response.status(503).json({ errcode: "M_UNKNOWN", error: "The bridge is not ready for events" });
      });
    });
  }

  /** False if the gate was closed before; it then stays closed. */
  public open(): boolean {
    if (this.#state === "closed") return false;
    this.#decide("open");
    return true;
  }

  /** Refuses waiting and further transactions, e.g. so that the listener can close. */
  public close(): void {
    this.#decide("closed");
  }

  #decide(state: "open" | "closed"): void {
    this.#state = state;
    for (const release of this.#release) release();
  }

  async #passed(): Promise<boolean> {
    if (this.#state === "waiting") {
      await new Promise<void>((resolve) => {
        const release = (): void => {
          clearTimeout(timer);
          this.#release.delete(release);
          resolve();
        };
        const timer = setTimeout(release, this.#holdMs);
        this.#release.add(release);
      });
    }
    return this.#state === "open";
  }
}
