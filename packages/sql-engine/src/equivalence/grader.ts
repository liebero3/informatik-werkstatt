import type { DiagnosticItem, GraderResult, GraderTestCaseResult } from "@oide/contracts";
import { openSealedMemoryDb } from "../lockdown/sealed-memory-db.js";
import { checkSqlProfile, type SqlProfile } from "../profile/abitur-nrw.js";
import { splitSqlStatements } from "../profile/sql-splitter.js";
import type { SqlRow } from "../schema/introspect.js";

const FLOAT_TOLERANCE = 1e-9;
const MAX_DIFF_SAMPLES = 3;

export interface SqlDatasetSpec {
  readonly name: string;
  readonly hidden?: boolean;
  readonly seedSql: string;
}

export interface SqlEquivalenceRequest {
  readonly referenceSql: string;
  readonly studentSql: string;
  readonly datasets: readonly SqlDatasetSpec[];
  readonly orderSensitive?: boolean;
  readonly columnAliasInsensitive?: boolean;
  readonly profile?: SqlProfile;
  readonly maxRows?: number;
  readonly filePath?: string;
}

export interface SqlDatasetDiffSummary {
  readonly expectedRowCount: number;
  readonly actualRowCount: number;
  readonly missingRowCount: number;
  readonly extraRowCount: number;
  readonly columnMismatch: boolean;
  readonly orderMismatch: boolean;
  readonly sampleMissingRows?: readonly SqlRow[];
  readonly sampleExtraRows?: readonly SqlRow[];
}

export interface SqlDatasetGradeResult {
  readonly name: string;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly messageDe: string;
  readonly diff?: SqlDatasetDiffSummary;
}

export interface SqlEquivalenceGradeReport extends GraderResult {
  readonly datasets: readonly SqlDatasetGradeResult[];
}

interface QueryExecutionOutput {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly truncated: boolean;
}

function executeScriptAndCaptureLast(seedSql: string, querySql: string, maxRows: number): QueryExecutionOutput {
  const db = openSealedMemoryDb();
  try {
    if (seedSql.trim().length > 0) {
      db.exec(seedSql);
    }

    const statements = splitSqlStatements(querySql);
    if (statements.length === 0) {
      return { columns: [], rows: [], truncated: false };
    }

    for (let i = 0; i < statements.length - 1; i += 1) {
      db.exec(statements[i]!.sql);
    }

    const lastSql = statements[statements.length - 1]!.sql;
    const stmt = db.prepare(lastSql);
    const meta = stmt.columns();
    if (meta.length === 0) {
      stmt.run();
      return { columns: [], rows: [], truncated: false };
    }

    const allRows = stmt.all();
    const truncated = allRows.length > maxRows;
    const rows = truncated ? allRows.slice(0, maxRows) : allRows;
    const columns = meta.map((c) => c.name);
    return { columns, rows, truncated };
  } finally {
    db.close();
  }
}

type CanonicalCell = null | number | string;

function normalizeCell(value: unknown): CanonicalCell {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    if (Object.is(value, -0)) {
      return 0;
    }
    return value;
  }
  if (typeof value === "bigint") {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  return String(value);
}

function cellsEqual(a: CanonicalCell, b: CanonicalCell): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) {
      return true;
    }
    return Math.abs(a - b) <= FLOAT_TOLERANCE;
  }
  return false;
}

function rowsEqual(a: readonly CanonicalCell[], b: readonly CanonicalCell[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (!cellsEqual(a[i]!, b[i]!)) {
      return false;
    }
  }
  return true;
}

function cellSortKey(cell: CanonicalCell): string {
  if (cell === null) {
    return "0:";
  }
  if (typeof cell === "number") {
    // Quantize to 1e-8 buckets for deterministic sorting near float tolerance
    const quantized = Math.round(cell * 1e8) / 1e8;
    return `1:${quantized.toFixed(8)}`;
  }
  return `2:${cell}`;
}

function rowSortKey(row: readonly CanonicalCell[]): string {
  return row.map(cellSortKey).join("\u001f");
}

function extractCanonicalRows(
  rows: readonly SqlRow[],
  columns: readonly string[],
): CanonicalCell[][] {
  return rows.map((row) => columns.map((col) => normalizeCell(row[col])));
}

interface CompareOutcome {
  readonly passed: boolean;
  readonly diff: SqlDatasetDiffSummary;
  readonly messageDe: string;
}

function compareResults(
  expected: QueryExecutionOutput,
  actual: QueryExecutionOutput,
  orderSensitive: boolean,
  columnAliasInsensitive: boolean,
  hidden: boolean,
): CompareOutcome {
  const colCountMismatch = expected.columns.length !== actual.columns.length;
  const colNameMismatch =
    !columnAliasInsensitive &&
    !colCountMismatch &&
    expected.columns.some((col, idx) => col.toLowerCase() !== actual.columns[idx]!.toLowerCase());

  if (colCountMismatch || colNameMismatch) {
    const diff: SqlDatasetDiffSummary = {
      expectedRowCount: expected.rows.length,
      actualRowCount: actual.rows.length,
      missingRowCount: expected.rows.length,
      extraRowCount: actual.rows.length,
      columnMismatch: true,
      orderMismatch: false,
    };
    const msg = hidden
      ? "Die Spaltenstruktur deiner Abfrage stimmt im verdeckten Testdatensatz nicht mit der Lösung überein."
      : colCountMismatch
        ? `Falsche Spaltenanzahl: erwartet ${expected.columns.length} Spalte(n) (${expected.columns.join(", ")}), erhalten ${actual.columns.length} Spalte(n).`
        : `Spaltennamen weichen ab: erwartet (${expected.columns.join(", ")}), erhalten (${actual.columns.join(", ")}).`;
    return { passed: false, diff, messageDe: msg };
  }

  const expCanon = extractCanonicalRows(expected.rows, expected.columns);
  const actCanon = extractCanonicalRows(actual.rows, actual.columns);

  if (orderSensitive) {
    let exactMatch = expCanon.length === actCanon.length;
    if (exactMatch) {
      for (let i = 0; i < expCanon.length; i += 1) {
        if (!rowsEqual(expCanon[i]!, actCanon[i]!)) {
          exactMatch = false;
          break;
        }
      }
    }

    if (exactMatch) {
      return {
        passed: true,
        diff: {
          expectedRowCount: expected.rows.length,
          actualRowCount: actual.rows.length,
          missingRowCount: 0,
          extraRowCount: 0,
          columnMismatch: false,
          orderMismatch: false,
        },
        messageDe: "Ergebnis und Reihenfolge stimmen vollständig überein.",
      };
    }

    // Check if multiset matches (then it is purely an ORDER BY mismatch)
    const multiset = diffMultiset(expCanon, actCanon, expected.rows, actual.rows, hidden);
    const isOrderOnly = multiset.missingRowCount === 0 && multiset.extraRowCount === 0;
    const diff: SqlDatasetDiffSummary = {
      ...multiset,
      orderMismatch: isOrderOnly,
    };
    const messageDe = isOrderOnly
      ? hidden
        ? "Die Zeilenmenge stimmt im verdeckten Datensatz, aber die Sortierreihenfolge (ORDER BY) weicht ab."
        : "Die Zeilen stimmen überein, aber die Sortierreihenfolge (ORDER BY) stimmt nicht."
      : formatRowDiffMessage(diff, hidden);
    return { passed: false, diff, messageDe };
  }

  // Order-insensitive multiset comparison
  const multiset = diffMultiset(expCanon, actCanon, expected.rows, actual.rows, hidden);
  const passed = multiset.missingRowCount === 0 && multiset.extraRowCount === 0;
  return {
    passed,
    diff: multiset,
    messageDe: passed
      ? "Ergebnis stimmt vollständig überein."
      : formatRowDiffMessage(multiset, hidden),
  };
}

function diffMultiset(
  expCanon: readonly (readonly CanonicalCell[])[],
  actCanon: readonly (readonly CanonicalCell[])[],
  expRows: readonly SqlRow[],
  actRows: readonly SqlRow[],
  hidden: boolean,
): SqlDatasetDiffSummary {
  const expIndexed = expCanon
    .map((cells, idx) => ({ cells, key: rowSortKey(cells), row: expRows[idx]! }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const actIndexed = actCanon
    .map((cells, idx) => ({ cells, key: rowSortKey(cells), row: actRows[idx]! }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const matchedAct = new Uint8Array(actIndexed.length);
  const missingRows: SqlRow[] = [];

  for (const expItem of expIndexed) {
    let found = false;
    for (let j = 0; j < actIndexed.length; j += 1) {
      if (matchedAct[j] === 1) {
        continue;
      }
      if (rowsEqual(expItem.cells, actIndexed[j]!.cells)) {
        matchedAct[j] = 1;
        found = true;
        break;
      }
    }
    if (!found) {
      missingRows.push(expItem.row);
    }
  }

  const extraRows: SqlRow[] = [];
  for (let j = 0; j < actIndexed.length; j += 1) {
    if (matchedAct[j] === 0) {
      extraRows.push(actIndexed[j]!.row);
    }
  }

  return {
    expectedRowCount: expRows.length,
    actualRowCount: actRows.length,
    missingRowCount: missingRows.length,
    extraRowCount: extraRows.length,
    columnMismatch: false,
    orderMismatch: false,
    ...(!hidden && missingRows.length > 0
      ? { sampleMissingRows: missingRows.slice(0, MAX_DIFF_SAMPLES) }
      : {}),
    ...(!hidden && extraRows.length > 0
      ? { sampleExtraRows: extraRows.slice(0, MAX_DIFF_SAMPLES) }
      : {}),
  };
}

function formatRowDiffMessage(diff: SqlDatasetDiffSummary, hidden: boolean): string {
  if (hidden) {
    return `Abweichung im verdeckten Testdatensatz (erwartet ${diff.expectedRowCount} Zeile(n), erhalten ${diff.actualRowCount}; fehlend: ${diff.missingRowCount}, überzählig: ${diff.extraRowCount}).`;
  }
  return `Ergebnis weicht ab: erwartet ${diff.expectedRowCount} Zeile(n), erhalten ${diff.actualRowCount} (fehlend: ${diff.missingRowCount}, überzählig: ${diff.extraRowCount}).`;
}

/**
 * Grades a student SQL query against a reference SQL query across one or more isolated
 * `:memory:` datasets (including optional `hidden` datasets whose row contents are never leaked).
 */
export function gradeSqlEquivalence(request: SqlEquivalenceRequest): SqlEquivalenceGradeReport {
  const totalStart = performance.now();
  const profile = request.profile ?? "abitur-nrw";
  const orderSensitive = request.orderSensitive ?? false;
  const columnAliasInsensitive = request.columnAliasInsensitive ?? false;
  const maxRows = request.maxRows ?? 10_000;
  const filePath = request.filePath ?? "query.sql";

  const diagnostics: DiagnosticItem[] = checkSqlProfile(request.studentSql, profile, { filePath });
  const hasBlockingProfileError = diagnostics.some((d) => d.severity === "error");

  if (hasBlockingProfileError) {
    const datasetResults: SqlDatasetGradeResult[] = request.datasets.map((ds) => ({
      name: ds.name,
      hidden: ds.hidden === true,
      passed: false,
      durationMs: 0,
      messageDe: "Abfrage wurde wegen eines Profil- oder Syntaxfehlers nicht ausgeführt.",
    }));
    const testCases: GraderTestCaseResult[] = datasetResults.map((ds) => ({
      name: ds.name,
      tier: ds.hidden ? "hidden" : "visible",
      passed: false,
      messageDe: ds.messageDe,
      durationMs: ds.durationMs,
    }));
    return {
      passed: false,
      score: 0,
      durationMs: Math.max(0, performance.now() - totalStart),
      diagnostics,
      testCases,
      datasets: datasetResults,
    };
  }

  const datasetResults: SqlDatasetGradeResult[] = [];
  let syntaxDiagEmitted = false;

  for (const ds of request.datasets) {
    const dsStart = performance.now();
    const isHidden = ds.hidden === true;

    let expected: QueryExecutionOutput;
    try {
      expected = executeScriptAndCaptureLast(ds.seedSql, request.referenceSql, maxRows);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      datasetResults.push({
        name: ds.name,
        hidden: isHidden,
        passed: false,
        durationMs: Math.max(0, performance.now() - dsStart),
        messageDe: `Interner Fehler in der Referenzlösung: ${msg}`,
      });
      continue;
    }

    let actual: QueryExecutionOutput;
    try {
      actual = executeScriptAndCaptureLast(ds.seedSql, request.studentSql, maxRows);
    } catch (err: unknown) {
      const rawError = err instanceof Error ? err.message : String(err);
      if (!syntaxDiagEmitted) {
        syntaxDiagEmitted = true;
        diagnostics.push({
          id: `sql-S020-${diagnostics.length + 1}`,
          severity: "error",
          code: "S020",
          messageDe: `SQL-Ausführungsfehler: ${rawError}`,
          hintDe: "Prüfe Tabellen- und Spaltennamen sowie die SQL-Syntax.",
          targetRef: {
            kind: "sql_task",
            filePath,
            statementIndex: 0,
          },
        });
      }
      datasetResults.push({
        name: ds.name,
        hidden: isHidden,
        passed: false,
        durationMs: Math.max(0, performance.now() - dsStart),
        messageDe: `SQL-Fehler bei der Ausführung: ${rawError}`,
      });
      continue;
    }

    const comparison = compareResults(
      expected,
      actual,
      orderSensitive,
      columnAliasInsensitive,
      isHidden,
    );

    datasetResults.push({
      name: ds.name,
      hidden: isHidden,
      passed: comparison.passed,
      durationMs: Math.max(0, performance.now() - dsStart),
      messageDe: comparison.messageDe,
      diff: comparison.diff,
    });
  }

  const passedCount = datasetResults.filter((r) => r.passed).length;
  const totalCount = datasetResults.length;
  const passed = totalCount > 0 && passedCount === totalCount;
  const score = totalCount > 0 ? passedCount / totalCount : 0;

  const testCases: GraderTestCaseResult[] = datasetResults.map((ds) => ({
    name: ds.name,
    tier: ds.hidden ? "hidden" : "visible",
    passed: ds.passed,
    messageDe: ds.messageDe,
    durationMs: ds.durationMs,
  }));

  return {
    passed,
    score,
    durationMs: Math.max(0, performance.now() - totalStart),
    diagnostics,
    testCases,
    datasets: datasetResults,
  };
}
