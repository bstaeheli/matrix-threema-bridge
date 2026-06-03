export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface SqlExecutor {
  run(sql: string, parameters?: readonly SqlValue[]): Promise<{ readonly changes: number }>;
  get<Row extends SqlRow>(sql: string, parameters?: readonly SqlValue[]): Promise<Row | undefined>;
  all<Row extends SqlRow>(sql: string, parameters?: readonly SqlValue[]): Promise<readonly Row[]>;
}

export function requireString(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected SQL column ${key} to be a string`);
  }
  return value;
}

export function optionalString(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new TypeError(`Expected SQL column ${key} to be a string when present`);
  }
  return value;
}

export function requireDate(row: SqlRow, key: string): Date {
  const value = requireString(row, key);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`Expected SQL column ${key} to contain an ISO timestamp`);
  }
  return date;
}

export function toIsoTimestamp(date: Date): string {
  return date.toISOString();
}
