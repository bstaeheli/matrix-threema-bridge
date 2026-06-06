import { Pool, type PoolClient, type PoolConfig } from "pg";
import type { Logger } from "pino";
import { MigrationRunner, type MigrationTransaction } from "./migrations.js";
import type { SqlExecutor, SqlRow, SqlValue } from "./sql.js";

/**
 * PostgreSQL-backed {@link SqlExecutor} over a `pg.Pool`.
 *
 * Using a pool (rather than a single `pg.Client`) gives us connection health checks and
 * transparent reconnect: when a pooled connection drops, `pg` discards it and the next query
 * transparently runs on a fresh one — no process restart required (review finding ARC-05).
 * The trade-off is that successive `run`/`get`/`all` calls may land on *different* connections,
 * so anything that depends on per-connection session state must pin a connection:
 *  - the per-connection `search_path` is set once for every connection via the libpq
 *    `options` startup parameter, so it survives reconnects;
 *  - migrations and {@link transaction} check out a single client and run all their statements
 *    (including `BEGIN`/`COMMIT`/`ROLLBACK`) on it.
 */
export class PostgresBridgeDatabase implements SqlExecutor {
  readonly #pool: Pool;

  private constructor(pool: Pool) {
    this.#pool = pool;
  }

  public static async connect(options: {
    readonly connectionString: string;
    readonly schema?: string;
    readonly logger?: Logger;
  }): Promise<PostgresBridgeDatabase> {
    const poolConfig: PoolConfig = { connectionString: options.connectionString };

    if (options.schema !== undefined) {
      assertSafeSchemaName(options.schema);
      // Apply the search_path at connection startup so *every* pooled connection — including
      // ones created after a reconnect — sees the schema, without a per-query `SET`.
      poolConfig.options = `-c search_path=${options.schema},public`;
    }

    const pool = new Pool(poolConfig);

    // An idle pooled connection can emit an asynchronous error (e.g. the server closed it).
    // `pg` has already removed the broken connection by the time this fires and will create a
    // fresh one on the next query, so we only need to surface it — never let it crash the
    // process (an unhandled 'error' on the pool would be fatal).
    pool.on("error", (error) => {
      options.logger?.error({ err: error }, "PostgreSQL pool client error (connection will be recycled)");
    });

    if (options.schema !== undefined) {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${options.schema}`);
    }

    return new PostgresBridgeDatabase(pool);
  }

  public async migrate(): Promise<void> {
    // Migrations must run every statement plus the per-step BEGIN/COMMIT/ROLLBACK on the same
    // connection, so pin one client from the pool for the whole run.
    const client = await this.#pool.connect();
    try {
      const executor = new PinnedPostgresExecutor(client);
      const transaction: MigrationTransaction = {
        begin: async () => {
          await client.query("BEGIN");
        },
        commit: async () => {
          await client.query("COMMIT");
        },
        rollback: async () => {
          await client.query("ROLLBACK");
        }
      };
      await new MigrationRunner({ executor, dialect: "postgres", transaction }).run();
    } finally {
      client.release();
    }
  }

  /**
   * Runs `fn` inside a single transaction on one pinned pool connection. Commits on success,
   * rolls back if `fn` (or the commit) throws, and always returns the connection to the pool.
   * The `tx` handed to `fn` is bound to that same connection — use it (not the outer database)
   * for every statement that must be part of the transaction. Not re-entrant: do not nest.
   */
  public async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    const executor = new PinnedPostgresExecutor(client);
    try {
      await client.query("BEGIN");
      const result = await fn(executor);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // The original error is what callers care about; a rollback that itself fails (e.g. the
      // connection is already gone) must not mask it.
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore — the connection is being discarded anyway
      }
      throw error;
    } finally {
      client.release();
    }
  }

  public async run(sql: string, parameters: readonly SqlValue[] = []): Promise<{ readonly changes: number }> {
    return pgRun(this.#pool, sql, parameters);
  }

  public async get<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<Row | undefined> {
    return pgGet<Row>(this.#pool, sql, parameters);
  }

  public async all<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<readonly Row[]> {
    return pgAll<Row>(this.#pool, sql, parameters);
  }

  public async close(): Promise<void> {
    await this.#pool.end();
  }
}

/** A {@link SqlExecutor} bound to one checked-out pool connection (for migrations/transactions). */
class PinnedPostgresExecutor implements SqlExecutor {
  readonly #client: PoolClient;

  public constructor(client: PoolClient) {
    this.#client = client;
  }

  public async run(sql: string, parameters: readonly SqlValue[] = []): Promise<{ readonly changes: number }> {
    return pgRun(this.#client, sql, parameters);
  }

  public async get<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<Row | undefined> {
    return pgGet<Row>(this.#client, sql, parameters);
  }

  public async all<Row extends SqlRow>(sql: string, parameters: readonly SqlValue[] = []): Promise<readonly Row[]> {
    return pgAll<Row>(this.#client, sql, parameters);
  }
}

async function pgRun(
  queryable: Pool | PoolClient,
  sql: string,
  parameters: readonly SqlValue[]
): Promise<{ readonly changes: number }> {
  const result = await queryable.query(toPostgresSql(sql), [...parameters]);
  return { changes: result.rowCount ?? 0 };
}

async function pgGet<Row extends SqlRow>(
  queryable: Pool | PoolClient,
  sql: string,
  parameters: readonly SqlValue[]
): Promise<Row | undefined> {
  const result = await queryable.query<Record<string, SqlValue>>(toPostgresSql(sql), [...parameters]);
  return result.rows[0] as Row | undefined;
}

async function pgAll<Row extends SqlRow>(
  queryable: Pool | PoolClient,
  sql: string,
  parameters: readonly SqlValue[]
): Promise<readonly Row[]> {
  const result = await queryable.query<Record<string, SqlValue>>(toPostgresSql(sql), [...parameters]);
  return result.rows as Row[];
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
