import type { DiagnosticItem } from "@oide/contracts";
import { toSqlRow } from "../lockdown/result-table.js";
import {
  createSealedQueryExecutor,
  openSealedMemoryDb,
  readQueryTable,
} from "../lockdown/sealed-memory-db.js";
import { checkSqlProfile, type SqlProfile } from "../profile/abitur-nrw.js";
import {
  offsetToLineCol,
  splitSqlStatements,
  tokenizeSql,
  type SqlStatementSpan,
  type SqlToken,
} from "../profile/sql-splitter.js";
import {
  introspectErSchema,
  type ErSchemaModel,
  type SqlQueryTable,
  type SqlRow,
} from "../schema/introspect.js";
import { stepSelectQuery, type QueryStepSnapshot } from "../stepper/query-stepper.js";
import { signalStart } from "./signal-start.js";

export interface SqlExecuteRequest {
  readonly sql: string;
  readonly seedSql: string;
  readonly profile?: SqlProfile;
  readonly maxRows?: number;
  readonly includeSteps?: boolean;
  readonly includeSchema?: boolean;
}

export interface SqlResultTable {
  /** Line of the query in the submitted SQL text (1-based). */
  readonly line: number;
  readonly columns: readonly string[];
  /** Missing if this is the last query and its rows are already in the `rows` of the result. */
  readonly rows?: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
}

/** `columns`, `rows`, `rowCount` and `truncated` describe the last query of the script. */
export interface SqlExecuteQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
  /** Rows changed by the whole script, without rolled back changes. */
  readonly changes?: number;
  /** Whether a statement that can change rows ran. Set together with `changes`. */
  readonly dml?: boolean;
  readonly error?: string;
  /** Line of the failed statement (1-based), only set for scripts with several statements. */
  readonly errorLine?: number;
  /** Results of all queries in script order, set for several queries or if a later statement failed. */
  readonly tables?: readonly SqlResultTable[];
}

export interface SqlExecutePayload {
  readonly profileDiagnostics: readonly DiagnosticItem[];
  readonly schema: ErSchemaModel;
  readonly steps: readonly QueryStepSnapshot[];
  readonly result: SqlExecuteQueryResult;
}

function safeJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === "bigint") {
      return val.toString();
    }
    if (val instanceof Uint8Array) {
      return `[BLOB ${val.byteLength} B]`;
    }
    return val;
  });
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function clampRows(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(500, Math.max(1, Math.floor(value)));
}

const DML_KEYWORDS: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "WITH"]);

/** Line of the first token, so comments above a statement do not count. */
function getStatementLine(span: SqlStatementSpan, tokens: readonly SqlToken[]): number {
  return span.startLine + offsetToLineCol(span.sql, tokens[0]?.startOffset ?? 0).line - 1;
}

/** An open transaction (`name: null` for `BEGIN`) or savepoint with the change count at its start. */
interface ChangeMark {
  readonly name: string | null;
  readonly changes: number;
}

/** Compares like SQLite: quotes are not part of a name, and only ASCII letters ignore case. */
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

/** Updates the open `marks` for a transaction statement and returns the change count after it. */
function applyTransaction(tokens: readonly SqlToken[], marks: ChangeMark[], changes: number): number {
  const words = tokens.map((token) => token.upper);
  // The savepoint name is always the last token.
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

/**
 * Splits the row limit between all results of a script. Small results stay complete and leave
 * their unused share to the larger ones.
 */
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

function executeRequest(request: SqlExecuteRequest): SqlExecutePayload {
  const profile: SqlProfile = request.profile === "sqlite-standard" ? "sqlite-standard" : "abitur-nrw";
  const maxRows = clampRows(request.maxRows, 200);
  const includeSchema = request.includeSchema !== false;
  const includeSteps = request.includeSteps !== false;

  const profileDiagnostics = checkSqlProfile(request.sql, profile);

  const db = openSealedMemoryDb({ allowReadOnlyPragmas: true });
  const executor = createSealedQueryExecutor(db);

  let schema: ErSchemaModel = { tables: [] };
  let steps: QueryStepSnapshot[] = [];

  try {
    if (request.seedSql.trim().length > 0) {
      try {
        db.exec(request.seedSql);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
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
        if (leading === "VACUUM") {
          throw new Error("VACUUM ist in der isolierten Ausführungsumgebung nicht erlaubt.");
        }
        const prepared = db.prepare(stmtPart.sql);
        if (prepared.columns().length > 0) {
          const table = readQueryTable(prepared);
          queries.push({
            line,
            table: { ...table, rows: table.rows.slice(0, maxRows) },
            rowCount: table.rows.length,
          });
        } else {
          const runRes = prepared.run();
          hasNonQuery = true;
          // SQLite keeps the change counter of the last DML statement during all other statements.
          if (leading !== null && DML_KEYWORDS.has(leading)) {
            hasDml = true;
            totalChanges += Number(runRes.changes);
          } else if (leading === "CREATE" || leading === "ALTER" || leading === "DROP") {
            schemaDirty = true;
          } else {
            totalChanges = applyTransaction(tokens, openMarks, totalChanges);
          }
        }
      } catch (err: unknown) {
        failure = {
          error: err instanceof Error ? err.message : String(err),
          ...(statements.length > 1 ? { errorLine: line } : {}),
        };
        break;
      }
    }

    const shares = shareRowLimit(queries.map((query) => query.rowCount), maxRows);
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

async function main(): Promise<void> {
  try {
    const rawInput = await readAllStdin();
    const request = JSON.parse(rawInput) as SqlExecuteRequest;
    await signalStart();
    const payload = executeRequest(request);
    process.stdout.write(`${safeJsonStringify({ ok: true, payload })}\n`);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(
      `${safeJsonStringify({ ok: false, errorCode: "crashed", message })}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
