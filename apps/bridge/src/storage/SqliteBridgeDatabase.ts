import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { schemaStatementsFor } from "./schema.js";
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
    for (const statement of schemaStatementsFor("sqlite")) {
      await this.run(statement);
    }
  }

  public async run(sql: string, parameters: readonly SqlValue[] = []): Promise<void> {
    this.#database.prepare(sql).run(...parameters);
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
