/**
 * Browser & Worker In-Memory SQLite Adapter for NRW Q1/Q2 `DatabaseConnector`
 * (`@oide/edu-modules`).
 *
 * Uses the MIT-licensed pure-JS `sql.js/dist/sql-asm.js` build so execution works
 * identically inside Zone-1 Module Web Workers under strict `script-src 'self'` CSP
 * with ZERO `'unsafe-eval'`, ZERO `'wasm-unsafe-eval'`, ZERO `COOP`/`COEP`,
 * ZERO `SharedArrayBuffer`, and ZERO host filesystem access.
 *
 * Loaded lazily via dynamic `import()` ONLY when a Java task/session uses a database.
 */

import type {
  JavaDatabasePort,
  JavaQueryExecutionResult,
} from "@oide/java-engine/compiler";
import {
  offsetToLineCol,
  splitSqlStatements,
  tokenizeSql,
  type SqlStatementSpan,
  type SqlToken,
} from "@oide/sql-engine/profile";
import {
  introspectErSchema,
  type ErSchemaModel,
  type SqlParamValue,
  type SqlQueryExecutor,
  type SqlQueryTable,
  type SqlRow,
} from "@oide/sql-engine/schema";
import initSqlJs, {
  type SqlJsDatabase,
  type SqlJsStatic,
  type SqlJsValue,
} from "sql.js/dist/sql-asm.js";
import type {
  JavaDatabaseSnapshot,
  JavaDatabaseTableSnapshot,
  JavaDbQueryResult,
  JavaDbStatementLogEntry,
} from "./protocol.js";

const DEFAULT_MAX_JAVA_ROWS = 500;
const MAX_ALLOWED_JAVA_ROWS = 10_000;
const DEFAULT_MAX_INTERACTIVE_ROWS = 200;
const MAX_ALLOWED_INTERACTIVE_ROWS = 500;
const DEFAULT_MAX_SNAPSHOT_ROWS_PER_TABLE = 100;
const MAX_SQL_LENGTH_BYTES = 100_000;

const BLOCKED_LEADING_KEYWORDS: ReadonlySet<string> = new Set([
  "ATTACH",
  "DETACH",
  "EXPLAIN",
  "PRAGMA",
  "VACUUM",
]);

const READ_ONLY_VERBS: ReadonlySet<string> = new Set([
  "SELECT",
  "VALUES",
]);

const PURE_DML_VERBS: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
]);

const DDL_VERBS: ReadonlySet<string> = new Set([
  "CREATE",
  "ALTER",
  "DROP",
]);

const BLOCKED_SQLITE_FUNCTIONS: ReadonlySet<string> = new Set([
  "load_extension",
  "sqlite_compileoption_get",
  "sqlite_compileoption_used",
  "sqlite_log",
  "fts3_tokenizer",
]);

let sqlJsModulePromise: Promise<SqlJsStatic> | null = null;

async function loadSqlJsStatic(): Promise<SqlJsStatic> {
  if (sqlJsModulePromise === null) {
    const init =
      typeof initSqlJs === "function"
        ? initSqlJs
        : (initSqlJs as unknown as { readonly default: () => Promise<SqlJsStatic> }).default;
    sqlJsModulePromise = init();
  }
  return sqlJsModulePromise;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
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

function inferColumnType(values: readonly SqlJsValue[]): string {
  for (const val of values) {
    if (val === null || val === undefined) {
      continue;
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
  if (/not authorized|authorization denied|nicht erlaubt/i.test(raw)) {
    return raw.startsWith("SQL-Anweisung aus Sicherheitsgründen")
      ? raw
      : `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${raw}`;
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

function getStatementLine(span: SqlStatementSpan, tokens: readonly SqlToken[]): number {
  return span.startLine + offsetToLineCol(span.sql, tokens[0]?.startOffset ?? 0).line - 1;
}

function unquoteSqliteName(token: SqlToken): string | null {
  if (token.kind === "word") {
    return token.value;
  }
  if (token.kind === "identifier") {
    const raw = token.value;
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      return raw.slice(1, -1).replaceAll('""', '"');
    }
    if (raw.length >= 2 && raw.startsWith("`") && raw.endsWith("`")) {
      return raw.slice(1, -1).replaceAll("``", "`");
    }
    if (raw.length >= 2 && raw.startsWith("[") && raw.endsWith("]")) {
      return raw.slice(1, -1);
    }
    return raw;
  }
  // SQLite accepts single-quoted strings as identifiers/table/CTE names in many positions
  // (e.g. `WITH 'c' AS (...)`, `FROM 'pragma_compile_options'`).
  if (token.kind === "string") {
    const raw = token.value;
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      return raw.slice(1, -1).replaceAll("''", "'");
    }
    return raw;
  }
  return null;
}

/**
 * Skips a balanced `(...)` parenthesized group starting at `startIndex` (which must
 * point to an `lparen` token). Returns the index immediately after the matching `rparen`,
 * or `-1` if unbalanced.
 */
function skipBalancedParens(tokens: readonly SqlToken[], startIndex: number): number {
  if (tokens[startIndex]?.kind !== "lparen") {
    return -1;
  }
  let depth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const kind = tokens[i]!.kind;
    if (kind === "lparen") {
      depth += 1;
    } else if (kind === "rparen") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/**
 * Resolves the top-level SQL statement verb AFTER any optional `WITH ...` CTE clause
 * at parenthesis depth 0 (so e.g. `SELECT REPLACE(a, 'x', 'y')` resolves to `"SELECT"`,
 * `CREATE TABLE ... ON DELETE CASCADE` resolves to `"CREATE"`, and
 * `WITH cte AS (SELECT 1) DELETE FROM t` resolves to `"DELETE"`).
 * Returns `null` if the statement or CTE header is malformed (fail-closed in `readOnly`).
 */
function resolveTopLevelSqlVerb(tokens: readonly SqlToken[]): string | null {
  const first = tokens[0];
  if (first === undefined || first.kind !== "word") {
    return null;
  }
  if (first.upper !== "WITH") {
    return first.upper;
  }

  let i = 1;
  if (tokens[i]?.kind === "word" && tokens[i]!.upper === "RECURSIVE") {
    i += 1;
  }

  let parsedAnyCte = false;
  while (i < tokens.length) {
    // CTE name (SQLite permits unquoted words, quoted identifiers, and single-quoted names)
    const nameTok = tokens[i];
    if (nameTok === undefined || unquoteSqliteName(nameTok) === null) {
      return null;
    }
    i += 1;

    // Optional column list: (col1, col2, ...)
    if (tokens[i]?.kind === "lparen") {
      i = skipBalancedParens(tokens, i);
      if (i < 0) {
        return null;
      }
    }

    // Required `AS`
    if (tokens[i]?.kind !== "word" || tokens[i]!.upper !== "AS") {
      return null;
    }
    i += 1;

    // Optional `[NOT] MATERIALIZED`
    if (tokens[i]?.kind === "word" && tokens[i]!.upper === "NOT") {
      i += 1;
    }
    if (tokens[i]?.kind === "word" && tokens[i]!.upper === "MATERIALIZED") {
      i += 1;
    }

    // Required CTE query body `(...)`
    i = skipBalancedParens(tokens, i);
    if (i < 0) {
      return null;
    }
    parsedAnyCte = true;

    if (tokens[i]?.kind === "comma") {
      i += 1;
      continue;
    }
    break;
  }

  if (!parsedAnyCte) {
    return null;
  }

  const verbTok = tokens[i];
  return verbTok !== undefined && verbTok.kind === "word" ? verbTok.upper : null;
}

const FROM_CLAUSE_END_KEYWORDS: ReadonlySet<string> = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "VALUES",
  "SELECT",
  "SET",
  "INTO",
  "RETURNING",
]);

const SUBQUERY_START_KEYWORDS: ReadonlySet<string> = new Set([
  "SELECT",
  "VALUES",
  "WITH",
]);

/**
 * Collects all table/CTE names referenced in `FROM` / `JOIN` / comma-join table positions
 * inside a SQL token slice (including parenthesized table/join expressions like `FROM (c)`,
 * `FROM ((c))`, `FROM (c JOIN t)`, and `FROM (t, c)`, while ignoring column names in
 * `SELECT`/`WHERE` expressions).
 */
function collectReferencedTableNames(
  tokens: readonly SqlToken[],
  options: { readonly includeSchemaQualified?: boolean } = {},
): ReadonlySet<string> {
  const includeSchemaQualified = options.includeSchemaQualified === true;
  const refs = new Set<string>();
  const fromStack: boolean[] = [false];
  let expectTable = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "lparen") {
      if (expectTable) {
        const nextTok = tokens[i + 1];
        const startsSubquery =
          nextTok?.kind === "word" && SUBQUERY_START_KEYWORDS.has(nextTok.upper);
        if (startsSubquery) {
          fromStack.push(false);
          expectTable = false;
        } else {
          // Parenthesized table or join expression (`FROM (c)`, `FROM ((c))`, `FROM (t, c)`, `FROM (c JOIN t)`).
          fromStack.push(true);
          expectTable = true;
        }
      } else {
        fromStack.push(false);
        expectTable = false;
      }
      continue;
    }
    if (tok.kind === "rparen") {
      if (fromStack.length > 1) {
        fromStack.pop();
      }
      expectTable = false;
      continue;
    }
    if (tok.kind === "comma") {
      if (fromStack[fromStack.length - 1] === true) {
        expectTable = true;
      }
      continue;
    }
    if (tok.kind === "word") {
      const upper = tok.upper;
      if (upper === "FROM" || upper === "JOIN") {
        fromStack[fromStack.length - 1] = true;
        expectTable = true;
        continue;
      }
      if (upper === "ON" || upper === "USING") {
        expectTable = false;
        continue;
      }
      if (upper === "IN") {
        // SQLite supports `expr IN [schema.]table_name` when not followed by `(`.
        if (tokens[i + 1]?.kind !== "lparen") {
          expectTable = true;
        }
        continue;
      }
      if (FROM_CLAUSE_END_KEYWORDS.has(upper)) {
        fromStack[fromStack.length - 1] = false;
        expectTable = false;
        continue;
      }
      if (expectTable) {
        if (upper === "LATERAL") {
          continue;
        }
        // Handle optional schema qualification (`schema.table`): CTEs are always unqualified,
        // whereas table-level blocks (e.g. `main.pragma_compile_options`) also inspect the
        // table identifier after the dot.
        if (tokens[i + 1]?.kind === "dot") {
          if (includeSchemaQualified) {
            i += 1;
          } else {
            expectTable = false;
          }
          continue;
        }
        refs.add(tok.value.toLowerCase());
        expectTable = false;
      }
      continue;
    }
    if ((tok.kind === "identifier" || tok.kind === "string") && expectTable) {
      if (tokens[i + 1]?.kind === "dot") {
        if (includeSchemaQualified) {
          i += 1;
        } else {
          expectTable = false;
        }
        continue;
      }
      const unquoted = unquoteSqliteName(tok);
      if (unquoted !== null) {
        refs.add(unquoted.toLowerCase());
      }
      expectTable = false;
    }
  }

  return refs;
}

/**
 * Checks whether any `WITH` CTE clause anywhere in `tokens` (top-level or inside
 * subqueries, with or without SQLite's optional `RECURSIVE` keyword) defines a
 * self-recursive or mutually recursive CTE (or has a malformed `WITH` header, fail-closed).
 */
function hasRecursiveCte(tokens: readonly SqlToken[]): boolean {
  for (let start = 0; start < tokens.length; start += 1) {
    const tok = tokens[start]!;
    if (tok.kind !== "word" || tok.upper !== "WITH") {
      continue;
    }

    let i = start + 1;
    if (tokens[i]?.kind === "word" && tokens[i]!.upper === "RECURSIVE") {
      return true;
    }

    const cteBodies = new Map<string, readonly SqlToken[]>();
    let parsedAny = false;
    let malformed = false;

    while (i < tokens.length) {
      const nameTok = tokens[i];
      const cteName = nameTok !== undefined ? unquoteSqliteName(nameTok) : null;
      if (cteName === null) {
        malformed = true;
        break;
      }
      i += 1;

      if (tokens[i]?.kind === "lparen") {
        i = skipBalancedParens(tokens, i);
        if (i < 0) {
          malformed = true;
          break;
        }
      }

      if (tokens[i]?.kind !== "word" || tokens[i]!.upper !== "AS") {
        malformed = true;
        break;
      }
      i += 1;

      if (tokens[i]?.kind === "word" && tokens[i]!.upper === "NOT") {
        i += 1;
      }
      if (tokens[i]?.kind === "word" && tokens[i]!.upper === "MATERIALIZED") {
        i += 1;
      }

      const bodyOpenIdx = i;
      const bodyEndIdx = skipBalancedParens(tokens, bodyOpenIdx);
      if (bodyEndIdx < 0) {
        malformed = true;
        break;
      }

      const normalizedName = cteName.toLowerCase();
      const bodySlice = tokens.slice(bodyOpenIdx + 1, bodyEndIdx - 1);
      // Duplicate CTE names or direct self-reference immediately fail closed.
      if (cteBodies.has(normalizedName)) {
        return true;
      }
      cteBodies.set(normalizedName, bodySlice);
      parsedAny = true;
      i = bodyEndIdx;

      if (tokens[i]?.kind === "comma") {
        i += 1;
        continue;
      }
      break;
    }

    // Fail closed if a WITH block could not be parsed cleanly so malformed/exotic
    // CTE headers can never bypass cycle detection for subsequent CTEs in the list.
    if (malformed || !parsedAny) {
      return true;
    }

    // Build dependency graph among CTEs in this WITH block and detect any cycle (self or mutual).
    const deps = new Map<string, readonly string[]>();
    for (const [name, bodyTokens] of cteBodies) {
      const referenced = collectReferencedTableNames(bodyTokens);
      const localDeps: string[] = [];
      for (const ref of referenced) {
        if (cteBodies.has(ref)) {
          localDeps.push(ref);
        }
      }
      deps.set(name, localDeps);
    }

    // 0 = unvisited, 1 = visiting (on active stack), 2 = visited (acyclic)
    const state = new Map<string, 0 | 1 | 2>();
    const hasCycleFrom = (node: string): boolean => {
      state.set(node, 1);
      for (const next of deps.get(node) ?? []) {
        const nextState = state.get(next) ?? 0;
        if (nextState === 1) {
          return true;
        }
        if (nextState === 0 && hasCycleFrom(next)) {
          return true;
        }
      }
      state.set(node, 2);
      return false;
    };

    for (const name of cteBodies.keys()) {
      if ((state.get(name) ?? 0) === 0 && hasCycleFrom(name)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Validates a single SQL statement against the clean-room security policy
 * (mirrors `createSqliteJavaDatabasePort`'s `setAuthorizer` restrictions).
 */
export function validateBrowserSqlStatement(
  sql: string,
  readOnly: boolean,
):
  | {
      readonly ok: true;
      readonly leading: string | null;
      readonly topVerb: string | null;
      readonly hasDml: boolean;
      readonly hasDdl: boolean;
    }
  | { readonly ok: false; readonly errorMessage: string } {
  if (sql.length > MAX_SQL_LENGTH_BYTES) {
    return {
      ok: false,
      errorMessage: `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: maximale Länge (${MAX_SQL_LENGTH_BYTES} Zeichen) überschritten.`,
    };
  }

  const { tokens } = tokenizeSql(sql);
  const leading = tokens[0]?.kind === "word" ? tokens[0].upper : null;

  if (leading !== null && BLOCKED_LEADING_KEYWORDS.has(leading)) {
    return {
      ok: false,
      errorMessage: `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${leading} ist gesperrt.`,
    };
  }

  // Block recursive CTEs anywhere in the statement (with or without SQLite's optional
  // `RECURSIVE` keyword, top-level or inside subqueries, self- or mutually recursive)
  // to match node:sqlite's SQLITE_RECURSIVE authorizer block and prevent infinite loops.
  if (hasRecursiveCte(tokens)) {
    return {
      ok: false,
      errorMessage:
        "SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: RECURSIVE-Abfragen sind gesperrt.",
    };
  }

  // Block `pragma_*` eponymous table-valued functions in table positions (including
  // schema-qualified `main.pragma_*`, parenthesized `(pragma_*)`, and single-quoted `'pragma_*'`).
  for (const tableRef of collectReferencedTableNames(tokens, { includeSchemaQualified: true })) {
    if (tableRef.startsWith("pragma_")) {
      return {
        ok: false,
        errorMessage: `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: ${tableRef} ist gesperrt.`,
      };
    }
  }

  // Block dangerous SQLite built-in functions and `pragma_*` function calls (`name(...)`)
  // anywhere in the statement without false-positiving on ordinary SQL string literals
  // such as `WHERE titel LIKE 'pragma_%'`.
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tokens[i + 1]?.kind !== "lparen") {
      continue;
    }
    const ident = unquoteSqliteName(tok);
    if (ident === null) {
      continue;
    }
    const lower = ident.toLowerCase();
    if (lower.startsWith("pragma_") || BLOCKED_SQLITE_FUNCTIONS.has(lower)) {
      return {
        ok: false,
        errorMessage: `SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: Funktion ${ident}() ist gesperrt.`,
      };
    }
  }

  const topVerb = resolveTopLevelSqlVerb(tokens);

  if (readOnly) {
    if (topVerb === null || !READ_ONLY_VERBS.has(topVerb)) {
      return {
        ok: false,
        errorMessage:
          "SQL-Anweisung aus Sicherheitsgründen nicht erlaubt: Datenbank ist schreibgeschützt (nur SELECT erlaubt).",
      };
    }
  }

  const hasDdl = topVerb !== null && DDL_VERBS.has(topVerb);
  const hasDml = topVerb !== null && PURE_DML_VERBS.has(topVerb);

  return { ok: true, leading, topVerb, hasDml, hasDdl };
}

function createSqlJsExecutor(db: SqlJsDatabase): SqlQueryExecutor {
  const runSelect = (sql: string, params?: readonly SqlParamValue[]): SqlQueryTable => {
    const stmt = db.prepare(sql);
    try {
      if (params !== undefined && params.length > 0) {
        const bound: SqlJsValue[] = params.map((p) => {
          if (p === null) return null;
          if (typeof p === "bigint") return Number(p);
          return p;
        });
        stmt.bind(bound);
      }
      const sqlNames = stmt.getColumnNames();
      const rows: SqlJsValue[][] = [];
      while (stmt.step()) {
        rows.push(stmt.get());
      }
      return {
        columns: sqlNames,
        sqlNames,
        rows,
      };
    } finally {
      stmt.free();
    }
  };

  return {
    all(sql: string, params?: readonly SqlParamValue[]): SqlRow[] {
      const table = runSelect(sql, params);
      return table.rows.map((cells) => {
        const row: Record<string, unknown> = {};
        for (let i = 0; i < table.columns.length; i += 1) {
          row[table.columns[i]!] = cells[i] ?? null;
        }
        return row;
      });
    },
    query(sql: string): SqlQueryTable {
      return runSelect(sql);
    },
  };
}

export interface BrowserSqliteOptions {
  readonly schemaSql?: string;
  readonly seedSql?: string;
  readonly readOnlyAfterSeed?: boolean;
  readonly maxRows?: number;
}

export interface BrowserSqliteCheckpoint {
  readonly bytes: Uint8Array;
  readonly mutated: boolean;
}

export interface BrowserJavaPortOptions {
  readonly readOnlyAfterSeed?: boolean;
  readonly maxRows?: number;
  readonly onStatement?: (entry: JavaDbStatementLogEntry) => void;
}

/**
 * Live in-memory SQLite database session backed by MIT `sql.js/dist/sql-asm.js`.
 * Supports Java `DatabaseConnector` execution, ad-hoc interactive Test-SQL queries,
 * ER schema + table snapshot inspection, fast reset to seed state, and isolated clones
 * for JUnit 5 `PER_METHOD` test runs.
 */
export class BrowserSqliteSession {
  private readonly SQL: SqlJsStatic;
  private readonly initialSeedBytes: Uint8Array | null;
  private readonly defaultReadOnly: boolean;
  private readonly defaultMaxRows: number;
  private readonly seedErrorMessage: string | undefined;
  private db: SqlJsDatabase | null;
  private mutated = false;
  private mutationVersion = 0;
  private disposed = false;

  private markMutated(): void {
    this.mutated = true;
    this.mutationVersion += 1;
  }

  private constructor(
    SQL: SqlJsStatic,
    db: SqlJsDatabase | null,
    initialSeedBytes: Uint8Array | null,
    defaultReadOnly: boolean,
    defaultMaxRows: number,
    seedErrorMessage: string | undefined,
  ) {
    this.SQL = SQL;
    this.db = db;
    this.initialSeedBytes = initialSeedBytes;
    this.defaultReadOnly = defaultReadOnly;
    this.defaultMaxRows = defaultMaxRows;
    this.seedErrorMessage = seedErrorMessage;
  }

  static async create(options: BrowserSqliteOptions = {}): Promise<BrowserSqliteSession> {
    const SQL = await loadSqlJsStatic();
    const defaultReadOnly = options.readOnlyAfterSeed === true;
    const defaultMaxRows = clampInt(
      options.maxRows,
      DEFAULT_MAX_JAVA_ROWS,
      1,
      MAX_ALLOWED_JAVA_ROWS,
    );

    const db = new SQL.Database();
    try {
      if (options.schemaSql !== undefined && options.schemaSql.trim().length > 0) {
        db.run(options.schemaSql);
      }
      if (options.seedSql !== undefined && options.seedSql.trim().length > 0) {
        db.run(options.seedSql);
      }
      const initialSeedBytes = db.export();
      return new BrowserSqliteSession(
        SQL,
        db,
        initialSeedBytes,
        defaultReadOnly,
        defaultMaxRows,
        undefined,
      );
    } catch (err: unknown) {
      db.close();
      const message = err instanceof Error ? err.message : String(err);
      return new BrowserSqliteSession(
        SQL,
        null,
        null,
        defaultReadOnly,
        defaultMaxRows,
        `Seed-SQL-Fehler: ${message}`,
      );
    }
  }

  get seedError(): string | undefined {
    return this.seedErrorMessage;
  }

  get isMutated(): boolean {
    return this.mutated;
  }

  /** Monotonic counter incremented on every mutating DDL/DML operation on this session. */
  get mutationCount(): number {
    return this.mutationVersion;
  }

  /** Resets the live database back to the exact initial seed state. */
  reset(): void {
    if (this.disposed || this.initialSeedBytes === null) {
      return;
    }
    if (this.db !== null) {
      this.db.close();
    }
    this.db = new this.SQL.Database(this.initialSeedBytes);
    this.mutated = false;
  }

  /**
   * Captures a lightweight in-memory checkpoint of the current live database state
   * (used before interactive stdin replay runs so mutations before `nextLine()` are
   * never duplicated when replaying from `main()`).
   */
  exportCheckpoint(): BrowserSqliteCheckpoint | null {
    if (this.disposed || this.db === null || this.seedErrorMessage !== undefined) {
      return null;
    }
    return {
      bytes: this.db.export(),
      mutated: this.mutated,
    };
  }

  /** Restores a previously exported in-memory checkpoint onto this live session. */
  restoreCheckpoint(checkpoint: BrowserSqliteCheckpoint): void {
    if (this.disposed || this.seedErrorMessage !== undefined) {
      return;
    }
    if (this.db !== null) {
      this.db.close();
    }
    this.db = new this.SQL.Database(checkpoint.bytes);
    this.mutated = checkpoint.mutated;
  }

  /** Creates a fresh isolated session from the initial seed bytes (for JUnit PER_METHOD). */
  cloneInitial(): BrowserSqliteSession {
    if (this.initialSeedBytes === null) {
      return new BrowserSqliteSession(
        this.SQL,
        null,
        null,
        this.defaultReadOnly,
        this.defaultMaxRows,
        this.seedErrorMessage,
      );
    }
    const freshDb = new this.SQL.Database(this.initialSeedBytes);
    return new BrowserSqliteSession(
      this.SQL,
      freshDb,
      this.initialSeedBytes,
      this.defaultReadOnly,
      this.defaultMaxRows,
      undefined,
    );
  }

  /** Creates a `JavaDatabasePort` executing against this live SQLite session. */
  createJavaDatabasePort(options: BrowserJavaPortOptions = {}): JavaDatabasePort {
    const readOnly = options.readOnlyAfterSeed ?? this.defaultReadOnly;
    const maxRows = clampInt(
      options.maxRows,
      this.defaultMaxRows,
      1,
      MAX_ALLOWED_JAVA_ROWS,
    );

    const record = (entry: JavaDbStatementLogEntry): void => {
      options.onStatement?.(entry);
    };

    return {
      executeStatement: (sql: string): JavaQueryExecutionResult => {
        if (this.disposed) {
          const errorMessage = "Datenbankverbindung ist bereits geschlossen.";
          record({ sql: typeof sql === "string" ? sql : "", ok: false, errorMessage });
          return { ok: false, errorMessage };
        }
        if (this.seedErrorMessage !== undefined || this.db === null) {
          const errorMessage =
            this.seedErrorMessage ?? "Datenbank konnte nicht initialisiert werden.";
          record({ sql: typeof sql === "string" ? sql : "", ok: false, errorMessage });
          return { ok: false, errorMessage };
        }
        if (typeof sql !== "string") {
          const errorMessage = "Die SQL-Anweisung ist leer.";
          record({ sql: "", ok: false, errorMessage });
          return { ok: false, errorMessage };
        }

        const statements = splitSqlStatements(sql);
        if (statements.length === 0) {
          const errorMessage = "Die SQL-Anweisung ist leer.";
          record({ sql, ok: false, errorMessage });
          return { ok: false, errorMessage };
        }
        if (statements.length > 1) {
          const errorMessage =
            "Es ist nur genau eine SQL-Anweisung pro executeStatement()-Aufruf erlaubt.";
          record({ sql, ok: false, errorMessage });
          return { ok: false, errorMessage };
        }

        const singleSql = statements[0]!.sql;
        const validation = validateBrowserSqlStatement(singleSql, readOnly);
        if (!validation.ok) {
          record({ sql: singleSql, ok: false, errorMessage: validation.errorMessage });
          return { ok: false, errorMessage: validation.errorMessage };
        }

        let stmt;
        try {
          stmt = this.db.prepare(singleSql);
        } catch (err: unknown) {
          const errorMessage = formatGermanSqlError(err);
          record({ sql: singleSql, ok: false, errorMessage });
          return { ok: false, errorMessage };
        }

        try {
          const columnNames = stmt.getColumnNames();
          if (columnNames.length === 0) {
            stmt.step();
            const changes = this.db.getRowsModified();
            if (validation.hasDdl || (validation.hasDml && changes > 0)) {
              this.markMutated();
            }
            record({ sql: singleSql, ok: true, rowCount: 0 });
            return {
              ok: true,
              data: [],
              columnNames: [],
              columnTypes: [],
            };
          }

          const data: (string | null)[][] = [];
          const rawColumns: SqlJsValue[][] = columnNames.map(() => []);
          while (stmt.step()) {
            if (data.length >= maxRows) {
              break;
            }
            const rawRow = stmt.get();
            const formattedRow: (string | null)[] = new Array<string | null>(columnNames.length);
            for (let c = 0; c < columnNames.length; c += 1) {
              const rawCell = rawRow[c] ?? null;
              rawColumns[c]!.push(rawCell);
              formattedRow[c] = formatCellValue(rawCell);
            }
            data.push(formattedRow);
          }

          if (validation.hasDml && (this.db.getRowsModified() > 0 || data.length > 0)) {
            this.markMutated();
          }

          const columnTypes = rawColumns.map((colVals) => inferColumnType(colVals));
          record({ sql: singleSql, ok: true, rowCount: data.length });
          return {
            ok: true,
            data,
            columnNames,
            columnTypes,
          };
        } catch (err: unknown) {
          const errorMessage = formatGermanSqlError(err);
          record({ sql: singleSql, ok: false, errorMessage });
          return { ok: false, errorMessage };
        } finally {
          stmt.free();
        }
      },

      close: (): void => {
        // Per-connector closed state is enforced in `DatabaseConnector.java`;
        // the underlying session DB stays open for UI inspection/Test-SQL until
        // explicitly released via `session.dispose()` (mirrors `java-sql-worker-entry.ts`).
      },
    };
  }

  /**
   * Executes one or more ad-hoc SQL statements from the „Datenbank & SQL“-Tab
   * against the SAME live database state and returns both the query output and
   * the refreshed schema/table snapshot.
   */
  executeInteractiveSql(
    sql: string,
    options: { readonly maxRows?: number } = {},
  ): JavaDbQueryResult {
    const maxRows = clampInt(
      options.maxRows,
      DEFAULT_MAX_INTERACTIVE_ROWS,
      1,
      MAX_ALLOWED_INTERACTIVE_ROWS,
    );

    if (this.disposed || this.db === null || this.seedErrorMessage !== undefined) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        error: this.seedErrorMessage ?? "Keine aktive Datenbankverbindung.",
        snapshot: this.captureSnapshot(),
      };
    }

    const statements = splitSqlStatements(sql);
    if (statements.length === 0) {
      return {
        ok: true,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        snapshot: this.captureSnapshot(),
      };
    }

    let lastColumns: readonly string[] = [];
    let lastRows: readonly (readonly (string | null)[])[] = [];
    let lastRowCount = 0;
    let lastTruncated = false;
    let totalChanges = 0;
    let hasNonQuery = false;
    let hasDml = false;

    for (const stmtSpan of statements) {
      const { tokens } = tokenizeSql(stmtSpan.sql);
      const line = getStatementLine(stmtSpan, tokens);
      const validation = validateBrowserSqlStatement(stmtSpan.sql, this.defaultReadOnly);
      if (!validation.ok) {
        return {
          ok: false,
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          error: validation.errorMessage,
          ...(statements.length > 1 ? { errorLine: line } : {}),
          snapshot: this.captureSnapshot(),
        };
      }

      let stmt;
      try {
        stmt = this.db.prepare(stmtSpan.sql);
      } catch (err: unknown) {
        return {
          ok: false,
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          error: formatGermanSqlError(err),
          ...(statements.length > 1 ? { errorLine: line } : {}),
          snapshot: this.captureSnapshot(),
        };
      }

      try {
        const columnNames = stmt.getColumnNames();
        if (columnNames.length === 0) {
          stmt.step();
          // Clear any earlier SELECT result so e.g. `SELECT ...; INSERT ...;` reports the
          // final DML/DDL confirmation instead of a stale pre-mutation table.
          lastColumns = [];
          lastRows = [];
          lastRowCount = 0;
          lastTruncated = false;
          hasNonQuery = true;
          const changes = this.db.getRowsModified();
          if (validation.hasDdl) {
            this.markMutated();
          }
          if (validation.hasDml) {
            hasDml = true;
            totalChanges += changes;
            if (changes > 0) {
              this.markMutated();
            }
          }
        } else {
          const rows: (string | null)[][] = [];
          let truncated = false;
          while (stmt.step()) {
            if (rows.length >= maxRows) {
              // Stop immediately at maxRows + 1 so large cross-joins never spin the worker.
              truncated = true;
              break;
            }
            const rawRow = stmt.get();
            const formatted: (string | null)[] = new Array<string | null>(columnNames.length);
            for (let c = 0; c < columnNames.length; c += 1) {
              formatted[c] = formatCellValue(rawRow[c] ?? null);
            }
            rows.push(formatted);
          }
          if (validation.hasDml) {
            const changes = this.db.getRowsModified();
            hasNonQuery = true;
            hasDml = true;
            totalChanges += changes > 0 ? changes : rows.length;
            if (changes > 0 || rows.length > 0) {
              this.markMutated();
            }
          }
          lastColumns = columnNames;
          lastRows = rows;
          lastRowCount = rows.length;
          lastTruncated = truncated;
        }
      } catch (err: unknown) {
        return {
          ok: false,
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          error: formatGermanSqlError(err),
          ...(statements.length > 1 ? { errorLine: line } : {}),
          snapshot: this.captureSnapshot(),
        };
      } finally {
        stmt.free();
      }
    }

    return {
      ok: true,
      columns: lastColumns,
      rows: lastRows,
      rowCount: lastRowCount,
      truncated: lastTruncated,
      ...(hasNonQuery ? { changes: totalChanges, dml: hasDml } : {}),
      snapshot: this.captureSnapshot(),
    };
  }

  /**
   * Introspects the full ER schema (`@oide/sql-engine/schema`) and captures
   * bounded live row previews for every user table.
   */
  captureSnapshot(
    options: { readonly maxRowsPerTable?: number } = {},
  ): JavaDatabaseSnapshot {
    if (this.disposed || this.db === null || this.seedErrorMessage !== undefined) {
      return {
        schema: { tables: [] },
        tables: [],
        mutated: false,
        ...(this.seedErrorMessage !== undefined ? { seedError: this.seedErrorMessage } : {}),
      };
    }

    const maxRowsPerTable = clampInt(
      options.maxRowsPerTable,
      DEFAULT_MAX_SNAPSHOT_ROWS_PER_TABLE,
      1,
      500,
    );
    const executor = createSqlJsExecutor(this.db);
    const schema: ErSchemaModel = introspectErSchema(executor);
    const tables: JavaDatabaseTableSnapshot[] = [];

    for (const tableModel of schema.tables) {
      const quoted = quoteIdentifier(tableModel.name);
      let totalRowCount = 0;
      const countStmt = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoted}`);
      try {
        if (countStmt.step()) {
          const val = countStmt.get()[0];
          totalRowCount = typeof val === "number" ? val : Number(val ?? 0);
        }
      } finally {
        countStmt.free();
      }

      const dataStmt = this.db.prepare(`SELECT * FROM ${quoted} LIMIT ${maxRowsPerTable}`);
      try {
        const colNames = dataStmt.getColumnNames();
        const rows: (string | null)[][] = [];
        while (dataStmt.step()) {
          const rawRow = dataStmt.get();
          const formatted: (string | null)[] = new Array<string | null>(colNames.length);
          for (let c = 0; c < colNames.length; c += 1) {
            formatted[c] = formatCellValue(rawRow[c] ?? null);
          }
          rows.push(formatted);
        }
        tables.push({
          name: tableModel.name,
          columns: colNames.length > 0 ? colNames : tableModel.columns.map((c) => c.name),
          rows,
          totalRowCount,
          truncated: totalRowCount > rows.length,
        });
      } finally {
        dataStmt.free();
      }
    }

    return {
      schema,
      tables,
      mutated: this.mutated,
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.db !== null) {
      try {
        this.db.close();
      } catch {
        // Ignore already-closed errors
      }
      this.db = null;
    }
  }
}
