import type { DiagnosticItem, GraderResult, GraderTestCaseResult } from "@oide/contracts";
import { toSqlRow } from "../lockdown/result-table.js";
import { openSealedMemoryDb, readQueryTable } from "../lockdown/sealed-memory-db.js";
import { checkSqlProfile, type SqlProfile } from "../profile/abitur-nrw.js";
import { splitSqlStatements, tokenizeSql } from "../profile/sql-splitter.js";
import type { SqlQueryTable, SqlRow } from "../schema/introspect.js";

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
  readonly truncatedMismatch?: boolean;
  readonly sampleMissingRows?: readonly SqlRow[];
  readonly sampleExtraRows?: readonly SqlRow[];
}

export interface SqlDatasetGradeResult {
  readonly name: string;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly messageDe: string;
  /** The reference itself failed on this dataset, so this says nothing about the learner's query. */
  readonly referenceFailed?: true;
  readonly diff?: SqlDatasetDiffSummary;
}

export interface SqlEquivalenceGradeReport extends GraderResult {
  readonly datasets: readonly SqlDatasetGradeResult[];
}

interface QueryExecutionOutput extends SqlQueryTable {
  readonly truncated: boolean;
}

const EMPTY_OUTPUT: QueryExecutionOutput = { columns: [], sqlNames: [], rows: [], truncated: false };

function executeScriptAndCaptureLast(seedSql: string, querySql: string, maxRows: number): QueryExecutionOutput {
  const db = openSealedMemoryDb();
  try {
    if (seedSql.trim().length > 0) {
      db.exec(seedSql);
    }

    const statements = splitSqlStatements(querySql);
    if (statements.length === 0) {
      return EMPTY_OUTPUT;
    }

    for (let i = 0; i < statements.length - 1; i += 1) {
      db.exec(statements[i]!.sql);
    }

    const lastSql = statements[statements.length - 1]!.sql;
    const stmt = db.prepare(lastSql);
    if (stmt.columns().length === 0) {
      stmt.run();
      return EMPTY_OUTPUT;
    }

    const table = readQueryTable(stmt);
    const truncated = table.rows.length > maxRows;
    return { ...table, rows: truncated ? table.rows.slice(0, maxRows) : table.rows, truncated };
  } finally {
    db.close();
  }
}

type CanonicalCell =
  | { readonly kind: "null" }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "bigint"; readonly value: string }
  | { readonly kind: "blob"; readonly hex: string }
  | { readonly kind: "text"; readonly value: string };

function normalizeCell(value: unknown): CanonicalCell {
  if (value === null || value === undefined) {
    return { kind: "null" };
  }
  if (typeof value === "number") {
    return { kind: "number", value: Object.is(value, -0) ? 0 : value };
  }
  if (typeof value === "bigint") {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum)
      ? { kind: "number", value: asNum }
      : { kind: "bigint", value: value.toString() };
  }
  if (value instanceof Uint8Array) {
    return { kind: "blob", hex: Buffer.from(value).toString("hex") };
  }
  return { kind: "text", value: String(value) };
}

function cellsEqual(a: CanonicalCell, b: CanonicalCell): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "null":
      return true;
    case "number": {
      const bVal = (b as { readonly kind: "number"; readonly value: number }).value;
      if (Number.isNaN(a.value) && Number.isNaN(bVal)) {
        return true;
      }
      return Math.abs(a.value - bVal) <= FLOAT_TOLERANCE;
    }
    case "bigint":
      return a.value === (b as { readonly kind: "bigint"; readonly value: string }).value;
    case "blob":
      return a.hex === (b as { readonly kind: "blob"; readonly hex: string }).hex;
    case "text":
      return a.value === (b as { readonly kind: "text"; readonly value: string }).value;
  }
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

function rowHasNonIntegerFloat(row: readonly CanonicalCell[]): boolean {
  for (const cell of row) {
    if (cell.kind === "number" && !Number.isInteger(cell.value)) {
      return true;
    }
  }
  return false;
}

function cellSortKey(cell: CanonicalCell): string {
  switch (cell.kind) {
    case "null":
      return "0:";
    case "number": {
      const quantized = Math.round(cell.value * 1e8) / 1e8;
      return `1:${quantized.toFixed(8)}`;
    }
    case "bigint":
      return `2:${cell.value}`;
    case "blob":
      return `3:${cell.hex}`;
    case "text":
      return `4:${cell.value}`;
  }
}

function rowSortKey(row: readonly CanonicalCell[]): string {
  return row.map(cellSortKey).join("\u001f");
}

function extractCanonicalRows(rows: SqlQueryTable["rows"]): CanonicalCell[][] {
  return rows.map((cells) => cells.map(normalizeCell));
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
  if (expected.truncated !== actual.truncated) {
    const diff: SqlDatasetDiffSummary = {
      expectedRowCount: expected.rows.length,
      actualRowCount: actual.rows.length,
      missingRowCount: expected.truncated ? 1 : 0,
      extraRowCount: actual.truncated ? 1 : 0,
      columnMismatch: false,
      orderMismatch: false,
      truncatedMismatch: true,
    };
    const msg = hidden
      ? "Die Ergebnismenge deiner Abfrage überschreitet das Zeilenlimit im verdeckten Testdatensatz."
      : actual.truncated
        ? "Deine Abfrage liefert mehr Zeilen als das zulässige Maximum und wurde gekürzt."
        : "Die Zeilenanzahl deiner Abfrage weicht vom gekürzten Referenzergebnis ab.";
    return { passed: false, diff, messageDe: msg };
  }

  const colCountMismatch = expected.columns.length !== actual.columns.length;
  const colNameMismatch =
    !columnAliasInsensitive &&
    !colCountMismatch &&
    expected.sqlNames.some((col, idx) => col.toLowerCase() !== actual.sqlNames[idx]!.toLowerCase());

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
        ? `Falsche Spaltenanzahl: erwartet ${expected.columns.length} Spalte(n) (${expected.sqlNames.join(", ")}), erhalten ${actual.columns.length} Spalte(n).`
        : `Spaltennamen weichen ab: erwartet (${expected.sqlNames.join(", ")}), erhalten (${actual.sqlNames.join(", ")}).`;
    return { passed: false, diff, messageDe: msg };
  }

  const expCanon = extractCanonicalRows(expected.rows);
  const actCanon = extractCanonicalRows(actual.rows);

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
    const multiset = diffMultiset(expCanon, actCanon, expected, actual, hidden);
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
  const multiset = diffMultiset(expCanon, actCanon, expected, actual, hidden);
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
  expected: SqlQueryTable,
  actual: SqlQueryTable,
  hidden: boolean,
): SqlDatasetDiffSummary {
  interface BucketEntry {
    readonly cells: readonly CanonicalCell[];
    readonly row: readonly unknown[];
    matched: boolean;
  }

  // O(N) frequency-bucket map keyed by canonical row key
  const actBuckets = new Map<string, BucketEntry[]>();
  const floatEntries: BucketEntry[] = [];

  for (let j = 0; j < actCanon.length; j += 1) {
    const cells = actCanon[j]!;
    const key = rowSortKey(cells);
    const entry: BucketEntry = { cells, row: actual.rows[j]!, matched: false };
    let bucket = actBuckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      actBuckets.set(key, bucket);
    }
    bucket.push(entry);
    if (rowHasNonIntegerFloat(cells)) {
      floatEntries.push(entry);
    }
  }

  const missingRows: (readonly unknown[])[] = [];

  for (let i = 0; i < expCanon.length; i += 1) {
    const cells = expCanon[i]!;
    const key = rowSortKey(cells);
    let found = false;

    const bucket = actBuckets.get(key);
    if (bucket !== undefined) {
      for (const entry of bucket) {
        if (!entry.matched && rowsEqual(cells, entry.cells)) {
          entry.matched = true;
          found = true;
          break;
        }
      }
    }

    // Fallback for floats straddling a 1e-8 quantization boundary
    if (!found && floatEntries.length > 0 && rowHasNonIntegerFloat(cells)) {
      for (const entry of floatEntries) {
        if (!entry.matched && rowsEqual(cells, entry.cells)) {
          entry.matched = true;
          found = true;
          break;
        }
      }
    }

    if (!found) {
      missingRows.push(expected.rows[i]!);
    }
  }

  const extraRows: (readonly unknown[])[] = [];
  for (const bucket of actBuckets.values()) {
    for (const entry of bucket) {
      if (!entry.matched) {
        extraRows.push(entry.row);
      }
    }
  }

  const sample = (table: SqlQueryTable, rows: SqlQueryTable["rows"]): readonly SqlRow[] =>
    rows.slice(0, MAX_DIFF_SAMPLES).map((cells) => toSqlRow(table.columns, cells));

  return {
    expectedRowCount: expected.rows.length,
    actualRowCount: actual.rows.length,
    missingRowCount: missingRows.length,
    extraRowCount: extraRows.length,
    columnMismatch: false,
    orderMismatch: false,
    ...(!hidden && missingRows.length > 0
      ? { sampleMissingRows: sample(expected, missingRows) }
      : {}),
    ...(!hidden && extraRows.length > 0
      ? { sampleExtraRows: sample(actual, extraRows) }
      : {}),
  };
}

function formatRowDiffMessage(diff: SqlDatasetDiffSummary, hidden: boolean): string {
  if (hidden) {
    return `Abweichung im verdeckten Testdatensatz (erwartet ${diff.expectedRowCount} Zeile(n), erhalten ${diff.actualRowCount}; fehlend: ${diff.missingRowCount}, überzählig: ${diff.extraRowCount}).`;
  }
  return `Ergebnis weicht ab: erwartet ${diff.expectedRowCount} Zeile(n), erhalten ${diff.actualRowCount} (fehlend: ${diff.missingRowCount}, überzählig: ${diff.extraRowCount}).`;
}

function isSingleReadOnlyReference(sql: string): boolean {
  const stmts = splitSqlStatements(sql);
  if (stmts.length !== 1) {
    return false;
  }
  const { tokens } = tokenizeSql(stmts[0]!.sql);
  const first = tokens[0];
  return (
    first?.kind === "word" &&
    (first.upper === "SELECT" || first.upper === "VALUES" || first.upper === "WITH")
  );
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

  // Prevent multi-statement DDL/trigger exfiltration tricks when grading a single SELECT task
  if (isSingleReadOnlyReference(request.referenceSql) && splitSqlStatements(request.studentSql).length > 1) {
    diagnostics.push({
      id: `sql-S016-${diagnostics.length + 1}`,
      severity: "error",
      code: "S016",
      messageDe: "Für diese Aufgabe ist genau eine einzelne SELECT-Abfrage erlaubt (keine Mehrfach-Statements).",
      hintDe: "Entferne zusätzliche SQL-Anweisungen vor oder nach deiner SELECT-Abfrage.",
      targetRef: {
        kind: "sql_task",
        filePath,
        statementIndex: 1,
      },
    });
  }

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
      if (isHidden && expected.columns.length === 0) {
        throw new Error("Die Referenzlösung liefert kein Ergebnis.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      datasetResults.push({
        name: ds.name,
        hidden: isHidden,
        passed: false,
        referenceFailed: true,
        durationMs: Math.max(0, performance.now() - dsStart),
        messageDe: isHidden
          ? "Fehler bei der Ausführung auf einem verdeckten Prüfdatensatz."
          : `Interner Fehler in der Referenzlösung: ${msg}`,
      });
      continue;
    }

    let actual: QueryExecutionOutput;
    try {
      actual = executeScriptAndCaptureLast(ds.seedSql, request.studentSql, maxRows);
    } catch (err: unknown) {
      const rawError = err instanceof Error ? err.message : String(err);
      const redactedMsg = "Fehler bei der Ausführung auf einem verdeckten Prüfdatensatz.";
      if (!syntaxDiagEmitted) {
        syntaxDiagEmitted = true;
        diagnostics.push({
          id: `sql-S020-${diagnostics.length + 1}`,
          severity: "error",
          code: "S020",
          messageDe: isHidden ? redactedMsg : `SQL-Ausführungsfehler: ${rawError}`,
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
        messageDe: isHidden ? redactedMsg : `SQL-Fehler bei der Ausführung: ${rawError}`,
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
