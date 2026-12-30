declare module "sql.js/dist/sql-asm.js" {
  export type SqlJsValue = number | string | Uint8Array | null;

  export interface SqlJsStatement {
    bind(values?: readonly SqlJsValue[]): boolean;
    step(): boolean;
    get(params?: readonly SqlJsValue[]): SqlJsValue[];
    getColumnNames(): string[];
    reset(): void;
    free(): boolean;
  }

  export interface SqlJsDatabase {
    run(sql: string, params?: readonly SqlJsValue[]): SqlJsDatabase;
    exec(sql: string): Array<{ readonly columns: string[]; readonly values: SqlJsValue[][] }>;
    prepare(sql: string, params?: readonly SqlJsValue[]): SqlJsStatement;
    getRowsModified(): number;
    export(): Uint8Array;
    close(): void;
  }

  export interface SqlJsStatic {
    readonly Database: new (data?: ArrayLike<number> | Uint8Array | null) => SqlJsDatabase;
  }

  export default function initSqlJs(): Promise<SqlJsStatic>;
}
