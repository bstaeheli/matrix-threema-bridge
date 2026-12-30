import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { describeError, HomeserverUnavailableError, wasRefused } from "../matrix/homeserverErrors.js";

const DEFAULT_RETRY_DELAY_MS = 1_000;
/** Longest pause between two attempts, in units of the first one (1 min). */
const MAX_RETRY_FACTOR = 60;
const DEFAULT_MAX_AGE_MS = 10 * 60_000;
const MAX_WAITING = 100;
/**
 * Files wait in the memory of this process, which serves all owners. So during an outage, their size is limited,
 * per owner and altogether. A file is always accepted if no other one is waiting.
 */
const MAX_OWNER_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** An attempt that takes longer than this counts as an outage for the size limits. */
const SLOW_ATTEMPT_MS = 60_000;

export interface OwnEventQueueOptions {
  readonly logger: Pick<Logger, "warn" | "error">;
  /** Shows the owner a text in the management room. */
  readonly notifyOwner: (ownerMatrixUserId: string, body: string) => Promise<void>;
  readonly retryDelayMs?: number;
  readonly maxAgeMs?: number;
}

/** Brings one message or reaction to Matrix. If it throws, it is called again, unless Matrix refused it. */
export type OwnEventTask = () => Promise<void>;

interface OwnerQueue {
  tail: Promise<void>;
  waiting: number;
  /** Size of the waiting files. */
  bytes: number;
  /** Since when the current event is being sent. */
  startedAt: number;
  /** The last attempt failed. */
  failing: boolean;
  dropped: number;
}

/**
 * Brings what owners do in the Threema app to Matrix, one after the other per owner. While the homeserver is
 * unavailable, an event is repeated for a limited time: unlike contacts' messages, own events cannot be
 * found again later, so they only exist in memory here (#125).
 */
export class OwnEventQueue {
  readonly #options: OwnEventQueueOptions;
  readonly #retryDelayMs: number;
  readonly #maxAgeMs: number;
  readonly #owners = new Map<string, OwnerQueue>();
  readonly #stopping = new AbortController();

  public constructor(options: OwnEventQueueOptions) {
    this.#options = options;
    this.#retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.#maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  /** `bytes` is the size of the file, if there is one. */
  public add(ownerMatrixUserId: string, task: OwnEventTask, bytes = 0): void {
    let queue = this.#owners.get(ownerMatrixUserId);
    if (queue === undefined) {
      queue = { tail: Promise.resolve(), waiting: 0, bytes: 0, startedAt: 0, failing: false, dropped: 0 };
      this.#owners.set(ownerMatrixUserId, queue);
    }
    if (queue.waiting >= MAX_WAITING) {
      this.#drop(ownerMatrixUserId, queue, "too many are waiting");
      return;
    }
    if (bytes > 0 && this.#isStuck(queue) && !this.#hasRoomFor(bytes, queue)) {
      this.#drop(ownerMatrixUserId, queue, "too large files are waiting");
      return;
    }
    const owner = queue;
    const deadline = Date.now() + this.#maxAgeMs;
    owner.waiting++;
    owner.bytes += bytes;
    owner.tail = owner.tail.then(async () => {
      owner.startedAt = Date.now();
      await this.#run(ownerMatrixUserId, owner, task, deadline);
      owner.waiting--;
      owner.bytes -= bytes;
    });
  }

  /** While everything works, many files at once are only there for a short time. */
  #isStuck({ failing, waiting, startedAt }: OwnerQueue): boolean {
    return waiting > 0 && (failing || Date.now() - startedAt > SLOW_ATTEMPT_MS);
  }

  #hasRoomFor(bytes: number, queue: OwnerQueue): boolean {
    let total = 0;
    for (const owner of this.#owners.values()) total += owner.bytes;
    return (
      (queue.bytes === 0 || queue.bytes + bytes <= MAX_OWNER_BYTES) && (total === 0 || total + bytes <= MAX_TOTAL_BYTES)
    );
  }

  /** For the shutdown: nothing is sent any more, and no pause is waited for. */
  public stop(): void {
    const waiting = Array.from(this.#owners.values(), (queue) => queue.waiting).reduce((a, b) => a + b, 0);
    if (waiting > 0) this.#options.logger.warn({ waiting }, "Own Threema events are lost by the shutdown");
    this.#stopping.abort();
  }

  /** Never rejects. */
  async #run(ownerMatrixUserId: string, queue: OwnerQueue, task: OwnEventTask, deadline: number): Promise<void> {
    const { signal } = this.#stopping;
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        await task();
        queue.failing = false;
        return;
      } catch (err) {
        queue.failing = !wasRefused(err);
        if (!queue.failing) {
          this.#options.logger.error({ err, ownerMatrixUserId }, "Matrix refused an own Threema event");
          return;
        }
        if (signal.aborted) return;
        this.#options.logger.warn(
          { ...describeError(err), ownerMatrixUserId, attempt },
          "Own Threema event not in Matrix yet"
        );
        const timeLeft = deadline - Date.now();
        // Checked after the attempt: an event that waited behind others for that long gets one too.
        if (timeLeft <= 0) {
          this.#drop(ownerMatrixUserId, queue, "it could not be sent for too long");
          return;
        }
        const pause = Math.max(
          this.#retryDelayMs * Math.min(2 ** attempt, MAX_RETRY_FACTOR),
          (err instanceof HomeserverUnavailableError ? err.retryAfterMs : undefined) ?? 0
        );
        await this.#pause(Math.min(pause, timeLeft));
      }
    }
  }

  async #pause(ms: number): Promise<void> {
    await delay(ms, undefined, { signal: this.#stopping.signal, ref: false }).catch(() => {}); // only if stopped
  }

  #drop(ownerMatrixUserId: string, queue: OwnerQueue, reason: string): void {
    this.#options.logger.error({ ownerMatrixUserId, reason }, "Own Threema event dropped; it stays missing in Matrix");
    if (queue.dropped++ === 0) void this.#report(ownerMatrixUserId, queue);
  }

  /** One notice for all events of an outage, as soon as the homeserver accepts it. */
  async #report(ownerMatrixUserId: string, queue: OwnerQueue): Promise<void> {
    while (!this.#stopping.signal.aborted) {
      await this.#pause(this.#retryDelayMs * MAX_RETRY_FACTOR);
      if (this.#stopping.signal.aborted || (queue.failing && queue.waiting > 0)) continue; // still unavailable
      const { dropped } = queue;
      try {
        await this.#options.notifyOwner(
          ownerMatrixUserId,
          "⚠️ Your homeserver was unavailable for too long. Missing in Matrix because of that: " +
            `${dropped} of your messages or reactions from the Threema app. Your contacts received them.`
        );
      } catch (err) {
        this.#options.logger.warn(
          { ...describeError(err), ownerMatrixUserId },
          "Could not report dropped own Threema events yet"
        );
        continue;
      }
      queue.dropped -= dropped;
      if (queue.dropped === 0) return;
    }
  }
}
