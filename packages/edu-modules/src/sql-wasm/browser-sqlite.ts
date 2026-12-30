/**
 * Lazy-loaded, MIT-licensed Browser SQLite-WASM Adapter (`sql.js`) for Static-/Serverless-Mode
 * (`OIDE_STATIC_MODE=1`) and client-side Java+SQL (`DatabaseConnector` / `QueryResult`).
 *
 * Security & architecture invariants:
 * - Strictly 0 `'unsafe-eval'`, 0 `COOP`/`COEP`/`SharedArrayBuffer`, 0 local browser storage.
 * - Loaded strictly on demand (never imported eagerly by `ide.html`, `embed.html`, or `sandbox.html`).
 * - Executes every SQL workspace run against a fresh ephemeral `:memory:` SQLite-WASM database.
 * - Reuses `@oide/sql-engine`'s profile diagnostics (`checkSqlProfile`), ER introspection
 *   (`introspectErSchema`), statement splitter (`splitSqlStatements`), and QueryStepper
 *   (`stepSelectQuery`) so browser execution matches the server lockdown worker.
 */

import type { JavaDatabasePort, JavaQueryExecutionResult } from "@oide/java-engine/stdlib";
import {
  checkSqlProfile,
  offsetToLineCol,
  splitSqlStatements,
  tokenizeSql,
  type SqlProfile,
  type SqlStatementSpan,
  type SqlToken,
} from "@oide/sql-engine/profile";
import {
  BUILT_IN_SQL_DATASETS,
  INSTAHUB_SEED_SQL,
  introspectErSchema,
  labelResultColumns,
  resolveBuiltInDatasetSeedSql,
  toSqlRow,
  type BuiltInSqlDatasetId,
  type ErSchemaModel,
  type SqlParamValue,
  type SqlQueryExecutor,
  type SqlQueryTable,
  type SqlRow,
} from "@oide/sql-engine/schema";
import { stepSelectQuery, type QueryStepSnapshot } from "@oide/sql-engine/stepper";
import type {
  InitSqlJsConfig,
  InitSqlJsFn,
  SqlJsBindParams,
  SqlJsDatabase,
  SqlJsStatic,
} from "sql.js";
import type { SqlExecuteResponse } from "../sql/SqlWorkspaceView.js";

export { BUILT_IN_SQL_DATASETS, INSTAHUB_SEED_SQL, resolveBuiltInDatasetSeedSql };
export type { BuiltInSqlDatasetId };

export interface SqlJsLoadOptions {
  /** Optional explicit URL of the `.wasm` asset (e.g. Vite `?url` import). */
  readonly wasmUrl?: string;
  /** Optional pre-fetched WASM binary (useful in tests or custom loaders). */
  readonly wasmBinary?: ArrayBuffer | Uint8Array;
}

export interface BrowserSqlExecuteRequest extends SqlJsLoadOptions {
  readonly sql: string;
  readonly profile?: SqlProfile;
  readonly dataset?: BuiltInSqlDatasetId;
  readonly seedSql?: string;
  readonly maxRows?: number;
  readonly includeSteps?: boolean;
  readonly includeSchema?: boolean;
}

export interface BrowserJavaDatabasePortOptions extends SqlJsLoadOptions {
  readonly schemaSql?: string;
  readonly seedSql?: string;
  /** Optional built-in dataset fallback when neither `schemaSql` nor `seedSql` is provided. */
  readonly dataset?: BuiltInSqlDatasetId;
  readonly readOnlyAfterSeed?: boolean;
  readonly maxRows?: number;
}

const DEFAULT_SQL_MAX_ROWS = 200;
const MAX_SQL_ALLOWED_ROWS = 500;
const DEFAULT_JAVA_DB_MAX_ROWS = 500;
const MAX_JAVA_DB_ALLOWED_ROWS = 10_000;

const DML_KEYWORDS: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "WITH",
]);

const BLOCKED_LEADING_KEYWORDS: ReadonlySet<string> = new Set([
  "ATTACH",
  "DETACH",
  "VACUUM",
]);

const READ_ONLY_PRAGMAS: ReadonlySet<string> = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "table_xinfo",
]);

const BLOCKED_SQLITE_FUNCTIONS: ReadonlySet<string> = new Set([
  "load_extension",
  "sqlite_compileoption_get",
  "sqlite_compileoption_used",
  "sqlite_log",
  "fts3_tokenizer",
]);

const sqlJsCache = new Map<string, Promise<SqlJsStatic>>();

function unwrapInitSqlJs(mod: unknown): InitSqlJsFn {
  if (typeof mod === "function") {
    return mod as InitSqlJsFn;
  }
  if (typeof mod === "object" && mod !== null) {
    const rec = mod as Record<string, unknown>;
    if (typeof rec["default"] === "function") {
      return rec["default"] as InitSqlJsFn;
    }
    if (
      typeof rec["default"] === "object" &&
      rec["default"] !== null &&
      typeof (rec["default"] as Record<string, unknown>)["default"] === "function"
    ) {
      return (rec["default"] as Record<string, unknown>)["default"] as InitSqlJsFn;
    }
  }
  throw new Error("sql.js WASM-Loader konnte nicht initialisiert werden.");
}

async function loadSqlJs(options: SqlJsLoadOptions = {}): Promise<SqlJsStatic> {
  if (options.wasmBinary !== undefined) {
    const mod = await import("sql.js");
    const initSqlJs = unwrapInitSqlJs(mod);
    return initSqlJs({ wasmBinary: options.wasmBinary });
  }

  const cacheKey = options.wasmUrl ?? "__default__";
  const cached = sqlJsCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const promise = (async () => {
    const mod = await import("sql.js");
    const initSqlJs = unwrapInitSqlJs(mod);
    const config: InitSqlJsConfig =
      options.wasmUrl !== undefined && options.wasmUrl.length > 0
        ? { locateFile: () => options.wasmUrl! }
        : {};
    return initSqlJs(config);
  })().catch((err: unknown) => {
    sqlJsCache.delete(cacheKey);
    throw err;
  });

  sqlJsCache.set(cacheKey, promise);
  return promise;
}

/** Clears the in-memory `sql.js` module cache (intended strictly for unit tests). */
export function resetSqlJsCacheForTests(): void {
  sqlJsCache.clear();
}

function clampRows(value: unknown, fallback: number, maxCap: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(maxCap, Math.max(1, Math.floor(value)));
}

function normalizeSqlCell(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return `[BLOB ${value.byteLength} B]`;
  }
  if (typeof value === "bigint") {
    return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value.toString();
  }
  return value;
}

function toBindParams(params?: readonly SqlParamValue[]): SqlJsBindParams | undefined {
  if (params === undefined || params.length === 0) {
    return undefined;
  }
  return params.map((p) => (typeof p === "bigint" ? Number(p) : p));
}

function containsBlockedFunctionCall(tokens: readonly SqlToken[]): string | null {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];
    if (
      (tok.kind === "word" || tok.kind === "identifier") &&
      next?.kind === "lparen" &&
      BLOCKED_SQLITE_FUNCTIONS.has(tok.value.replace(/^["'`[]|["'`\]]$/g, "").toLowerCase())
    ) {
      return tok.value;
    }
  }
  return null;
}

function checkStatementSafety(
  tokens: readonly SqlToken[],
  options: { readonly allowReadOnlyPragmas: boolean },
): string | null {
  const first = tokens[0];
  if (first === undefined) {
    return null;
  }
  const leading = first.kind === "word" ? first.upper : "";
  if (BLOCKED_LEADING_KEYWORDS.has(leading)) {
    return `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${leading} ist gesperrt.`;
  }

  if (leading === "PRAGMA") {
    if (!options.allowReadOnlyPragmas) {
      return "SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: PRAGMA ist gesperrt.";
    }
    const pragmaTok = tokens[1];
    const pragmaName =
      pragmaTok !== undefined
        ? pragmaTok.value.replace(/^["'`[]|["'`\]]$/g, "").toLowerCase()
        : "";
    const hasEquals = tokens.some((t) => t.kind === "operator" && t.value === "=");
    if (!READ_ONLY_PRAGMAS.has(pragmaName) || hasEquals) {
      return `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: PRAGMA ${pragmaName || "(unbekannt)"} ist gesperrt.`;
    }
  }

  const blockedFn = containsBlockedFunctionCall(tokens);
  if (blockedFn !== null) {
    return `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: Funktion ${blockedFn} ist gesperrt.`;
  }

  return null;
}

function isReadOnlySelectStatement(tokens: readonly SqlToken[]): boolean {
  const first = tokens[0];
  if (first === undefined || first.kind !== "word") {
    return false;
  }
  if (first.upper === "SELECT" || first.upper === "VALUES") {
    return true;
  }
  if (first.upper !== "WITH") {
    return false;
  }
  // Walk top-level tokens after CTE parenthesized blocks to inspect the main verb.
  let depth = 0;
  let lastTopLevelVerb: string | null = null;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "lparen") {
      depth += 1;
      continue;
    }
    if (tok.kind === "rparen") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && tok.kind === "word") {
      if (
        tok.upper === "SELECT" ||
        tok.upper === "VALUES" ||
        tok.upper === "INSERT" ||
        tok.upper === "UPDATE" ||
        tok.upper === "DELETE" ||
        tok.upper === "REPLACE"
      ) {
        lastTopLevelVerb = tok.upper;
        break;
      }
    }
  }
  return lastTopLevelVerb === "SELECT" || lastTopLevelVerb === "VALUES";
}

function readSqlJsStatementTable(
  db: SqlJsDatabase,
  sql: string,
  params?: readonly SqlParamValue[],
): SqlQueryTable {
  const stmt = db.prepare(sql);
  try {
    const bindParams = toBindParams(params);
    if (bindParams !== undefined) {
      stmt.bind(bindParams);
    }
    const sqlNames = stmt.getColumnNames();
    const columns = labelResultColumns(
      sqlNames.map((name) => ({ name, column: name, table: null })),
    );
    const rows: unknown[][] = [];
    while (stmt.step()) {
      rows.push(stmt.get().map(normalizeSqlCell));
    }
    return { columns, sqlNames, rows };
  } finally {
    stmt.free();
  }
}

/**
 * Wraps a `sql.js` in-memory `Database` as a synchronous `SqlQueryExecutor` compatible
 * with `@oide/sql-engine`'s `introspectErSchema` and `stepSelectQuery`.
 */
function createSqlJsQueryExecutor(db: SqlJsDatabase): SqlQueryExecutor {
  return {
    all(sql: string, params?: readonly SqlParamValue[]): SqlRow[] {
      const table = readSqlJsStatementTable(db, sql, params);
      return table.rows.map((cells) => toSqlRow(table.columns, cells));
    },
    query(sql: string): SqlQueryTable {
      return readSqlJsStatementTable(db, sql);
    },
  };
}

/** Line of the first token, so comments above a statement do not count. */
function getStatementLine(span: SqlStatementSpan, tokens: readonly SqlToken[]): number {
  return span.startLine + offsetToLineCol(span.sql, tokens[0]?.startOffset ?? 0).line - 1;
}

interface ChangeMark {
  readonly name: string | null;
  readonly changes: number;
}

function normalizeName(raw: string): string {
  const quote = raw[0] ?? "";
  let name = raw;
  if (quote === "[") {
    name = raw.slice(1, -1);
  } else if (quote === '"' || quote === "'" || quote === "`") {
    name = raw.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return name.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function applyTransaction(
  tokens: readonly SqlToken[],
  marks: ChangeMark[],
  changes: number,
): number {
  const words = tokens.map((token) => token.upper);
  const name = normalizeName(tokens.at(-1)?.value ?? "");
  const markIdx = marks.findLastIndex((mark) => mark.name === name);

  switch (words[0]) {
    case "BEGIN":
      marks.push({ name: null, changes });
      return changes;
    case "SAVEPOINT":
      marks.push({ name, changes });
      return changes;
    case "RELEASE":
      if (markIdx >= 0) {
        marks.splice(markIdx);
      }
      return changes;
    case "COMMIT":
    case "END":
      marks.length = 0;
      return changes;
    case "ROLLBACK":
      if (words.includes("TO")) {
        const mark = marks[markIdx];
        if (mark === undefined) {
          return changes;
        }
        marks.splice(markIdx + 1);
        return mark.changes;
      }
      return marks.splice(0)[0]?.changes ?? changes;
    default:
      return changes;
  }
}

function shareRowLimit(rowCounts: readonly number[], maxRows: number): number[] {
  const shares = rowCounts.map(() => 0);
  let remaining = maxRows;
  rowCounts
    .map((count, idx) => ({ count, idx }))
    .sort((a, b) => a.count - b.count)
    .forEach(({ count, idx }, position) => {
      const share = Math.min(count, Math.floor(remaining / (rowCounts.length - position)));
      shares[idx] = share;
      remaining -= share;
    });
  return shares;
}

/**
 * Executes a SQL script completely client-side inside an ephemeral in-memory `sql.js`
 * WebAssembly SQLite instance and returns a full `SqlExecuteResponse` including:
 * - NRW-Abitur / SQLite-Standard live profile diagnostics
 * - Live ER schema introspection (`ErSchemaModel`)
 * - Clause-by-clause `QueryStepSnapshot[]` for `QueryStepperPanel`
 * - Multi-statement results, row-limit sharing, DML change counts, and error line numbers
 */
export async function executeBrowserSql(
  request: BrowserSqlExecuteRequest,
): Promise<SqlExecuteResponse> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const profile: SqlProfile =
    request.profile === "sqlite-standard" ? "sqlite-standard" : "abitur-nrw";
  const maxRows = clampRows(request.maxRows, DEFAULT_SQL_MAX_ROWS, MAX_SQL_ALLOWED_ROWS);
  const includeSchema = request.includeSchema !== false;
  const includeSteps = request.includeSteps !== false;
  const effectiveSeed =
    request.seedSql !== undefined
      ? request.seedSql
      : resolveBuiltInDatasetSeedSql(request.dataset);

  const profileDiagnostics = checkSqlProfile(request.sql, profile);

  const SQL = await loadSqlJs(request);
  const db = new SQL.Database();
  const executor = createSqlJsQueryExecutor(db);

  let schema: ErSchemaModel = { tables: [] };
  let steps: QueryStepSnapshot[] = [];

  const elapsedMs = () =>
    Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt));

  try {
    db.run("PRAGMA foreign_keys = ON;");

    if (effectiveSeed.trim().length > 0) {
      try {
        db.run(effectiveSeed);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: true,
          durationMs: elapsedMs(),
          profileDiagnostics,
          schema,
          steps,
          result: {
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            error: `Seed-SQL-Fehler: ${message}`,
          },
        };
      }
    }

    if (includeSchema) {
      schema = introspectErSchema(executor);
    }

    const statements = splitSqlStatements(request.sql);
    if (statements.length === 0) {
      return {
        ok: true,
        durationMs: elapsedMs(),
        profileDiagnostics,
        schema,
        steps,
        result: {
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
        },
      };
    }

    const queries: { line: number; table: SqlQueryTable; rowCount: number }[] = [];
    let totalChanges = 0;
    const openMarks: ChangeMark[] = [];
    let hasNonQuery = false;
    let hasDml = false;
    let schemaDirty = false;
    let failure: { readonly error: string; readonly errorLine?: number } | null = null;

    for (const stmtPart of statements) {
      const { tokens } = tokenizeSql(stmtPart.sql);
      const leading = tokens[0]?.kind === "word" ? tokens[0].upper : null;
      const line = getStatementLine(stmtPart, tokens);

      try {
        const safetyViolation = checkStatementSafety(tokens, { allowReadOnlyPragmas: true });
        if (safetyViolation !== null) {
          throw new Error(safetyViolation);
        }

        const prepared = db.prepare(stmtPart.sql);
        try {
          const sqlNames = prepared.getColumnNames();
          if (sqlNames.length > 0) {
            const columns = labelResultColumns(
              sqlNames.map((name) => ({ name, column: name, table: null })),
            );
            const allRows: unknown[][] = [];
            while (prepared.step()) {
              allRows.push(prepared.get().map(normalizeSqlCell));
            }
            queries.push({
              line,
              table: { columns, sqlNames, rows: allRows.slice(0, maxRows) },
              rowCount: allRows.length,
            });
          } else {
            prepared.step();
            hasNonQuery = true;
            if (leading !== null && DML_KEYWORDS.has(leading)) {
              hasDml = true;
              totalChanges += db.getRowsModified();
            } else if (leading === "CREATE" || leading === "ALTER" || leading === "DROP") {
              schemaDirty = true;
            } else {
              totalChanges = applyTransaction(tokens, openMarks, totalChanges);
            }
          }
        } finally {
          prepared.free();
        }
      } catch (err: unknown) {
        failure = {
          error: err instanceof Error ? err.message : String(err),
          ...(statements.length > 1 ? { errorLine: line } : {}),
        };
        break;
      }
    }

    const shares = shareRowLimit(
      queries.map((q) => q.rowCount),
      maxRows,
    );
    const tables = queries.map(({ line, table, rowCount }, idx) => ({
      line,
      columns: table.columns,
      rows: table.rows.slice(0, shares[idx]).map((cells) => toSqlRow(table.columns, cells)),
      rowCount,
      truncated: rowCount > shares[idx]!,
    }));

    if (schemaDirty && includeSchema) {
      schema = introspectErSchema(executor);
    }

    if (failure !== null) {
      return {
        ok: true,
        durationMs: elapsedMs(),
        profileDiagnostics,
        schema,
        steps,
        result: {
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          ...failure,
          ...(tables.length > 0 ? { tables } : {}),
        },
      };
    }

    if (includeSteps && statements.length === 1) {
      try {
        steps = stepSelectQuery(executor, request.sql, maxRows);
      } catch {
        steps = [];
      }
    }

    const last = tables.at(-1);
    return {
      ok: true,
      durationMs: elapsedMs(),
      profileDiagnostics,
      schema,
      steps,
      result: {
        columns: last?.columns ?? [],
        rows: last?.rows ?? [],
        rowCount: last?.rowCount ?? 0,
        truncated: last?.truncated ?? false,
        ...(hasNonQuery ? { changes: totalChanges, dml: hasDml } : {}),
        ...(tables.length > 1
          ? {
              tables: tables.map(({ rows, ...table }, idx) =>
                idx < tables.length - 1 ? { ...table, rows } : table,
              ),
            }
          : {}),
      },
    };
  } finally {
    db.close();
  }
}

function formatJavaDbCell(value: unknown): string | null {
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

function inferJavaColumnType(rawColumnValues: readonly unknown[]): string {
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

function formatGermanJavaDbError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/sicherheitsgründen nicht erlaubt|not authorized|authorization denied/i.test(raw)) {
    return raw.startsWith("SQL-Anweisung") ? raw : `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${raw}`;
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
 * Creates a lazy-loaded, in-memory `sql.js` WebAssembly adapter implementing the
 * synchronous NRW Q2 `JavaDatabasePort` contract (`DatabaseConnector` / `QueryResult`)
 * for 100 % client-side Java+SQL execution without any backend server.
 */
export async function createBrowserJavaDatabasePort(
  options: BrowserJavaDatabasePortOptions = {},
): Promise<JavaDatabasePort> {
  const maxRows = clampRows(options.maxRows, DEFAULT_JAVA_DB_MAX_ROWS, MAX_JAVA_DB_ALLOWED_ROWS);
  const SQL = await loadSqlJs(options);
  const db = new SQL.Database();

  try {
    db.run("PRAGMA foreign_keys = ON;");
    const hasCustomSeed =
      (options.schemaSql !== undefined && options.schemaSql.trim().length > 0) ||
      (options.seedSql !== undefined && options.seedSql.trim().length > 0);

    if (options.schemaSql !== undefined && options.schemaSql.trim().length > 0) {
      db.run(options.schemaSql);
    }
    if (options.seedSql !== undefined && options.seedSql.trim().length > 0) {
      db.run(options.seedSql);
    }
    if (!hasCustomSeed && options.dataset !== undefined) {
      db.run(resolveBuiltInDatasetSeedSql(options.dataset));
    }
  } catch (err: unknown) {
    db.close();
    throw err;
  }

  const readOnlyAfterSeed = options.readOnlyAfterSeed === true;
  let closed = false;

  return {
    executeStatement(sql: string): JavaQueryExecutionResult {
      if (closed) {
        return {
          ok: false,
          errorMessage: "Datenbankverbindung ist bereits geschlossen.",
        };
      }
      if (typeof sql !== "string") {
        return {
          ok: false,
          errorMessage: "Die SQL-Anweisung ist leer.",
        };
      }

      const statements = splitSqlStatements(sql);
      if (statements.length === 0) {
        return {
          ok: false,
          errorMessage: "Die SQL-Anweisung ist leer.",
        };
      }
      if (statements.length > 1) {
        return {
          ok: false,
          errorMessage:
            "Es ist nur genau eine SQL-Anweisung pro executeStatement()-Aufruf erlaubt.",
        };
      }

      const singleSql = statements[0]!.sql;
      const { tokens } = tokenizeSql(singleSql);
      const safetyViolation = checkStatementSafety(tokens, { allowReadOnlyPragmas: false });
      if (safetyViolation !== null) {
        return {
          ok: false,
          errorMessage: safetyViolation,
        };
      }

      if (readOnlyAfterSeed && !isReadOnlySelectStatement(tokens)) {
        return {
          ok: false,
          errorMessage:
            "SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: Datenbank ist schreibgeschützt (nur SELECT erlaubt).",
        };
      }

      try {
        const stmt = db.prepare(singleSql);
        try {
          const columnNames = stmt.getColumnNames();
          if (columnNames.length === 0) {
            stmt.step();
            return {
              ok: true,
              data: [],
              columnNames: [],
              columnTypes: [],
            };
          }

          const data: (string | null)[][] = [];
          const rawColumns: unknown[][] = columnNames.map(() => []);

          while (stmt.step()) {
            if (data.length >= maxRows) {
              break;
            }
            const tuple = stmt.get();
            const formattedRow: (string | null)[] = new Array<string | null>(columnNames.length);
            for (let c = 0; c < columnNames.length; c += 1) {
              const rawCell = tuple[c];
              rawColumns[c]!.push(rawCell);
              formattedRow[c] = formatJavaDbCell(rawCell);
            }
            data.push(formattedRow);
          }

          const columnTypes = rawColumns.map((colVals) => inferJavaColumnType(colVals));
          return {
            ok: true,
            data,
            columnNames,
            columnTypes,
          };
        } finally {
          stmt.free();
        }
      } catch (err: unknown) {
        return {
          ok: false,
          errorMessage: formatGermanJavaDbError(err),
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
