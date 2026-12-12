import type { DiagnosticItem } from "@oide/contracts";
import { openSealedMemoryDb, createSealedQueryExecutor } from "../lockdown/sealed-memory-db.js";
import { checkSqlProfile, type SqlProfile } from "../profile/abitur-nrw.js";
import { splitSqlStatements, tokenizeSql } from "../profile/sql-splitter.js";
import { introspectErSchema, type ErSchemaModel, type SqlRow } from "../schema/introspect.js";
import { stepSelectQuery, type QueryStepSnapshot } from "../stepper/query-stepper.js";

export interface SqlExecuteRequest {
  readonly sql: string;
  readonly seedSql: string;
  readonly profile?: SqlProfile;
  readonly maxRows?: number;
  readonly includeSteps?: boolean;
  readonly includeSchema?: boolean;
}

export interface SqlExecuteQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly changes?: number;
  readonly error?: string;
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

function getLeadingKeyword(sql: string): string | null {
  const { tokens } = tokenizeSql(sql);
  const first = tokens[0];
  if (first?.kind === "word") {
    return first.upper;
  }
  return null;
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

    let lastColumns: string[] = [];
    let lastRows: SqlRow[] = [];
    let lastRowCount = 0;
    let lastTruncated = false;
    let totalChanges = 0;
    let hasDmlChanges = false;
    let schemaDirty = false;

    for (const stmtPart of statements) {
      const leading = getLeadingKeyword(stmtPart.sql);
      if (leading === "VACUUM") {
        return {
          profileDiagnostics,
          schema,
          steps: [],
          result: {
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            error: "VACUUM ist in der isolierten Ausführungsumgebung nicht erlaubt.",
          },
        };
      }

      try {
        const prepared = db.prepare(stmtPart.sql);
        const colMeta = prepared.columns();
        if (colMeta.length > 0) {
          const allRows = prepared.all();
          lastColumns = colMeta.map((c) => c.name);
          lastRowCount = allRows.length;
          lastTruncated = allRows.length > maxRows;
          lastRows = lastTruncated ? allRows.slice(0, maxRows) : allRows;
        } else {
          const runRes = prepared.run();
          totalChanges += Number(runRes.changes);
          hasDmlChanges = true;
          if (leading === "CREATE" || leading === "ALTER" || leading === "DROP") {
            schemaDirty = true;
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          profileDiagnostics,
          schema,
          steps: [],
          result: {
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            error: message,
          },
        };
      }
    }

    if (schemaDirty && includeSchema) {
      schema = introspectErSchema(executor);
    }

    if (includeSteps && statements.length === 1) {
      try {
        steps = stepSelectQuery(executor, request.sql, maxRows);
      } catch {
        steps = [];
      }
    }

    return {
      profileDiagnostics,
      schema,
      steps,
      result: {
        columns: lastColumns,
        rows: lastRows,
        rowCount: lastRowCount,
        truncated: lastTruncated,
        ...(hasDmlChanges ? { changes: totalChanges } : {}),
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
