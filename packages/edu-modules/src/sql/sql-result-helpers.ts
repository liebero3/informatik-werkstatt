import type { SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import type {
  SqlCellValue as ComparableSqlCellValue,
  SqlComparableResult,
  SqlComparisonResult,
} from "../run-compare.js";

export const DEFAULT_SQL_CELL_PREVIEW_CHARS = 72;

export type SqlCellKind = "null" | "empty" | "value";

export interface SqlCellDisplay {
  readonly kind: SqlCellKind;
  readonly fullText: string;
  readonly previewText: string;
  readonly isTruncated: boolean;
  readonly ariaLabel?: string;
}

/**
 * Classifies a SQL cell value so `NULL`, empty string `""`, and long/truncated
 * text values are unambiguously distinguishable in both table and card views (#124).
 */
export function classifySqlCell(
  value: unknown,
  maxPreviewChars: number = DEFAULT_SQL_CELL_PREVIEW_CHARS,
): SqlCellDisplay {
  if (value === null || value === undefined) {
    return {
      kind: "null",
      fullText: "NULL",
      previewText: "NULL",
      isTruncated: false,
      ariaLabel: "NULL (kein Wert)",
    };
  }

  if (typeof value === "string" && value.length === 0) {
    return {
      kind: "empty",
      fullText: "",
      previewText: '""',
      isTruncated: false,
      ariaLabel: "Leerer Text (leere Zeichenkette)",
    };
  }

  const fullText = typeof value === "object" ? JSON.stringify(value) : String(value);
  const limit = Math.max(8, Math.floor(maxPreviewChars));
  if (fullText.length > limit) {
    return {
      kind: "value",
      fullText,
      previewText: `${fullText.slice(0, limit - 1)}…`,
      isTruncated: true,
    };
  }

  return {
    kind: "value",
    fullText,
    previewText: fullText,
    isTruncated: false,
  };
}

/**
 * Resolves the effective pinned reference column (Bezugsspalte).
 * Defaults to the first column when `columns.length >= 2` and no explicit override is set.
 */
export function resolvePinnedColumn(
  columns: readonly string[],
  requested: string | null | undefined,
): string | null {
  if (columns.length === 0) {
    return null;
  }
  if (requested === null) {
    return null;
  }
  if (requested !== undefined && columns.includes(requested)) {
    return requested;
  }
  return columns.length >= 2 ? columns[0]! : null;
}

/**
 * Orders table columns so an active pinned reference column is placed first
 * (for collision-free `position: sticky; left`), preserving the original SQL order
 * for all remaining columns.
 */
export function orderColumnsWithPinned(
  columns: readonly string[],
  pinnedColumn: string | null,
): readonly string[] {
  if (pinnedColumn === null || !columns.includes(pinnedColumn)) {
    return columns;
  }
  return [pinnedColumn, ...columns.filter((col) => col !== pinnedColumn)];
}

export interface SqlRowCardEntry {
  readonly column: string;
  readonly cell: SqlCellDisplay;
  readonly isPinned: boolean;
}

/**
 * Builds an ordered list of `column: value` entries for a single SQL row
 * in its original SQL column order (for row detail and card mode).
 */
export function buildSqlRowDetailEntries(
  row: SqlRow,
  columns: readonly string[],
  pinnedColumn: string | null,
  maxPreviewChars: number = DEFAULT_SQL_CELL_PREVIEW_CHARS,
): readonly SqlRowCardEntry[] {
  return columns.map((column) => ({
    column,
    cell: classifySqlCell(row[column], maxPreviewChars),
    isPinned: pinnedColumn === column,
  }));
}

/**
 * Formats a clear German result summary line that preserves SQL row ordering
 * and explicitly highlights truncated result sets.
 */
export function formatSqlResultSummaryDe(input: {
  readonly shownRows: number;
  readonly totalRowCount: number;
  readonly truncated: boolean;
}): string {
  const unit = input.totalRowCount === 1 ? "Zeile" : "Zeilen";
  if (input.truncated) {
    return `${input.shownRows} von ${input.totalRowCount} ${unit} angezeigt (Ergebnismenge gekürzt)`;
  }
  return `${input.totalRowCount} ${unit}`;
}

export interface QueryStepDeltaInfo {
  readonly stepIndex: number;
  readonly prevRowCount: number | null;
  readonly rowCount: number;
  readonly rowDelta: number | null;
  readonly rowDeltaLabelDe: string;
  readonly addedColumns: readonly string[];
  readonly removedColumns: readonly string[];
  readonly affectedColumns: readonly string[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractReferencedColumns(
  sqlFragment: string,
  candidateColumns: readonly string[],
): readonly string[] {
  if (sqlFragment.trim().length === 0 || candidateColumns.length === 0) {
    return [];
  }
  const found: string[] = [];
  const seen = new Set<string>();
  for (const col of candidateColumns) {
    if (seen.has(col) || col.trim().length === 0) {
      continue;
    }
    // Match column identifier with word/dot boundaries (case-insensitive)
    const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(col)}(?=$|[^A-Za-z0-9_])`, "i");
    if (pattern.test(sqlFragment)) {
      seen.add(col);
      found.push(col);
    }
  }
  return found;
}

function namedStepColumns(
  step: QueryStepSnapshot,
): readonly { readonly label: string; readonly name: string }[] {
  return step.columns.map((label, idx) => ({ label, name: step.sqlNames?.[idx] ?? label }));
}

/**
 * Derives reliable per-step row count deltas (e.g. `42 -> 7 Zeilen`) and
 * affected/changed columns from existing `QueryStepSnapshot[]` data (#124).
 */
export function computeQueryStepDeltas(
  steps: readonly QueryStepSnapshot[],
): readonly QueryStepDeltaInfo[] {
  return steps.map((step, idx) => {
    const prev = idx > 0 ? steps[idx - 1]! : null;
    const prevRowCount = prev !== null ? prev.rowCount : null;
    const rowDelta = prevRowCount !== null ? step.rowCount - prevRowCount : null;

    const unit = step.rowCount === 1 ? "Zeile" : "Zeilen";
    let rowDeltaLabelDe: string;
    if (prevRowCount === null) {
      rowDeltaLabelDe = `${step.rowCount} ${unit} geladen`;
    } else if (rowDelta === 0) {
      rowDeltaLabelDe = `${prevRowCount} → ${step.rowCount} ${unit} (unverändert)`;
    } else {
      const sign = rowDelta! > 0 ? "+" : "";
      rowDeltaLabelDe = `${prevRowCount} → ${step.rowCount} ${unit} (${sign}${rowDelta})`;
    }

    // Steps are matched by plain SQL names: `users.id` may be labelled `id` in the next step.
    const prevCols = prev !== null ? namedStepColumns(prev) : [];
    const currCols = namedStepColumns(step);
    const prevNames = new Set(prevCols.map((col) => col.name));
    const currNames = new Set(currCols.map((col) => col.name));
    const added = prev !== null ? currCols.filter((col) => !prevNames.has(col.name)) : [];
    const removed = prevCols.filter((col) => !currNames.has(col.name));

    const candidates = [...currCols, ...removed];
    const referencedNames = new Set(
      extractReferencedColumns(step.sqlFragment, candidates.map((col) => col.name)),
    );
    const referenced = candidates.filter((col) => referencedNames.has(col.name));

    const addedColumns = added.map((col) => col.label);
    const removedColumns = removed.map((col) => col.label);
    const affectedColumns = [
      ...new Set([...added, ...referenced].map((col) => col.label)),
    ];

    return {
      stepIndex: idx,
      prevRowCount,
      rowCount: step.rowCount,
      rowDelta,
      rowDeltaLabelDe,
      addedColumns,
      removedColumns,
      affectedColumns,
    };
  });
}

// ---------------------------------------------------------------------------
// SQL Run Comparison Helpers (Issue #122 — RAM-only, unambiguous row mapping)
// ---------------------------------------------------------------------------

/**
 * Normalizes an arbitrary SQL cell value into a comparable primitive
 * (`string | number | boolean | null`) for `compareSqlResults`.
 */
export function normalizeSqlCellForCompare(value: unknown): ComparableSqlCellValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return JSON.stringify(value);
}

/**
 * Converts a `SqlExecuteResponse["result"]` object (record rows) into the
 * columnar `SqlComparableResult` structure expected by `compareSqlResults`.
 */
export function toSqlComparableResult(input: {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly truncated?: boolean;
}): SqlComparableResult {
  const columns = [...input.columns];
  const rows: (readonly ComparableSqlCellValue[])[] = input.rows.map((row) =>
    columns.map((col) => normalizeSqlCellForCompare(row[col])),
  );
  return {
    columns,
    rows,
    truncated: Boolean(input.truncated),
  };
}

function isColumnUniqueAndNonNull(
  result: SqlComparableResult,
  colIndex: number,
): boolean {
  if (result.rows.length === 0) {
    return true;
  }
  const seen = new Set<string>();
  for (const row of result.rows) {
    const val = row[colIndex] ?? null;
    if (val === null) {
      return false;
    }
    const key = `${typeof val}:${String(val)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
}

/**
 * Checks whether a given column contains duplicate or NULL values in a SQL result,
 * which would make key-based row matching ambiguous.
 */
export function hasAmbiguousSqlKeyColumn(
  result: SqlComparableResult,
  column: string,
): boolean {
  const idx = result.columns.indexOf(column);
  if (idx < 0) {
    return false;
  }
  return !isColumnUniqueAndNonNull(result, idx);
}

/**
 * Auto-detects an unambiguous common key column between two SQL results.
 * Prefers `id` / `*_id` columns first, then any common column whose values are
 * non-NULL and unique in both results. Returns `undefined` when no unambiguous
 * key exists (falling back to positional row matching).
 */
export function detectUniqueCommonKeyColumn(
  baseline: SqlComparableResult,
  current: SqlComparableResult,
): string | undefined {
  const baseIdx = new Map<string, number>();
  baseline.columns.forEach((col, i) => baseIdx.set(col, i));
  const curIdx = new Map<string, number>();
  current.columns.forEach((col, i) => curIdx.set(col, i));

  const common = current.columns.filter((col) => baseIdx.has(col));
  if (common.length === 0) {
    return undefined;
  }

  const isIdLike = (col: string): boolean => {
    const lower = col.toLowerCase();
    return lower === "id" || lower.endsWith("_id") || lower.endsWith("id");
  };

  const candidates = [
    ...common.filter((col) => isIdLike(col)),
    ...common.filter((col) => !isIdLike(col)),
  ];

  for (const col of candidates) {
    const bCol = baseIdx.get(col)!;
    const cCol = curIdx.get(col)!;
    if (
      isColumnUniqueAndNonNull(baseline, bCol) &&
      isColumnUniqueAndNonNull(current, cCol)
    ) {
      return col;
    }
  }
  return undefined;
}

export interface ResolvedSqlCompareKey {
  readonly keyColumn: string | undefined;
  readonly mode: "auto" | "manual" | "position";
  readonly ambiguous: boolean;
}

/**
 * Resolves the effective row-matching strategy for `compareSqlResults`:
 * - `"__position__"` -> explicit positional matching (`keyColumn: undefined`)
 * - `"__auto__"` or `undefined` -> auto-detect unique common key column
 * - `<columnName>` -> explicit key column if present in both results
 */
export function resolveSqlCompareKeyColumn(
  baseline: SqlComparableResult,
  current: SqlComparableResult,
  requested: string | undefined,
): ResolvedSqlCompareKey {
  if (requested === "__position__") {
    return { keyColumn: undefined, mode: "position", ambiguous: false };
  }

  if (
    requested !== undefined &&
    requested !== "__auto__" &&
    baseline.columns.includes(requested) &&
    current.columns.includes(requested)
  ) {
    const ambiguous =
      hasAmbiguousSqlKeyColumn(baseline, requested) ||
      hasAmbiguousSqlKeyColumn(current, requested);
    return { keyColumn: requested, mode: "manual", ambiguous };
  }

  const detected = detectUniqueCommonKeyColumn(baseline, current);
  if (detected !== undefined) {
    return { keyColumn: detected, mode: "auto", ambiguous: false };
  }
  return { keyColumn: undefined, mode: "position", ambiguous: false };
}

/**
 * Formats a concise German summary of row/column differences for a SQL comparison.
 */
export function formatSqlComparisonSummaryDe(comparison: SqlComparisonResult): string {
  if (!comparison.comparable) {
    return "Nicht direkt vergleichbar (keine gemeinsamen Spalten)";
  }
  if (comparison.identical) {
    const unit = comparison.unchangedRowCount === 1 ? "Zeile" : "Zeilen";
    return `Identisch (${comparison.unchangedRowCount} ${unit})`;
  }
  const parts: string[] = [];
  if (comparison.changedRowCount > 0) {
    parts.push(`Δ ${comparison.changedRowCount} geändert`);
  }
  if (comparison.addedRowCount > 0) {
    parts.push(`+${comparison.addedRowCount} neu`);
  }
  if (comparison.removedRowCount > 0) {
    parts.push(`−${comparison.removedRowCount} entfernt`);
  }
  if (comparison.unchangedRowCount > 0) {
    parts.push(`= ${comparison.unchangedRowCount} unverändert`);
  }
  if (!comparison.columnsMatch) {
    parts.push("Spalten geändert");
  }
  return parts.join(" · ");
}

export interface SqlCompareNoticesInput {
  readonly baselineResult: SqlComparableResult | null;
  readonly currentResult: SqlComparableResult | null;
  readonly currentHasError: boolean;
  readonly currentErrorMessage: string | null;
  readonly hasExecutedResponse: boolean;
  readonly comparison: SqlComparisonResult | null;
  readonly resolvedKey: ResolvedSqlCompareKey;
}

export interface SqlCompareNotices {
  readonly warningsDe: readonly string[];
  readonly mappingLabelDe: string;
}

/**
 * Builds honest, non-contradictory German warnings and row-mapping labels
 * for all SQL comparison edge cases (#122):
 * - SQL error in current run
 * - Non-tabular / 0-column DML statement after a pinned SELECT
 * - Explicit truncation warning even when column structure also changed
 * - Honest mapping label when a manually chosen key column is ambiguous
 */
export function resolveSqlCompareNotices(
  input: SqlCompareNoticesInput,
): SqlCompareNotices {
  const warningsDe: string[] = [];

  if (input.currentHasError) {
    warningsDe.push(
      `Ergebnis nicht vergleichbar: Die aktuelle SQL-Abfrage enthält einen Fehler${
        input.currentErrorMessage !== null ? ` (${input.currentErrorMessage})` : ""
      }. Du kannst unten trotzdem den Abfrage-Unterschied zur letzten funktionierenden Version prüfen.`,
    );
  } else if (
    input.baselineResult !== null &&
    input.currentResult === null &&
    input.hasExecutedResponse
  ) {
    warningsDe.push(
      "Ergebnis nicht vergleichbar: Die aktuelle SQL-Anweisung liefert keine Ergebnistabelle (z. B. DML-Anweisung oder leere Abfrage). Du kannst unten trotzdem den Abfrage-Unterschied prüfen.",
    );
  } else {
    if (input.comparison?.warningDe !== null && input.comparison?.warningDe !== undefined) {
      warningsDe.push(input.comparison.warningDe);
    }

    const isTruncated =
      input.baselineResult?.truncated === true || input.currentResult?.truncated === true;
    if (isTruncated && !warningsDe.some((w) => w.includes("gekürzt"))) {
      warningsDe.push(
        "Hinweis: Mindestens eine Ergebnismenge wurde gekürzt — der Vergleich berücksichtigt nur die geladenen Zeilen.",
      );
    }

    if (input.resolvedKey.ambiguous && input.resolvedKey.keyColumn !== undefined) {
      warningsDe.push(
        `Hinweis: Spalte „${input.resolvedKey.keyColumn}“ enthält doppelte oder NULL-Werte — die Zuordnung ist nicht eindeutig (erster Treffer wird verwendet).`,
      );
    }
  }

  let mappingLabelDe: string;
  if (input.resolvedKey.keyColumn !== undefined) {
    mappingLabelDe = input.resolvedKey.ambiguous
      ? `Zuordnung über „${input.resolvedKey.keyColumn}“ (nicht eindeutig — erster Treffer)`
      : `Eindeutige Zuordnung über „${input.resolvedKey.keyColumn}“`;
  } else {
    mappingLabelDe = "Zuordnung nach Zeilenposition";
  }

  return { warningsDe, mappingLabelDe };
}
