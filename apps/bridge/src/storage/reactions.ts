export type ReactionDirection = "matrix-to-threema" | "threema-to-matrix";

/**
 * Sentinel `sender_identity` for reactions the bridge applies on Threema on behalf of the Matrix
 * owner (matrix-to-threema). It is not a valid 8-char Threema identity, so it never collides with a
 * real remote reactor's threema-to-matrix row sharing the same target message + emoji.
 */
export const MATRIX_SELF_REACTOR = "@matrix-self";

/**
 * Logical identity of a single reaction: who reacted, with which emoji, on which Threema message.
 * Unique per (owner, login, target, sender, emoji) — the same person cannot apply the same emoji
 * twice to the same message.
 */
export interface ReactionKey {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  /** The Threema message id the reaction targets. */
  readonly targetThreemaMessageId: string;
  /** Threema identity of the reactor (the bridge's own identity for matrix-to-threema reactions). */
  readonly senderIdentity: string;
  readonly emoji: string;
}

export interface ReactionRecord extends ReactionKey {
  readonly direction: ReactionDirection;
  /** The `m.reaction` Matrix event id (set after the reaction is mirrored into Matrix, or the
   * originating Matrix reaction event for matrix-to-threema). Used to redact/withdraw later. */
  readonly matrixReactionEventId?: string;
  readonly timestamp: Date;
}

export interface RecordReactionInput extends ReactionKey {
  readonly direction: ReactionDirection;
  readonly matrixReactionEventId?: string;
}

export interface ReactionStore {
  /**
   * Insert-or-ignore a reaction row. Returns `{ inserted: true }` when a new row was written,
   * `{ inserted: false }` when an existing row already claimed the same logical key (dedup across
   * observer re-fires / restart).
   */
  recordReaction(input: RecordReactionInput): Promise<{ readonly inserted: boolean }>;
  /** Attach (or overwrite) the Matrix reaction event id for a previously recorded reaction. */
  setMatrixReactionEventId(key: ReactionKey, matrixReactionEventId: string): Promise<void>;
  findByContent(key: ReactionKey): Promise<ReactionRecord | undefined>;
  findByMatrixReactionEventId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixReactionEventId: string
  ): Promise<ReactionRecord | undefined>;
  deleteByContent(key: ReactionKey): Promise<void>;
}

function sameKey(a: ReactionKey, b: ReactionKey): boolean {
  return (
    a.ownerMatrixUserId === b.ownerMatrixUserId &&
    a.loginId === b.loginId &&
    a.targetThreemaMessageId === b.targetThreemaMessageId &&
    a.senderIdentity === b.senderIdentity &&
    a.emoji === b.emoji
  );
}

export class InMemoryReactionStore implements ReactionStore {
  readonly #now: () => Date;
  readonly #rows: ReactionRecord[] = [];

  public constructor(options: { readonly now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  public async recordReaction(input: RecordReactionInput): Promise<{ readonly inserted: boolean }> {
    if (this.#rows.some((r) => sameKey(r, input))) {
      return { inserted: false };
    }
    this.#rows.push({ ...input, timestamp: this.#now() });
    return { inserted: true };
  }

  public async setMatrixReactionEventId(key: ReactionKey, matrixReactionEventId: string): Promise<void> {
    for (let i = 0; i < this.#rows.length; i++) {
      if (sameKey(this.#rows[i]!, key)) {
        this.#rows[i] = { ...this.#rows[i]!, matrixReactionEventId };
      }
    }
  }

  public async findByContent(key: ReactionKey): Promise<ReactionRecord | undefined> {
    return this.#rows.find((r) => sameKey(r, key));
  }

  public async findByMatrixReactionEventId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixReactionEventId: string
  ): Promise<ReactionRecord | undefined> {
    return this.#rows.find(
      (r) =>
        r.ownerMatrixUserId === ownerMatrixUserId &&
        r.loginId === loginId &&
        r.matrixReactionEventId === matrixReactionEventId
    );
  }

  public async deleteByContent(key: ReactionKey): Promise<void> {
    for (let i = this.#rows.length - 1; i >= 0; i--) {
      if (sameKey(this.#rows[i]!, key)) {
        this.#rows.splice(i, 1);
      }
    }
  }
}
