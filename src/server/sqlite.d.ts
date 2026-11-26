// The starter's Node 20 typings predate the SQLite module. The app runs on Node 24+.
declare module "node:sqlite" {
  type Value = string | number | bigint | Uint8Array | null;
  type Row = Record<string, Value>;

  export class DatabaseSync {
    constructor(path: string);
    function(name: string, options: { deterministic: boolean }, callback: (...args: Value[]) => Value): void;
    exec(sql: string): void;
    prepare(sql: string): {
      get(...params: Value[]): Row | undefined;
      all(...params: Value[]): Row[];
      iterate(...params: Value[]): IterableIterator<Row>;
      run(...params: Value[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    };
    close(): void;
  }
}
