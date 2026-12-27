import { describe, expect, it } from "vitest";
import type { SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import {
  buildSqlRowDetailEntries,
  classifySqlCell,
  computeQueryStepDeltas,
  detectUniqueCommonKeyColumn,
  formatSqlComparisonSummaryDe,
  formatSqlResultSummaryDe,
  hasAmbiguousSqlKeyColumn,
  normalizeSqlCellForCompare,
  orderColumnsWithPinned,
  resolvePinnedColumn,
  resolveSqlCompareKeyColumn,
  resolveSqlCompareNotices,
  toSqlComparableResult,
} from "./sql-result-helpers.js";
import { compareSqlResults } from "../run-compare.js";
import { resolveSqlResultNotice } from "./SqlWorkspaceView.js";

describe("SQL mobile result helpers (#124)", () => {
  const eightColumns = [
    "user_id",
    "username",
    "grade_level",
    "post_title",
    "caption",
    "likes_count",
    "comments_count",
    "created_at",
  ] as const;

  it("unambiguously distinguishes NULL, empty string, and long truncated texts", () => {
    const nullCell = classifySqlCell(null);
    expect(nullCell.kind).toBe("null");
    expect(nullCell.previewText).toBe("NULL");
    expect(nullCell.ariaLabel).toBe("NULL (kein Wert)");
    expect(nullCell.isTruncated).toBe(false);

    const undefCell = classifySqlCell(undefined);
    expect(undefCell.kind).toBe("null");
    expect(undefCell.ariaLabel).toBe("NULL (kein Wert)");

    const emptyCell = classifySqlCell("");
    expect(emptyCell.kind).toBe("empty");
    expect(emptyCell.previewText).toBe('""');
    expect(emptyCell.fullText).toBe("");
    expect(emptyCell.ariaLabel).toBe("Leerer Text (leere Zeichenkette)");
    expect(emptyCell.kind).not.toBe(nullCell.kind);

    const longText =
      "Dies ist eine sehr lange Bildbeschreibung aus dem Instahub-Datensatz, die in der Tabellenansicht gekürzt und im Zeilendetail vollständig angezeigt wird.";
    const longCell = classifySqlCell(longText, 40);
    expect(longCell.kind).toBe("value");
    expect(longCell.isTruncated).toBe(true);
    expect(longCell.previewText.length).toBe(40);
    expect(longCell.previewText.endsWith("…")).toBe(true);
    expect(longCell.fullText).toBe(longText);
  });

  it("pins default first column, supports switching or unpinning, and preserves SQL order", () => {
    expect(resolvePinnedColumn(eightColumns, undefined)).toBe("user_id");
    expect(resolvePinnedColumn(eightColumns, "username")).toBe("username");
    expect(resolvePinnedColumn(eightColumns, null)).toBeNull();
    expect(resolvePinnedColumn(eightColumns, "nonexistent")).toBe("user_id");
    expect(resolvePinnedColumn(["only_col"], undefined)).toBeNull();

    const ordered = orderColumnsWithPinned(eightColumns, "username");
    expect(ordered[0]).toBe("username");
    expect(ordered).toHaveLength(8);
    expect(ordered.slice(1)).toEqual([
      "user_id",
      "grade_level",
      "post_title",
      "caption",
      "likes_count",
      "comments_count",
      "created_at",
    ]);

    expect(orderColumnsWithPinned(eightColumns, null)).toEqual(eightColumns);
  });

  it("builds row detail entries in original SQL column order for 8-column rows and 0/100 rows", () => {
    const rows100: SqlRow[] = Array.from({ length: 100 }, (_, i) => ({
      user_id: i + 1,
      username: `student_${i + 1}`,
      grade_level: i % 2 === 0 ? "Q1" : "EF",
      post_title: i === 0 ? "" : `Beitrag #${i + 1}`,
      caption: i === 1 ? null : `Beschreibung ${"x".repeat(90)}`,
      likes_count: i * 3,
      comments_count: i % 5,
      created_at: `2026-12-${String((i % 28) + 1).padStart(2, "0")}`,
    }));

    expect(rows100).toHaveLength(100);
    const firstRowEntries = buildSqlRowDetailEntries(rows100[0]!, eightColumns, "username");
    expect(firstRowEntries.map((e) => e.column)).toEqual([...eightColumns]);
    expect(firstRowEntries[1]?.isPinned).toBe(true);
    expect(firstRowEntries[3]?.cell.kind).toBe("empty");
    expect(firstRowEntries[4]?.cell.isTruncated).toBe(true);

    const secondRowEntries = buildSqlRowDetailEntries(rows100[1]!, eightColumns, "user_id");
    expect(secondRowEntries[4]?.cell.kind).toBe("null");

    expect(
      formatSqlResultSummaryDe({ shownRows: 0, totalRowCount: 0, truncated: false }),
    ).toBe("0 Zeilen");
    expect(
      formatSqlResultSummaryDe({ shownRows: 1, totalRowCount: 1, truncated: false }),
    ).toBe("1 Zeile");
    expect(
      formatSqlResultSummaryDe({ shownRows: 100, totalRowCount: 100, truncated: true }),
    ).toBe("100 von 100 Zeilen angezeigt (Ergebnismenge gekürzt)");
  });

  it("computes reliable row-count deltas and affected columns for QueryStepper steps", () => {
    const steps: readonly QueryStepSnapshot[] = [
      {
        stage: "from_join",
        labelDe: "1. Tabellen laden & verknüpfen (FROM / JOIN)",
        sqlFragment: "FROM users u JOIN posts p ON p.user_id = u.id",
        executedSql: "SELECT * FROM users u JOIN posts p ON p.user_id = u.id",
        columns: ["user_id", "username", "grade_level", "post_id"],
        rows: [],
        rowCount: 42,
        truncated: false,
      },
      {
        stage: "where",
        labelDe: "2. Zeilen filtern (WHERE)",
        sqlFragment: "WHERE grade_level = 'Q1'",
        executedSql: "SELECT * FROM users u JOIN posts p ON p.user_id = u.id WHERE grade_level = 'Q1'",
        columns: ["user_id", "username", "grade_level", "post_id"],
        rows: [],
        rowCount: 7,
        truncated: false,
      },
      {
        stage: "select",
        labelDe: "5. Spalten projizieren (SELECT)",
        sqlFragment: "SELECT username, likes_count",
        executedSql: "SELECT username, COUNT(*) AS likes_count FROM ...",
        columns: ["username", "likes_count"],
        rows: [],
        rowCount: 7,
        truncated: false,
      },
    ];

    const deltas = computeQueryStepDeltas(steps);
    expect(deltas).toHaveLength(3);

    expect(deltas[0]?.prevRowCount).toBeNull();
    expect(deltas[0]?.rowDeltaLabelDe).toBe("42 Zeilen geladen");

    expect(deltas[1]?.prevRowCount).toBe(42);
    expect(deltas[1]?.rowDelta).toBe(-35);
    expect(deltas[1]?.rowDeltaLabelDe).toBe("42 → 7 Zeilen (-35)");
    expect(deltas[1]?.affectedColumns).toContain("grade_level");

    expect(deltas[2]?.rowDelta).toBe(0);
    expect(deltas[2]?.rowDeltaLabelDe).toBe("7 → 7 Zeilen (unverändert)");
    expect(deltas[2]?.addedColumns).toEqual(["likes_count"]);
    expect(deltas[2]?.removedColumns).toEqual(["user_id", "grade_level", "post_id"]);
    expect(deltas[2]?.affectedColumns).toEqual(["likes_count", "username"]);
  });

  it("matches columns between steps by SQL name when labels carry the table name", () => {
    const deltas = computeQueryStepDeltas([
      {
        stage: "from_join",
        labelDe: "1. Tabellen laden & verknüpfen (FROM / JOIN)",
        sqlFragment: "FROM users u JOIN posts p ON p.user_id = u.id",
        executedSql: "",
        columns: ["users.id", "username", "posts.id", "user_id"],
        sqlNames: ["id", "username", "id", "user_id"],
        rows: [],
        rowCount: 5,
        truncated: false,
      },
      {
        stage: "select",
        labelDe: "5. Spalten projizieren (SELECT)",
        sqlFragment: "SELECT u.id, username",
        executedSql: "",
        columns: ["id", "username"],
        rows: [],
        rowCount: 5,
        truncated: false,
      },
    ]);

    expect(deltas[0]?.affectedColumns).toEqual(["users.id", "posts.id", "user_id"]);
    expect(deltas[1]?.addedColumns).toEqual([]);
    expect(deltas[1]?.removedColumns).toEqual(["user_id"]);
    expect(deltas[1]?.affectedColumns).toEqual(["id", "username"]);
  });

  it("reports statements without row changes without a row count", () => {
    const notice = (dml: boolean | undefined) =>
      resolveSqlResultNotice({
        columnsCount: 0,
        rowsCount: 0,
        changes: 0,
        dml,
        hasError: false,
        examMode: false,
      })?.message;
    expect(notice(false)).toBe("Anweisung erfolgreich ausgeführt.");
    expect(notice(true)).toBe("Anweisung erfolgreich ausgeführt (0 Zeilen geändert).");
  });
});

describe("SQL run comparison helpers (#122)", () => {
  it("normalizes record rows into SqlComparableResult while preserving NULL, empty string, and truncated", () => {
    const comparable = toSqlComparableResult({
      columns: ["user_id", "username", "bio", "active"],
      rows: [
        { user_id: 1, username: "ada", bio: null, active: true },
        { user_id: 2, username: "alan", bio: "", active: false },
      ],
      truncated: true,
    });

    expect(comparable.columns).toEqual(["user_id", "username", "bio", "active"]);
    expect(comparable.truncated).toBe(true);
    expect(comparable.rows).toEqual([
      [1, "ada", null, true],
      [2, "alan", "", false],
    ]);
    expect(normalizeSqlCellForCompare(undefined)).toBeNull();
    expect(normalizeSqlCellForCompare(42n)).toBe("42");
  });

  it("auto-detects an unambiguous id-like key column and rejects duplicate or NULL keys", () => {
    const baseline = toSqlComparableResult({
      columns: ["grade", "user_id", "likes"],
      rows: [
        { grade: "Q1", user_id: 10, likes: 5 },
        { grade: "Q1", user_id: 11, likes: 9 },
      ],
    });
    const current = toSqlComparableResult({
      columns: ["grade", "user_id", "likes"],
      rows: [
        { grade: "Q1", user_id: 11, likes: 12 },
        { grade: "Q1", user_id: 10, likes: 5 },
        { grade: "EF", user_id: 12, likes: 1 },
      ],
    });

    expect(detectUniqueCommonKeyColumn(baseline, current)).toBe("user_id");
    expect(hasAmbiguousSqlKeyColumn(baseline, "grade")).toBe(true);
    expect(hasAmbiguousSqlKeyColumn(baseline, "user_id")).toBe(false);

    const autoKey = resolveSqlCompareKeyColumn(baseline, current, "__auto__");
    expect(autoKey).toEqual({ keyColumn: "user_id", mode: "auto", ambiguous: false });

    const posKey = resolveSqlCompareKeyColumn(baseline, current, "__position__");
    expect(posKey).toEqual({ keyColumn: undefined, mode: "position", ambiguous: false });

    const manualAmbiguous = resolveSqlCompareKeyColumn(baseline, current, "grade");
    expect(manualAmbiguous).toEqual({ keyColumn: "grade", mode: "manual", ambiguous: true });

    const cmp = compareSqlResults(baseline, current, { keyColumn: autoKey.keyColumn! });
    expect(cmp.comparable).toBe(true);
    expect(cmp.identical).toBe(false);
    expect(cmp.changedRowCount).toBe(1);
    expect(cmp.addedRowCount).toBe(1);
    expect(cmp.unchangedRowCount).toBe(1);
    expect(cmp.firstDeviationDe).toContain("user_id = 11");
    expect(formatSqlComparisonSummaryDe(cmp)).toContain("Δ 1 geändert");
    expect(formatSqlComparisonSummaryDe(cmp)).toContain("+1 neu");
  });

  it("falls back to positional comparison when no common column is unique", () => {
    const baseline = toSqlComparableResult({
      columns: ["grade", "likes"],
      rows: [
        { grade: "Q1", likes: 5 },
        { grade: "Q1", likes: 5 },
      ],
    });
    const current = toSqlComparableResult({
      columns: ["grade", "likes"],
      rows: [
        { grade: "Q1", likes: 5 },
        { grade: "Q1", likes: 5 },
      ],
    });

    const resolved = resolveSqlCompareKeyColumn(baseline, current, "__auto__");
    expect(resolved).toEqual({ keyColumn: undefined, mode: "position", ambiguous: false });

    const cmp = compareSqlResults(baseline, current);
    expect(cmp.identical).toBe(true);
    expect(formatSqlComparisonSummaryDe(cmp)).toBe("Identisch (2 Zeilen)");
  });

  it("reports honest warnings for combined column-mismatch + truncation, ambiguous keys, and DML after SELECT", () => {
    const truncatedBaseline = toSqlComparableResult({
      columns: ["user_id", "grade"],
      rows: [
        { user_id: 1, grade: "Q1" },
        { user_id: 2, grade: "Q1" },
      ],
      truncated: true,
    });
    const extraColumnCurrent = toSqlComparableResult({
      columns: ["user_id", "grade", "likes"],
      rows: [
        { user_id: 1, grade: "Q1", likes: 4 },
        { user_id: 2, grade: "Q1", likes: 9 },
      ],
      truncated: false,
    });

    const ambiguousKey = resolveSqlCompareKeyColumn(
      truncatedBaseline,
      extraColumnCurrent,
      "grade",
    );
    const cmp = compareSqlResults(truncatedBaseline, extraColumnCurrent, {
      keyColumn: ambiguousKey.keyColumn!,
    });

    const notices = resolveSqlCompareNotices({
      baselineResult: truncatedBaseline,
      currentResult: extraColumnCurrent,
      currentHasError: false,
      currentErrorMessage: null,
      hasExecutedResponse: true,
      comparison: cmp,
      resolvedKey: ambiguousKey,
    });

    // Both column mismatch AND truncation warnings are shown explicitly
    expect(notices.warningsDe.some((w) => w.includes("Spalten"))).toBe(true);
    expect(notices.warningsDe.some((w) => w.includes("gekürzt"))).toBe(true);
    // Ambiguous key warning + non-contradictory mapping label
    expect(notices.warningsDe.some((w) => w.includes("nicht eindeutig"))).toBe(true);
    expect(notices.mappingLabelDe).not.toContain("Eindeutige Zuordnung");
    expect(notices.mappingLabelDe).toContain("nicht eindeutig");

    // 0-column / DML statement after a pinned SELECT
    const dmlNotices = resolveSqlCompareNotices({
      baselineResult: truncatedBaseline,
      currentResult: null,
      currentHasError: false,
      currentErrorMessage: null,
      hasExecutedResponse: true,
      comparison: null,
      resolvedKey: { keyColumn: undefined, mode: "position", ambiguous: false },
    });
    expect(dmlNotices.warningsDe).toHaveLength(1);
    expect(dmlNotices.warningsDe[0]).toContain("keine Ergebnistabelle");
  });
});
