import { randomUUID } from "node:crypto";
import {
  type ReactionDirection,
  type ReactionKey,
  type ReactionRecord,
  type ReactionStore,
  type RecordReactionInput
} from "./reactions.js";
import type { DatabaseDialect } from "./schema.js";
import { optionalString, requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

interface ReactionRow extends SqlRow {
  readonly owner_matrix_user_id: string;
  readonly login_id: string;
  readonly target_threema_message_id: string;
  readonly sender_identity: string;
  readonly emoji: string;
  readonly direction: string;
  readonly matrix_reaction_event_id: string | null;
  readonly timestamp: string;
}

export class SqlReactionStore implements ReactionStore {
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

  public async recordReaction(input: RecordReactionInput): Promise<{ readonly inserted: boolean }> {
    const insertVerb = this.#dialect === "postgres" ? "INSERT INTO reactions" : "INSERT OR IGNORE INTO reactions";
    const onConflict = this.#dialect === "postgres" ? " ON CONFLICT DO NOTHING" : "";
    const { changes } = await this.#executor.run(
      `${insertVerb}
       (id, owner_matrix_user_id, login_id, target_threema_message_id, sender_identity, emoji, direction,
        matrix_reaction_event_id, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${onConflict}`,
      [
        randomUUID(),
        input.ownerMatrixUserId,
        input.loginId,
        input.targetThreemaMessageId,
        input.senderIdentity,
        input.emoji,
        input.direction,
        input.matrixReactionEventId ?? null,
        toIsoTimestamp(this.#now())
      ]
    );
    return { inserted: changes === 1 };
  }

  public async setMatrixReactionEventId(key: ReactionKey, matrixReactionEventId: string): Promise<void> {
    await this.#executor.run(
      `UPDATE reactions SET matrix_reaction_event_id = ?
       WHERE owner_matrix_user_id = ? AND login_id = ? AND target_threema_message_id = ?
         AND sender_identity = ? AND emoji = ?`,
      [
        matrixReactionEventId,
        key.ownerMatrixUserId,
        key.loginId,
        key.targetThreemaMessageId,
        key.senderIdentity,
        key.emoji
      ]
    );
  }

  public async findByContent(key: ReactionKey): Promise<ReactionRecord | undefined> {
    const row = await this.#executor.get<ReactionRow>(
      `SELECT owner_matrix_user_id, login_id, target_threema_message_id, sender_identity, emoji, direction,
              matrix_reaction_event_id, timestamp
       FROM reactions
       WHERE owner_matrix_user_id = ? AND login_id = ? AND target_threema_message_id = ?
         AND sender_identity = ? AND emoji = ?`,
      [key.ownerMatrixUserId, key.loginId, key.targetThreemaMessageId, key.senderIdentity, key.emoji]
    );
    return row === undefined ? undefined : reactionFromRow(row);
  }

  public async findByMatrixReactionEventId(
    ownerMatrixUserId: string,
    loginId: string,
    matrixReactionEventId: string
  ): Promise<ReactionRecord | undefined> {
    const row = await this.#executor.get<ReactionRow>(
      `SELECT owner_matrix_user_id, login_id, target_threema_message_id, sender_identity, emoji, direction,
              matrix_reaction_event_id, timestamp
       FROM reactions
       WHERE owner_matrix_user_id = ? AND login_id = ? AND matrix_reaction_event_id = ?`,
      [ownerMatrixUserId, loginId, matrixReactionEventId]
    );
    return row === undefined ? undefined : reactionFromRow(row);
  }

  public async deleteByContent(key: ReactionKey): Promise<void> {
    await this.#executor.run(
      `DELETE FROM reactions
       WHERE owner_matrix_user_id = ? AND login_id = ? AND target_threema_message_id = ?
         AND sender_identity = ? AND emoji = ?`,
      [key.ownerMatrixUserId, key.loginId, key.targetThreemaMessageId, key.senderIdentity, key.emoji]
    );
  }
}

function reactionFromRow(row: ReactionRow): ReactionRecord {
  return {
    ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
    loginId: requireString(row, "login_id"),
    targetThreemaMessageId: requireString(row, "target_threema_message_id"),
    senderIdentity: requireString(row, "sender_identity"),
    emoji: requireString(row, "emoji"),
    direction: parseDirection(requireString(row, "direction")),
    matrixReactionEventId: optionalString(row, "matrix_reaction_event_id"),
    timestamp: requireDate(row, "timestamp")
  };
}

function parseDirection(value: string): ReactionDirection {
  if (value === "matrix-to-threema" || value === "threema-to-matrix") {
    return value;
  }
  throw new TypeError(`Unknown reaction direction in database: ${value}`);
}
