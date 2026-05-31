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
}

export interface BridgeEventStore {
  recordEvent(input: RecordBridgeEventInput): Promise<BridgeEvent>;
  listEvents(): Promise<readonly BridgeEvent[]>;
  getLatestEventTimestamp(ownerMatrixUserId: string, loginId: string): Promise<Date | undefined>;
  hasEventForThreemaMessage(threemaMessageId: string): Promise<boolean>;
}

export class InMemoryBridgeEventStore implements BridgeEventStore {
  readonly #now: () => Date;
  readonly #events: BridgeEvent[] = [];

  public constructor(options: { readonly now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  public async recordEvent(input: RecordBridgeEventInput): Promise<BridgeEvent> {
    const event: BridgeEvent = {
      ...input,
      timestamp: this.#now()
    };
    this.#events.push(event);
    return event;
  }

  public async listEvents(): Promise<readonly BridgeEvent[]> {
    return [...this.#events];
  }

  public async getLatestEventTimestamp(ownerMatrixUserId: string, loginId: string): Promise<Date | undefined> {
    const relevant = this.#events.filter(
      e => e.ownerMatrixUserId === ownerMatrixUserId && e.loginId === loginId && e.direction === "threema-to-matrix"
    );
    if (relevant.length === 0) return undefined;
    return relevant.reduce((a, b) => (a.timestamp > b.timestamp ? a : b)).timestamp;
  }

  public async hasEventForThreemaMessage(threemaMessageId: string): Promise<boolean> {
    return this.#events.some(e => e.threemaMessageId === threemaMessageId);
  }
}
