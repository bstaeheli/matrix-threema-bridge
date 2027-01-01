import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";

/** "refused" has a Matrix error code, so it comes from the homeserver. A proxy in front of it counts as "none". */
export type HomeserverAnswer = "ok" | "refused" | "none";

export interface HomeserverWatchOptions {
  /** Must not reject. */
  readonly ask: () => Promise<HomeserverAnswer>;
  readonly logger: Pick<Logger, "info" | "warn">;
  readonly intervalMs?: number;
}

/**
 * Tells everyone in the bridge whether the homeserver is away, and when it is back (#176). It is only asked after a
 * request had no answer, and then regularly until it answers.
 */
export class HomeserverWatch {
  readonly #options: HomeserverWatchOptions;
  readonly #onReturn: (() => void)[] = [];
  #asking: Promise<HomeserverAnswer> | undefined;
  #isAway = false;
  #returnedAt = -Infinity;

  public constructor(options: HomeserverWatchOptions) {
    this.#options = options;
  }

  public get isAway(): boolean {
    return this.#isAway;
  }

  /** It is away, or has been back for less than this time: it may answer some requests before it can do everything. */
  public isUnsteady(ms: number): boolean {
    return this.#isAway || Date.now() - this.#returnedAt < ms;
  }

  /** For the lifetime of the bridge. The listener must not throw. */
  public onReturn(listener: () => void): void {
    this.#onReturn.push(listener);
  }

  /** Whether it carries out a request of the bridge right now. */
  public async isUp(): Promise<boolean> {
    if (this.#isAway) return false;
    this.#asking ??= this.#options.ask().finally(() => (this.#asking = undefined));
    const answer = await this.#asking;
    if (answer === "none" && !this.#isAway) {
      this.#isAway = true;
      void this.#untilReturn();
    }
    return answer === "ok";
  }

  async #untilReturn(): Promise<void> {
    const { ask, logger, intervalMs = 3_000 } = this.#options;
    logger.warn("The homeserver does not answer; what could not be sent waits until it is back");
    do await delay(intervalMs, undefined, { ref: false });
    while ((await ask()) === "none");
    this.#isAway = false;
    this.#returnedAt = Date.now();
    logger.info("The homeserver answers again");
    for (const listener of this.#onReturn) listener();
  }
}

/** Not with the client of the library, which logs every failure itself. */
export async function askHomeserver(address: string, asToken: string, timeoutMs = 10_000): Promise<HomeserverAnswer> {
  try {
    const url = new URL(`${address.replace(/\/$/, "")}/_matrix/client/v3/account/whoami`);
    url.username = url.password = ""; // fetch does not accept them
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${asToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const { user_id: userId, errcode } = (await response.json()) as Record<string, unknown>;
    if (response.ok && typeof userId === "string") return "ok";
    return typeof errcode === "string" ? "refused" : "none";
  } catch {
    return "none";
  }
}
