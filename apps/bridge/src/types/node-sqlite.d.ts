declare module "node:sqlite" {
  export type SqliteValue = string | number | bigint | Uint8Array | null;

  export class DatabaseSync {
    public constructor(location: string);
    public close(): void;
    public exec(sql: string): void;
    public prepare(sql: string): StatementSync;
  }

  export class StatementSync {
    public run(...anonymousParameters: readonly SqliteValue[]): void;
    public get(...anonymousParameters: readonly SqliteValue[]): Record<string, SqliteValue> | undefined;
    public all(...anonymousParameters: readonly SqliteValue[]): Array<Record<string, SqliteValue>>;
  }
}
