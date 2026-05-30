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
}
