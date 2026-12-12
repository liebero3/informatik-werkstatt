import type { SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";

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

    const prevColSet = new Set(prev?.columns ?? []);
    const currColSet = new Set(step.columns);
    const addedColumns =
      prev !== null ? step.columns.filter((col) => !prevColSet.has(col)) : [];
    const removedColumns =
      prev !== null ? prev.columns.filter((col) => !currColSet.has(col)) : [];

    const candidateCols = [...step.columns, ...removedColumns];
    const referenced = extractReferencedColumns(step.sqlFragment, candidateCols);

    const affectedSet = new Set<string>();
    const affectedColumns: string[] = [];
    for (const col of [...addedColumns, ...referenced]) {
      if (!affectedSet.has(col)) {
        affectedSet.add(col);
        affectedColumns.push(col);
      }
    }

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
