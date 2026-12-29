import type { DatabaseSync as NodeDatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type {
  SqlParamValue,
  SqlQueryExecutor,
  SqlQueryTable,
  SqlRow,
} from "../schema/introspect.js";
import { labelResultColumns, toSqlRow } from "./result-table.js";

/**
 * Global symbol where `grader-lockdown.mjs` installs the pre-captured sealed DB factory
 * before sealing `node:sqlite`.
 */
export const SEALED_MEMORY_DB_SYMBOL = Symbol.for("oide.sealedMemoryDb");

export interface SealedMemoryDbOptions {
  /**
   * Allows strictly read-only schema introspection PRAGMAs
   * (`table_info`, `foreign_key_list`, `index_list`, `table_xinfo`).
   * All other PRAGMAs remain unconditionally denied.
   * @default false
   */
  readonly allowReadOnlyPragmas?: boolean;
  /**
   * Blocks recursive CTEs (`SQLITE_RECURSIVE`) in `setAuthorizer` so infinite
   * recursive queries fail immediately before exhausting VDBE ops.
   * @default false
   */
  readonly blockRecursive?: boolean;
  /** SQLite busy timeout in ms. @default 500 */
  readonly timeout?: number;
  /** Max SQL statement length in bytes. @default 100_000 */
  readonly sqlLength?: number;
  /** Max string/blob length in bytes. @default 1_000_000 */
  readonly length?: number;
  /** Max compiled VDBE opcodes per statement. @default 500_000 */
  readonly vdbeOp?: number;
}

export interface SealedColumnMetadata {
  readonly name: string;
  readonly column: string | null;
  readonly table: string | null;
  readonly database: string | null;
  readonly type: string | null;
}

export interface SealedRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

/**
 * Rows are arrays in column order, because a record would drop columns of the same name.
 * Integers beyond the safe `number` range are returned as `bigint`.
 */
export interface SealedStatement {
  all(...params: readonly SqlParamValue[]): unknown[][];
  allBounded(maxRows: number, ...params: readonly SqlParamValue[]): unknown[][];
  run(...params: readonly SqlParamValue[]): SealedRunResult;
  columns(): readonly SealedColumnMetadata[];
}

export interface SealedMemoryDb {
  exec(sql: string): void;
  prepare(sql: string): SealedStatement;
  /** One-way transition to strictly read-only authorizer (`SELECT`/`READ`/`FUNCTION` only). */
  lockReadOnly(): void;
  close(): void;
}

const READ_ONLY_PRAGMAS = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "table_xinfo",
]);

const BLOCKED_SQLITE_FUNCTIONS = new Set([
  "load_extension",
  "sqlite_compileoption_get",
  "sqlite_compileoption_used",
  "sqlite_log",
  "fts3_tokenizer",
]);

interface NodeSqliteModule {
  readonly DatabaseSync: typeof NodeDatabaseSync;
  readonly constants: {
    readonly SQLITE_OK: number;
    readonly SQLITE_DENY: number;
    readonly SQLITE_SELECT: number;
    readonly SQLITE_READ: number;
    readonly SQLITE_PRAGMA: number;
    readonly SQLITE_ATTACH: number;
    readonly SQLITE_DETACH: number;
    readonly SQLITE_FUNCTION: number;
    readonly SQLITE_RECURSIVE: number;
  };
}

function narrowSafeInteger(value: unknown): unknown {
  return typeof value === "bigint" &&
    value >= Number.MIN_SAFE_INTEGER &&
    value <= Number.MAX_SAFE_INTEGER
    ? Number(value)
    : value;
}

function wrapStatement(stmt: StatementSync): SealedStatement {
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(true);

  const facade = Object.create(null) as {
    all: (...params: readonly SqlParamValue[]) => unknown[][];
    allBounded: (maxRows: number, ...params: readonly SqlParamValue[]) => unknown[][];
    run: (...params: readonly SqlParamValue[]) => SealedRunResult;
    columns: () => readonly SealedColumnMetadata[];
  };

  facade.all = (...params: readonly SqlParamValue[]): unknown[][] => {
    const rows: unknown[][] = [];
    for (const row of stmt.iterate(...(params as unknown as SQLInputValue[]))) {
      const cells = row as unknown as unknown[];
      for (let i = 0; i < cells.length; i += 1) {
        cells[i] = narrowSafeInteger(cells[i]);
      }
      rows.push(cells);
    }
    return rows;
  };

  facade.allBounded = (maxRows: number, ...params: readonly SqlParamValue[]): unknown[][] => {
    const limit = clampInt(maxRows, 500, 1, 10_000);
    const rows: unknown[][] = [];
    for (const row of stmt.iterate(...(params as unknown as SQLInputValue[]))) {
      if (rows.length >= limit) {
        break;
      }
      const cells = row as unknown as unknown[];
      for (let i = 0; i < cells.length; i += 1) {
        cells[i] = narrowSafeInteger(cells[i]);
      }
      rows.push(cells);
    }
    return rows;
  };

  facade.run = (...params: readonly SqlParamValue[]): SealedRunResult => {
    const res = stmt.run(...(params as unknown as SQLInputValue[]));
    const out = Object.create(null) as { changes: number | bigint; lastInsertRowid: number | bigint };
    out.changes = res.changes;
    out.lastInsertRowid = res.lastInsertRowid;
    return Object.freeze(out);
  };

  facade.columns = (): readonly SealedColumnMetadata[] =>
    stmt.columns().map((col) => {
      const meta = Object.create(null) as {
        name: string;
        column: string | null;
        table: string | null;
        database: string | null;
        type: string | null;
      };
      meta.name = col.name;
      meta.column = col.column;
      meta.table = col.table;
      meta.database = col.database;
      meta.type = col.type;
      return Object.freeze(meta);
    });

  return Object.freeze(facade);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Opens an isolated, empirically hardened `:memory:` SQLite database wrapped in a
 * null-prototype frozen facade (`Object.create(null)`).
 *
 * Inside a locked-down Node 26 worker (`--import grader-lockdown.mjs`), this transparently
 * delegates to the pre-captured factory on `globalThis[Symbol.for("oide.sealedMemoryDb")]`
 * without attempting to import `node:sqlite`.
 */
export function openSealedMemoryDb(options?: SealedMemoryDbOptions): SealedMemoryDb {
  const preloaded = (globalThis as Record<symbol, unknown>)[SEALED_MEMORY_DB_SYMBOL];
  if (typeof preloaded === "function") {
    return (preloaded as (opts?: SealedMemoryDbOptions) => SealedMemoryDb)(options);
  }

  const sqlite = process.getBuiltinModule("node:sqlite") as NodeSqliteModule | undefined;
  if (sqlite === undefined) {
    throw new Error("node:sqlite builtin module is unavailable in this Node runtime.");
  }

  const { DatabaseSync, constants } = sqlite;
  const allowReadOnlyPragmas = options?.allowReadOnlyPragmas === true;
  const blockRecursive = options?.blockRecursive === true;
  let readOnly = false;

  const rawDb = new DatabaseSync(":memory:", {
    allowExtension: false,
    defensive: true,
    timeout: clampInt(options?.timeout, 500, 1, 5_000),
    limits: {
      attach: 0,
      sqlLength: clampInt(options?.sqlLength, 100_000, 1, 250_000),
      length: clampInt(options?.length, 1_000_000, 1, 4_000_000),
      vdbeOp: clampInt(options?.vdbeOp, 500_000, 1, 1_000_000),
    },
  });

  rawDb.setAuthorizer((actionCode, arg1, arg2) => {
    if (
      actionCode === constants.SQLITE_FUNCTION &&
      typeof arg2 === "string" &&
      BLOCKED_SQLITE_FUNCTIONS.has(arg2.toLowerCase())
    ) {
      return constants.SQLITE_DENY;
    }
    if (readOnly) {
      if (
        actionCode === constants.SQLITE_SELECT ||
        actionCode === constants.SQLITE_READ ||
        actionCode === constants.SQLITE_FUNCTION
      ) {
        return constants.SQLITE_OK;
      }
      return constants.SQLITE_DENY;
    }
    if (
      actionCode === constants.SQLITE_ATTACH ||
      actionCode === constants.SQLITE_DETACH ||
      (blockRecursive && actionCode === constants.SQLITE_RECURSIVE)
    ) {
      return constants.SQLITE_DENY;
    }
    if (actionCode === constants.SQLITE_PRAGMA) {
      if (allowReadOnlyPragmas && typeof arg1 === "string" && READ_ONLY_PRAGMAS.has(arg1.toLowerCase())) {
        return constants.SQLITE_OK;
      }
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });

  const facade = Object.create(null) as {
    exec: (sql: string) => void;
    prepare: (sql: string) => SealedStatement;
    lockReadOnly: () => void;
    close: () => void;
  };

  facade.exec = (sql: string): void => {
    rawDb.exec(sql);
  };

  facade.prepare = (sql: string): SealedStatement => wrapStatement(rawDb.prepare(sql));

  facade.lockReadOnly = (): void => {
    readOnly = true;
  };

  facade.close = (): void => {
    rawDb.close();
  };

  return Object.freeze(facade);
}

/** Runs a prepared statement and reads its result set by position. */
export function readQueryTable(
  stmt: SealedStatement,
  params: readonly SqlParamValue[] = [],
): SqlQueryTable {
  const meta = stmt.columns();
  return {
    columns: labelResultColumns(meta),
    sqlNames: meta.map((col) => col.name),
    rows: stmt.all(...params),
  };
}

/**
 * Adapts a `SealedMemoryDb` to the portable `SqlQueryExecutor` interface.
 */
export function createSealedQueryExecutor(db: SealedMemoryDb): SqlQueryExecutor {
  return {
    all(sql: string, params?: readonly SqlParamValue[]): SqlRow[] {
      const { columns, rows } = readQueryTable(db.prepare(sql), params);
      return rows.map((cells) => toSqlRow(columns, cells));
    },
    query(sql: string): SqlQueryTable {
      return readQueryTable(db.prepare(sql));
    },
  };
}
