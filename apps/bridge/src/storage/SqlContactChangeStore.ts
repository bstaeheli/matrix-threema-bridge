import { optionalString, requireDate, requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

export type ContactChangeKind = "apply" | "withdraw" | "edit" | "delete";

/** A reaction ("apply", "withdraw"), edit or deletion by a contact that is not in Matrix yet. */
export interface ContactChange {
  /** Unique, so that Matrix does not carry out the same reaction twice. */
  readonly changeId: string;
  readonly ownerMatrixUserId: string;
  readonly loginId: string;
  readonly threemaConversationId: string;
  readonly threemaMessageId: string;
  readonly senderIdentity: string;
  readonly kind: ContactChangeKind;
  /** Only for reactions. */
  readonly emoji?: string;
  readonly createdAt: Date;
}

/** The new text of an edit is left out on purpose: it is in Threema's profile. */
export class SqlContactChangeStore {
  readonly #executor: SqlExecutor;

  public constructor(options: { readonly executor: SqlExecutor }) {
    this.#executor = options.executor;
  }

  public async add(change: ContactChange): Promise<void> {
    await this.#executor.run(
      `INSERT INTO contact_changes
       (change_id, owner_matrix_user_id, login_id, threema_conversation_id, threema_message_id, sender_identity,
        kind, emoji, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change.changeId,
        change.ownerMatrixUserId,
        change.loginId,
        change.threemaConversationId,
        change.threemaMessageId,
        change.senderIdentity,
        change.kind,
        change.emoji ?? null,
        toIsoTimestamp(change.createdAt)
      ]
    );
  }

  public async delete(changeId: string): Promise<void> {
    await this.#executor.run(`DELETE FROM contact_changes WHERE change_id = ?`, [changeId]);
  }

  /** The oldest first. */
  public async list(ownerMatrixUserId: string, loginId: string): Promise<readonly ContactChange[]> {
    const rows = await this.#executor.all<SqlRow>(
      `SELECT change_id, owner_matrix_user_id, login_id, threema_conversation_id, threema_message_id, sender_identity,
              kind, emoji, created_at
       FROM contact_changes
       WHERE owner_matrix_user_id = ? AND login_id = ?
       ORDER BY created_at`,
      [ownerMatrixUserId, loginId]
    );
    return rows.map((row) => ({
      changeId: requireString(row, "change_id"),
      ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
      loginId: requireString(row, "login_id"),
      threemaConversationId: requireString(row, "threema_conversation_id"),
      threemaMessageId: requireString(row, "threema_message_id"),
      senderIdentity: requireString(row, "sender_identity"),
      kind: parseKind(requireString(row, "kind")),
      emoji: optionalString(row, "emoji"),
      createdAt: requireDate(row, "created_at")
    }));
  }
}

function parseKind(value: string): ContactChangeKind {
  if (value === "apply" || value === "withdraw" || value === "edit" || value === "delete") return value;
  throw new TypeError(`Unknown kind of change in database: ${value}`);
}
