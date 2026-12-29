import { setTimeout as delay } from "node:timers/promises";

/** Runs the tasks of a room one after the other. Rooms do not wait for each other. */
export class RoomEventQueue {
  /** Per room, when the newest task lets the next one start. */
  readonly #tails = new Map<string, Promise<void>>();

  /** The next task starts when this one is over, or when it calls `release`. */
  public run<T>(roomId: string, task: (release: () => void) => Promise<T>): Promise<T> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const result = (this.#tails.get(roomId) ?? Promise.resolve()).then(() => task(release)).finally(release);
    this.#tails.set(roomId, released);
    void released.then(() => {
      if (this.#tails.get(roomId) === released) this.#tails.delete(roomId);
    });
    return result;
  }

  /** Waits for all tasks that are there now, but not longer than this. False if some are left. */
  public async finish(timeoutMs: number): Promise<boolean> {
    const timer = new AbortController();
    const finished = Promise.all(this.#tails.values()).then(() => true);
    const timeout = delay(timeoutMs, false, { signal: timer.signal }).catch(() => false);
    try {
      return await Promise.race([finished, timeout]);
    } finally {
      timer.abort();
    }
  }
}
