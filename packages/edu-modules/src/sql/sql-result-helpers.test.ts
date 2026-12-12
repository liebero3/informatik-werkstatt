import { describe, expect, it } from "vitest";
import type { SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import {
  buildSqlRowDetailEntries,
  classifySqlCell,
  computeQueryStepDeltas,
  formatSqlResultSummaryDe,
  orderColumnsWithPinned,
  resolvePinnedColumn,
} from "./sql-result-helpers.js";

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
});
