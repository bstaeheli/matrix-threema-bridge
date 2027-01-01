import { randomUUID } from "node:crypto";
import {
  type BridgeEvent,
  type BridgeEventDirection,
  type BridgeEventStore,
  type RecordBridgeEventInput,
  type ReleaseEventKey
} from "./events.js";
import type { DatabaseDialect } from "./schema.js";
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
  readonly #dialect: DatabaseDialect;
  readonly #now: () => Date;

  public constructor(options: {
    readonly executor: SqlExecutor;
    readonly dialect?: DatabaseDialect;
    readonly now?: () => Date;
  }) {
    this.#executor = options.executor;
    this.#dialect = options.dialect ?? "sqlite";
    this.#now = options.now ?? (() => new Date());
  }

  public async recordEvent(input: RecordBridgeEventInput): Promise<{ readonly inserted: boolean }> {
    const insertVerb = this.#dialect === "postgres" ? "INSERT INTO events" : "INSERT OR IGNORE INTO events";
    const onConflict = this.#dialect === "postgres" ? " ON CONFLICT DO NOTHING" : "";
    // In the same statement, to leave no gap after a separate lookup. PostgreSQL still does not see a mapping
    // that another connection stores at the same moment. That is harmless: events with the marker of this
    // bridge are recognized before the claim (AppServiceTextMessageRouter.acceptMirrored).
    const isOutbound = input.direction === "matrix-to-threema" && input.matrixEventId !== undefined;
    const unlessMirrored = isOutbound
      ? ` WHERE NOT EXISTS (
           SELECT 1 FROM events
           WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_event_id = ? AND direction = 'threema-to-matrix'
         )`
      : "";
    const { changes } = await this.#executor.run(
      `${insertVerb}
       (event_id, owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp)
       SELECT ?, ?, ?, ?, ?, ?, ?${unlessMirrored}${onConflict}`,
      [
        randomUUID(),
        input.ownerMatrixUserId,
        input.loginId,
        input.threemaMessageId ?? null,
        input.matrixEventId ?? null,
        input.direction,
        toIsoTimestamp(input.timestamp ?? this.#now()),
        ...(isOutbound ? [input.ownerMatrixUserId, input.loginId, input.matrixEventId] : [])
      ]
    );
    return { inserted: changes === 1 };
  }

  public async listEvents(ownerMatrixUserId?: string): Promise<readonly BridgeEvent[]> {
    if (ownerMatrixUserId === undefined) {
      const rows = await this.#executor.all<BridgeEventRow>(
        `SELECT owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp
         FROM events
         ORDER BY timestamp ASC`
      );
      return rows.map(eventFromRow);
    }
    const rows = await this.#executor.all<BridgeEventRow>(
      `SELECT owner_matrix_user_id, login_id, threema_message_id, matrix_event_id, direction, timestamp
       FROM events
       WHERE owner_matrix_user_id = ?
       ORDER BY timestamp ASC`,
      [ownerMatrixUserId]
    );
    return rows.map(eventFromRow);
  }

  public async getLatestEventTimestamp(ownerMatrixUserId: string, loginId: string): Promise<Date | undefined> {
    const row = await this.#executor.get<{ readonly max_ts: string | null }>(
      `SELECT MAX(timestamp) AS max_ts FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND direction = 'threema-to-matrix'`,
      [ownerMatrixUserId, loginId]
    );
    if (row === undefined || row.max_ts === null || row.max_ts === undefined) return undefined;
    return new Date(row.max_ts);
  }

  public async hasEventForThreemaMessage(
    ownerMatrixUserId: string,
    loginId: string,
    threemaMessageId: string
  ): Promise<boolean> {
    const row = await this.#executor.get<{ readonly cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_message_id = ?
         AND direction = 'threema-to-matrix'`,
      [ownerMatrixUserId, loginId, threemaMessageId]
    );
    return (row?.cnt ?? 0) > 0;
  }

  public async hasEventForMatrixMessage(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string
  ): Promise<boolean> {
    const row = await this.#executor.get<{ readonly cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_event_id = ?
         AND direction = 'matrix-to-threema'`,
      [ownerMatrixUserId, loginId, matrixEventId]
    );
    return (row?.cnt ?? 0) > 0;
  }

  public async getThreemaMessageIdForMatrixEvent(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string
  ): Promise<string | undefined> {
    const row = await this.#executor.get<{ readonly threema_message_id: string | null }>(
      `SELECT threema_message_id FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_event_id = ?
         AND threema_message_id IS NOT NULL
       LIMIT 1`,
      [ownerMatrixUserId, loginId, matrixEventId]
    );
    return row?.threema_message_id ?? undefined;
  }

  public async getMatrixEventIdForThreemaMessage(
    ownerMatrixUserId: string,
    loginId: string,
    threemaMessageId: string
  ): Promise<string | undefined> {
    const row = await this.#executor.get<{ readonly matrix_event_id: string | null }>(
      `SELECT matrix_event_id FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_message_id = ?
         AND matrix_event_id IS NOT NULL
       LIMIT 1`,
      [ownerMatrixUserId, loginId, threemaMessageId]
    );
    return row?.matrix_event_id ?? undefined;
  }

  public async listUnfinishedSends(
    ownerMatrixUserId: string,
    loginId: string,
    from: Date,
    to: Date
  ): Promise<readonly string[]> {
    const rows = await this.#executor.all<{ readonly matrix_event_id: string }>(
      `SELECT matrix_event_id FROM events
       WHERE owner_matrix_user_id = ? AND login_id = ? AND direction = 'matrix-to-threema'
         AND threema_message_id IS NULL AND matrix_event_id IS NOT NULL
         AND timestamp >= ? AND timestamp <= ?
       ORDER BY timestamp DESC`,
      [ownerMatrixUserId, loginId, toIsoTimestamp(from), toIsoTimestamp(to)]
    );
    return rows.map((row) => row.matrix_event_id);
  }

  public async attachThreemaMessageId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixEventId: string,
    threemaMessageId: string
  ): Promise<void> {
    await this.#executor.run(
      `UPDATE events SET threema_message_id = ?
       WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_event_id = ?
         AND direction = 'matrix-to-threema'`,
      [threemaMessageId, ownerMatrixUserId, loginId, matrixEventId]
    );
  }

  public async releaseEvent(ownerMatrixUserId: string, loginId: string, key: ReleaseEventKey): Promise<void> {
    if ("matrixEventId" in key) {
      await this.#executor.run(
        `DELETE FROM events
         WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_event_id = ?
           AND direction = 'matrix-to-threema'`,
        [ownerMatrixUserId, loginId, key.matrixEventId]
      );
    } else {
      await this.#executor.run(
        `DELETE FROM events
         WHERE owner_matrix_user_id = ? AND login_id = ? AND threema_message_id = ?`,
        [ownerMatrixUserId, loginId, key.threemaMessageId]
      );
    }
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
