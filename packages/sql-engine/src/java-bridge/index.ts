/**
 * Live NRW Q2 `DatabaseConnector` <-> `node:sqlite` In-Memory Adapter (`@oide/sql-engine/java-bridge`).
 *
 * Implements the structural `JavaDatabasePort` contract from `@oide/java-engine`
 * with zero circular dependencies and zero external runtime npm packages.
 * Uses Node 26 `node:sqlite` `:memory:` databases with strict `setAuthorizer`
 * and statement/row limits.
 */

import { DatabaseSync, constants as sqliteConstants } from "node:sqlite";

export interface JavaQueryExecutionResult {
  readonly ok: boolean;
  readonly data?: readonly (readonly (string | null)[])[];
  readonly columnNames?: readonly string[];
  readonly columnTypes?: readonly string[];
  readonly errorMessage?: string;
}

export interface JavaDatabasePort {
  executeStatement(sql: string): JavaQueryExecutionResult;
  close(): void;
}

export interface SqliteJavaDatabasePortOptions {
  readonly schemaSql?: string;
  readonly seedSql?: string;
  readonly readOnlyAfterSeed?: boolean;
  readonly maxRows?: number;
}

const DEFAULT_MAX_ROWS = 500;
const MAX_ALLOWED_ROWS = 10_000;

function clampMaxRows(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_ROWS;
  }
  return Math.min(MAX_ALLOWED_ROWS, Math.max(1, Math.floor(value)));
}

function isLoadExtensionFunction(actionCode: number, arg2: string | null): boolean {
  return (
    actionCode === sqliteConstants.SQLITE_FUNCTION &&
    typeof arg2 === "string" &&
    arg2.toLowerCase() === "load_extension"
  );
}

function installBaseSecurityAuthorizer(db: DatabaseSync): void {
  db.setAuthorizer((actionCode, _arg1, arg2) => {
    if (
      actionCode === sqliteConstants.SQLITE_ATTACH ||
      actionCode === sqliteConstants.SQLITE_DETACH ||
      actionCode === sqliteConstants.SQLITE_PRAGMA
    ) {
      return sqliteConstants.SQLITE_DENY;
    }
    if (isLoadExtensionFunction(actionCode, arg2)) {
      return sqliteConstants.SQLITE_DENY;
    }
    return sqliteConstants.SQLITE_OK;
  });
}

function installReadOnlyAuthorizer(db: DatabaseSync): void {
  db.setAuthorizer((actionCode, _arg1, arg2) => {
    if (isLoadExtensionFunction(actionCode, arg2)) {
      return sqliteConstants.SQLITE_DENY;
    }
    if (
      actionCode === sqliteConstants.SQLITE_SELECT ||
      actionCode === sqliteConstants.SQLITE_READ ||
      actionCode === sqliteConstants.SQLITE_RECURSIVE ||
      actionCode === sqliteConstants.SQLITE_FUNCTION
    ) {
      return sqliteConstants.SQLITE_OK;
    }
    return sqliteConstants.SQLITE_DENY;
  });
}

function formatCellValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Uint8Array) {
    return `[BLOB ${value.byteLength} B]`;
  }
  return String(value);
}

function inferColumnTypeFromValues(
  declaredType: string | null,
  rawColumnValues: readonly unknown[],
): string {
  if (declaredType !== null && declaredType.trim().length > 0) {
    return declaredType.trim().toUpperCase();
  }
  for (const val of rawColumnValues) {
    if (val === null || val === undefined) {
      continue;
    }
    if (typeof val === "bigint") {
      return "INTEGER";
    }
    if (typeof val === "number") {
      return Number.isInteger(val) ? "INTEGER" : "REAL";
    }
    if (val instanceof Uint8Array) {
      return "BLOB";
    }
    return "TEXT";
  }
  return "TEXT";
}

function formatGermanSqlError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/not authorized/i.test(raw)) {
    return `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${raw}`;
  }
  if (/syntax error/i.test(raw)) {
    return `SQL-Syntaxfehler: ${raw}`;
  }
  if (/no such table/i.test(raw)) {
    return `Tabelle nicht gefunden: ${raw}`;
  }
  if (/no such column/i.test(raw)) {
    return `Spalte nicht gefunden: ${raw}`;
  }
  return `SQL-Fehler: ${raw}`;
}

/**
 * Creates an isolated in-memory `node:sqlite` adapter implementing the NRW Q2
 * `JavaDatabasePort` contract (`executeStatement(sql)` + `close()`).
 *
 * - Never touches disk (strict `:memory:` database, `limits.attach = 0`).
 * - Blocks `ATTACH`, `DETACH`, `PRAGMA`, and `load_extension` via `setAuthorizer`.
 * - Optionally locks the database to read-only queries after applying `schemaSql` / `seedSql`.
 * - Enforces `maxRows` (default `500`) and returns clean German `errorMessage` strings
 *   without throwing uncaught exceptions.
 */
export function createSqliteJavaDatabasePort(
  options: SqliteJavaDatabasePortOptions = {},
): JavaDatabasePort {
  const maxRows = clampMaxRows(options.maxRows);

  const db = new DatabaseSync(":memory:", {
    allowExtension: false,
    defensive: true,
    timeout: 1_000,
    limits: {
      attach: 0,
      sqlLength: 100_000,
      length: 1_000_000,
      vdbeOp: 500_000,
    },
  });

  installBaseSecurityAuthorizer(db);

  try {
    if (options.schemaSql !== undefined && options.schemaSql.trim().length > 0) {
      db.exec(options.schemaSql);
    }
    if (options.seedSql !== undefined && options.seedSql.trim().length > 0) {
      db.exec(options.seedSql);
    }
    if (options.readOnlyAfterSeed === true) {
      installReadOnlyAuthorizer(db);
    }
  } catch (err: unknown) {
    db.close();
    throw err;
  }

  let closed = false;

  return {
    executeStatement(sql: string): JavaQueryExecutionResult {
      if (closed) {
        return {
          ok: false,
          errorMessage: "Datenbankverbindung ist bereits geschlossen.",
        };
      }
      if (typeof sql !== "string" || sql.trim().length === 0) {
        return {
          ok: false,
          errorMessage: "SQL-Anweisung darf nicht leer sein.",
        };
      }

      try {
        const stmt = db.prepare(sql);
        const colMeta = stmt.columns();

        if (colMeta.length === 0) {
          stmt.run();
          return {
            ok: true,
            data: [],
            columnNames: [],
            columnTypes: [],
          };
        }

        stmt.setReturnArrays(true);
        const data: (string | null)[][] = [];
        const rawColumns: unknown[][] = colMeta.map(() => []);

        for (const rawRow of stmt.iterate()) {
          if (data.length >= maxRows) {
            break;
          }
          const tuple = rawRow as unknown as readonly unknown[];
          const formattedRow: (string | null)[] = new Array<string | null>(colMeta.length);
          for (let c = 0; c < colMeta.length; c++) {
            const rawCell = tuple[c];
            rawColumns[c]!.push(rawCell);
            formattedRow[c] = formatCellValue(rawCell);
          }
          data.push(formattedRow);
        }

        const columnNames = colMeta.map((col) => col.name);
        const columnTypes = colMeta.map((col, idx) =>
          inferColumnTypeFromValues(col.type, rawColumns[idx]!),
        );

        return {
          ok: true,
          data,
          columnNames,
          columnTypes,
        };
      } catch (err: unknown) {
        return {
          ok: false,
          errorMessage: formatGermanSqlError(err),
        };
      }
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      try {
        db.close();
      } catch {
        // Ignore already-closed handle errors.
      }
    },
  };
}
