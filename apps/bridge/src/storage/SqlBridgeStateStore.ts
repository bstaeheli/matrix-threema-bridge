import type { BridgeStateStore, OwnedBridgeState } from "./bridge-state.js";
import { requireString, toIsoTimestamp, type SqlExecutor, type SqlRow } from "./sql.js";

interface BridgeStateRow extends SqlRow {
  readonly value: string;
}

/** SQL-backed {@link BridgeStateStore} over the existing `bridge_state` baseline table. */
export class SqlBridgeStateStore implements BridgeStateStore {
  readonly #executor: SqlExecutor;
  readonly #now: () => Date;

  public constructor(options: { readonly executor: SqlExecutor; readonly now?: () => Date }) {
    this.#executor = options.executor;
    this.#now = options.now ?? (() => new Date());
  }

  public async get(ownerMatrixUserId: string, loginId: string, key: string): Promise<string | undefined> {
    const row = await this.#executor.get<BridgeStateRow>(
      `SELECT value FROM bridge_state
       WHERE owner_matrix_user_id = ? AND login_id = ? AND key = ?`,
      [ownerMatrixUserId, loginId, key]
    );
    return row === undefined ? undefined : requireString(row, "value");
  }

  public async set(ownerMatrixUserId: string, loginId: string, key: string, value: string): Promise<void> {
    const timestamp = toIsoTimestamp(this.#now());
    const existing = await this.get(ownerMatrixUserId, loginId, key);
    if (existing === undefined) {
      await this.#executor.run(
        `INSERT INTO bridge_state (owner_matrix_user_id, login_id, key, value, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [ownerMatrixUserId, loginId, key, value, timestamp]
      );
      return;
    }
    await this.#executor.run(
      `UPDATE bridge_state SET value = ?, updated_at = ?
       WHERE owner_matrix_user_id = ? AND login_id = ? AND key = ?`,
      [value, timestamp, ownerMatrixUserId, loginId, key]
    );
  }

  public async delete(ownerMatrixUserId: string, loginId: string, key: string): Promise<void> {
    await this.#executor.run(
      `DELETE FROM bridge_state
       WHERE owner_matrix_user_id = ? AND login_id = ? AND key = ?`,
      [ownerMatrixUserId, loginId, key]
    );
  }

  public async list(loginId: string, key: string): Promise<readonly OwnedBridgeState[]> {
    const rows = await this.#executor.all<BridgeStateRow>(
      `SELECT owner_matrix_user_id, value FROM bridge_state
       WHERE login_id = ? AND key = ?
       ORDER BY owner_matrix_user_id`,
      [loginId, key]
    );
    return rows.map((row) => ({
      ownerMatrixUserId: requireString(row, "owner_matrix_user_id"),
      value: requireString(row, "value")
    }));
  }
}
