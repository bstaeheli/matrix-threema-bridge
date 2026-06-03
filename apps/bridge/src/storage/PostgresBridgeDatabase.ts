import { Client } from "pg";
import { MigrationRunner } from "./migrations.js";
import type { SqlExecutor, SqlRow, SqlValue } from "./sql.js";

export class PostgresBridgeDatabase implements SqlExecutor {
  readonly #client: Client;

  private constructor(client: Client) {
    this.#client = client;
  }

  public static async connect(options: {
    readonly connectionString: string;
    readonly schema?: string;
  }): Promise<PostgresBridgeDatabase> {
    const client = new Client({ connectionString: options.connectionString });
    await client.connect();

    if (options.schema !== undefined) {
      assertSafeSchemaName(options.schema);
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${options.schema}`);
      await client.query(`SET search_path TO ${options.schema}, public`);
    }

    return new PostgresBridgeDatabase(client);
  }

  public async migrate(): Promise<void> {
    await new MigrationRunner({ executor: this, dialect: "postgres" }).run();
  }

  public async run(sql: string, parameters: readonly SqlValue[] = []): Promise<{ readonly changes: number }> {
    const res = await this.#client.query(toPostgresSql(sql), [...parameters]);
    return { changes: res.rowCount ?? 0 };
  }

  public async get<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<Row | undefined> {
    const result = await this.#client.query<Record<string, SqlValue>>(toPostgresSql(sql), [...parameters]);
    return result.rows[0] as Row | undefined;
  }

  public async all<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<readonly Row[]> {
    const result = await this.#client.query<Record<string, SqlValue>>(toPostgresSql(sql), [...parameters]);
    return result.rows as Row[];
  }

  public async close(): Promise<void> {
    await this.#client.end();
  }
}

export function toPostgresSql(sql: string): string {
  let parameterIndex = 0;
  return sql.replaceAll("?", () => `$${++parameterIndex}`);
}

function assertSafeSchemaName(schema: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`Unsafe PostgreSQL schema name: ${schema}`);
  }
}
