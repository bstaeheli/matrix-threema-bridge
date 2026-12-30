export type BridgeEventDirection = "matrix-to-threema" | "threema-to-matrix";

export interface BridgeEvent {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly direction: BridgeEventDirection;
  readonly timestamp: Date;
  readonly matrixEventId?: string;
  readonly threemaMessageId?: string;
}

export interface RecordBridgeEventInput {
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly direction: BridgeEventDirection;
  readonly matrixEventId?: string;
  readonly threemaMessageId?: string;
  /** When the event was bridged, if that was not now. The offline backfill starts at the newest one. */
  readonly timestamp?: Date;
}

/** Key for releasing a previously recorded claim (outbound rollback on send failure). */
export type ReleaseEventKey = { readonly matrixEventId: string } | { readonly threemaMessageId: string };

export interface BridgeEventStore {
  /**
   * Insert-or-ignore a bridge event. Returns `{ inserted: true }` when a new row was written,
   * `{ inserted: false }` when an existing row already claimed the same logical key (dedup). A Matrix event
   * that was mirrored from Threema cannot be claimed as "matrix-to-threema": it must not be sent back.
   */
  recordEvent(input: RecordBridgeEventInput): Promise<{ readonly inserted: boolean }>;
  listEvents(ownerMatrixUserId?: string): Promise<readonly BridgeEvent[]>;
  getLatestEventTimestamp(ownerMatrixUserId: string, loginId: string): Promise<Date | undefined>;
  hasEventForThreemaMessage(ownerMatrixUserId: string, loginId: string, threemaMessageId: string): Promise<boolean>;
  hasEventForMatrixMessage(ownerMatrixUserId: string, loginId: string, matrixEventId: string): Promise<boolean>;
  /**
   * Resolve the Threema message id a bridged Matrix event maps to (for targeting an outgoing
   * reaction/redaction at the original Threema message). Returns undefined when unmapped.
   */
  getThreemaMessageIdForMatrixEvent(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string
  ): Promise<string | undefined>;
  /**
   * Resolve the Matrix event id a bridged Threema message maps to (for targeting an incoming
   * reaction/read receipt at the mirrored Matrix event). Returns undefined when unmapped.
   */
  getMatrixEventIdForThreemaMessage(
    ownerMatrixUserId: string,
    loginId: string,
    threemaMessageId: string
  ): Promise<string | undefined>;
  /**
   * Matrix events of this time whose claim for sending to Threema has no message ID, the newest first: they are being
   * sent, the bridge ended while they were, or they are something else, such as a reaction.
   */
  listUnfinishedSends(ownerMatrixUserId: string, loginId: string, from: Date, to: Date): Promise<readonly string[]>;
  /** Attach the Threema message id to a previously recorded outbound claim. */
  attachThreemaMessageId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string,
    threemaMessageId: string
  ): Promise<void>;
  /**
   * Delete the claim identified by the given key (rollback on send failure). By `matrixEventId`, this is only
   * the "matrix-to-threema" claim: a mapping of the same event from Threema stays.
   */
  releaseEvent(ownerMatrixUserId: string, loginId: string, key: ReleaseEventKey): Promise<void>;
}

export class InMemoryBridgeEventStore implements BridgeEventStore {
  readonly #now: () => Date;
  readonly #events: BridgeEvent[] = [];

  public constructor(options: { readonly now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  public async recordEvent(input: RecordBridgeEventInput): Promise<{ readonly inserted: boolean }> {
    const duplicate = this.#events.some((e) => isSameClaim(e, input) || isMirrorOf(e, input));
    if (duplicate) {
      return { inserted: false };
    }
    const event: BridgeEvent = {
      ...input,
      timestamp: input.timestamp ?? this.#now()
    };
    this.#events.push(event);
    return { inserted: true };
  }

  public async listEvents(ownerMatrixUserId?: string): Promise<readonly BridgeEvent[]> {
    if (ownerMatrixUserId === undefined) {
      return [...this.#events];
    }
    return this.#events.filter((e) => e.ownerMatrixUserId === ownerMatrixUserId);
  }

  public async getLatestEventTimestamp(ownerMatrixUserId: string, loginId: string): Promise<Date | undefined> {
    const relevant = this.#events.filter(
      (e) => e.ownerMatrixUserId === ownerMatrixUserId && e.loginId === loginId && e.direction === "threema-to-matrix"
    );
    if (relevant.length === 0) return undefined;
    return relevant.reduce((a, b) => (a.timestamp > b.timestamp ? a : b)).timestamp;
  }

  public async hasEventForThreemaMessage(
    ownerMatrixUserId: string,
    loginId: string,
    threemaMessageId: string
  ): Promise<boolean> {
    return this.#events.some(
      (e) =>
        e.ownerMatrixUserId === ownerMatrixUserId &&
        e.loginId === loginId &&
        e.threemaMessageId === threemaMessageId &&
        e.direction === "threema-to-matrix"
    );
  }

  public async hasEventForMatrixMessage(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string
  ): Promise<boolean> {
    return this.#events.some(
      (e) =>
        e.ownerMatrixUserId === ownerMatrixUserId &&
        e.loginId === loginId &&
        e.matrixEventId === matrixEventId &&
        e.direction === "matrix-to-threema"
    );
  }

  public async getThreemaMessageIdForMatrixEvent(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string
  ): Promise<string | undefined> {
    return this.#events.find(
      (e) =>
        e.ownerMatrixUserId === ownerMatrixUserId &&
        e.loginId === loginId &&
        e.matrixEventId === matrixEventId &&
        e.threemaMessageId !== undefined
    )?.threemaMessageId;
  }

  public async getMatrixEventIdForThreemaMessage(
    ownerMatrixUserId: string,
    loginId: string,
    threemaMessageId: string
  ): Promise<string | undefined> {
    return this.#events.find(
      (e) =>
        e.ownerMatrixUserId === ownerMatrixUserId &&
        e.loginId === loginId &&
        e.threemaMessageId === threemaMessageId &&
        e.matrixEventId !== undefined
    )?.matrixEventId;
  }

  public async listUnfinishedSends(
    ownerMatrixUserId: string,
    loginId: string,
    from: Date,
    to: Date
  ): Promise<readonly string[]> {
    return this.#events
      .filter(
        (e) =>
          e.ownerMatrixUserId === ownerMatrixUserId &&
          e.loginId === loginId &&
          e.direction === "matrix-to-threema" &&
          e.threemaMessageId === undefined &&
          e.timestamp >= from &&
          e.timestamp <= to
      )
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .flatMap(({ matrixEventId }) => matrixEventId ?? []);
  }

  public async attachThreemaMessageId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string,
    threemaMessageId: string
  ): Promise<void> {
    for (let i = 0; i < this.#events.length; i++) {
      const e = this.#events[i]!;
      if (
        e.ownerMatrixUserId === ownerMatrixUserId &&
        e.loginId === loginId &&
        e.matrixEventId === matrixEventId &&
        e.direction === "matrix-to-threema"
      ) {
        this.#events[i] = { ...e, threemaMessageId };
      }
    }
  }

  public async releaseEvent(ownerMatrixUserId: string, loginId: string, key: ReleaseEventKey): Promise<void> {
    for (let i = this.#events.length - 1; i >= 0; i--) {
      const e = this.#events[i]!;
      if (e.ownerMatrixUserId !== ownerMatrixUserId || e.loginId !== loginId) continue;
      if ("matrixEventId" in key && e.matrixEventId === key.matrixEventId && e.direction === "matrix-to-threema") {
        this.#events.splice(i, 1);
      } else if ("threemaMessageId" in key && e.threemaMessageId === key.threemaMessageId) {
        this.#events.splice(i, 1);
      }
    }
  }
}

/** The event to be claimed for sending to Threema was mirrored from there. */
function isMirrorOf(mirror: BridgeEvent, claim: RecordBridgeEventInput): boolean {
  return (
    claim.direction === "matrix-to-threema" &&
    mirror.direction === "threema-to-matrix" &&
    claim.matrixEventId !== undefined &&
    isSameClaim(mirror, { ...claim, direction: mirror.direction, threemaMessageId: undefined })
  );
}

/**
 * Two events collide on the same logical key when they share owner/login/direction and the
 * non-null id that the corresponding partial unique index covers.
 */
function isSameClaim(a: BridgeEvent | RecordBridgeEventInput, b: RecordBridgeEventInput): boolean {
  if (a.ownerMatrixUserId !== b.ownerMatrixUserId || a.loginId !== b.loginId || a.direction !== b.direction) {
    return false;
  }
  if (
    b.threemaMessageId !== undefined &&
    a.threemaMessageId !== undefined &&
    a.threemaMessageId === b.threemaMessageId
  ) {
    return true;
  }
  if (b.matrixEventId !== undefined && a.matrixEventId !== undefined && a.matrixEventId === b.matrixEventId) {
    return true;
  }
  return false;
}
