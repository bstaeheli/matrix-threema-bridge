import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MigrationRunner, type MigrationTransaction } from "./migrations.js";
import type { SqlExecutor, SqlRow, SqlValue } from "./sql.js";

export class SqliteBridgeDatabase implements SqlExecutor {
  readonly #database: DatabaseSync;

  private constructor(database: DatabaseSync) {
    this.#database = database;
  }

  public static async open(location: string): Promise<SqliteBridgeDatabase> {
    if (location !== ":memory:") {
      await mkdir(path.dirname(path.resolve(location)), { recursive: true });
    }

    const database = new DatabaseSync(location);
    database.exec("PRAGMA foreign_keys = ON");
    return new SqliteBridgeDatabase(database);
  }

  public async migrate(): Promise<void> {
    // `node:sqlite` runs transaction-control statements through `exec`, not prepared
    // statements, so we drive BEGIN/COMMIT/ROLLBACK that way rather than via `run`.
    const transaction: MigrationTransaction = {
      begin: async () => this.#database.exec("BEGIN"),
      commit: async () => this.#database.exec("COMMIT"),
      rollback: async () => this.#database.exec("ROLLBACK")
    };
    await new MigrationRunner({ executor: this, dialect: "sqlite", transaction }).run();
  }

  /**
   * Runs `fn` inside a single transaction. SQLite uses one connection, so the `tx` executor is
   * this same instance; statements issued through it commit together or roll back together if
   * `fn` throws. Not re-entrant — SQLite does not support nested `BEGIN`.
   */
  public async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    this.#database.exec("BEGIN");
    try {
      const result = await fn(this);
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // ignore — surface the original error below
      }
      throw error;
    }
  }

  public async run(sql: string, parameters: readonly SqlValue[] = []): Promise<{ readonly changes: number }> {
    const info = this.#database.prepare(sql).run(...parameters);
    return { changes: Number(info.changes) };
  }

  public async get<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<Row | undefined> {
    const row = this.#database.prepare(sql).get(...parameters);
    return row as Row | undefined;
  }

  public async all<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<readonly Row[]> {
    const rows = this.#database.prepare(sql).all(...parameters);
    return rows as Row[];
  }

  public close(): void {
    this.#database.close();
  }
}
