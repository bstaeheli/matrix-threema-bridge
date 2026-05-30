import { randomUUID } from "node:crypto";
import {
  type BridgeEvent,
  type BridgeEventDirection,
  type BridgeEventStore,
  type RecordBridgeEventInput
} from "./events.js";
import { optionalString, requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

interface BridgeEventRow extends SqlRow {
  readonly owner_matrix_user_id: string;
  readonly login_id: string;
  readonly direction: string;
  readonly timestamp: string;
  readonly matrix_event_id: string | null;
  readonly threema_message_id: string | null;
}

export class SqlBridgeEventStore implements BridgeEventStore {
  readonly #executor: SqlExecutor;
  readonly #now: () => Date;

  public constructor(options: { readonly executor: SqlExecutor; readonly now?: () => Date }) {
    this.#executor = options.executor;
    this.#now = options.now ?? (() => new Date());
  }

  public async recordEvent(input: RecordBridgeEventInput): Promise<BridgeEvent> {
    const event: BridgeEvent = { ...input, timestamp: this.#now() };
    await this.#executor.run(
      `INSERT INTO events
       (event_id, owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        event.ownerMatrixUserId,
        event.loginId,
        event.threemaMessageId ?? null,
        event.matrixEventId ?? null,
        event.direction,
        toIsoTimestamp(event.timestamp)
      ]
    );
    return event;
  }

  public async listEvents(): Promise<readonly BridgeEvent[]> {
    const rows = await this.#executor.all<BridgeEventRow>(
      `SELECT owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp
       FROM events
       ORDER BY timestamp ASC`
    );
    return rows.map(eventFromRow);
  }
}

function eventFromRow(row: BridgeEventRow): BridgeEvent {
  return {
    ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
    loginId: requireString(row, "login_id"),
    direction: parseDirection(requireString(row, "direction")),
    timestamp: requireDate(row, "timestamp"),
    matrixEventId: optionalString(row, "matrix_event_id"),
    threemaMessageId: optionalString(row, "threema_message_id")
  };
}

function parseDirection(value: string): BridgeEventDirection {
  if (value === "matrix-to-threema" || value === "threema-to-matrix") {
    return value;
  }
  throw new TypeError(`Unknown bridge event direction in database: ${value}`);
}
