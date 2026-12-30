declare module "sql.js" {
  export type SqlJsBindParams = readonly (number | string | Uint8Array | null)[];

  export interface SqlJsStatement {
    bind(values?: SqlJsBindParams): boolean;
    step(): boolean;
    get(params?: SqlJsBindParams): unknown[];
    getColumnNames(): string[];
    free(): boolean;
  }

  export interface SqlJsDatabase {
    run(sql: string, params?: SqlJsBindParams): SqlJsDatabase;
    exec(sql: string, params?: SqlJsBindParams): { columns: string[]; values: unknown[][] }[];
    prepare(sql: string, params?: SqlJsBindParams): SqlJsStatement;
    getRowsModified(): number;
    close(): void;
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Buffer | null) => SqlJsDatabase;
  }

  export interface InitSqlJsConfig {
    locateFile?: (filename: string, prefix?: string) => string;
    wasmBinary?: ArrayBuffer | Uint8Array;
  }

  export type InitSqlJsFn = (config?: InitSqlJsConfig) => Promise<SqlJsStatic>;

  const initSqlJs: InitSqlJsFn;
  export default initSqlJs;
}
