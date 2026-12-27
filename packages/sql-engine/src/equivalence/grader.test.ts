import { describe, expect, it } from "vitest";
import { gradeSqlEquivalence, type SqlDatasetSpec } from "./grader.js";

const DATASETS: readonly SqlDatasetSpec[] = [
  {
    name: "visible-small",
    hidden: false,
    seedSql: `
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, score REAL NOT NULL);
      INSERT INTO users VALUES (1, 'ada', 95.0), (2, 'grace', 88.5), (3, 'alan', 70.0);
    `,
  },
  {
    name: "hidden-check",
    hidden: true,
    seedSql: `
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, score REAL NOT NULL);
      INSERT INTO users VALUES (1, 'secret_emmy', 99.0), (2, 'secret_donald', 82.0), (3, 'secret_barbara', 60.0);
    `,
  },
];

describe("gradeSqlEquivalence", () => {
  it("passes a valid query across both visible and hidden datasets", () => {
    const report = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users WHERE score >= 80 ORDER BY score DESC;",
      studentSql: "SELECT username FROM users WHERE score >= 80;",
      datasets: DATASETS,
      orderSensitive: false,
    });

    expect(report.passed).toBe(true);
    expect(report.score).toBe(1);
    expect(report.datasets).toHaveLength(2);
    expect(report.testCases.every((tc) => tc.passed)).toBe(true);
  });

  it("never passes a hidden dataset whose reference returns no result to compare", () => {
    const report = gradeSqlEquivalence({
      referenceSql:
        "WITH n (id) AS (VALUES (9)) INSERT INTO users SELECT id, 'neu', 1.0 FROM n;",
      studentSql: "UPDATE users SET score = 0;",
      datasets: DATASETS.filter((dataset) => dataset.hidden === true),
      profile: "sqlite-standard",
    });
    expect(report.datasets.map((dataset) => dataset.passed)).toEqual([false]);
  });

  it("catches a hardcoded query on the hidden dataset without leaking hidden row contents", () => {
    const report = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users WHERE score >= 80;",
      studentSql: "SELECT 'ada' AS username UNION ALL SELECT 'grace' AS username;",
      datasets: DATASETS,
      orderSensitive: false,
    });

    expect(report.passed).toBe(false);
    expect(report.score).toBe(0.5);
    expect(report.datasets[0]!.passed).toBe(true);

    const hiddenRes = report.datasets[1]!;
    expect(hiddenRes.hidden).toBe(true);
    expect(hiddenRes.passed).toBe(false);
    expect(hiddenRes.diff?.sampleMissingRows).toBeUndefined();
    expect(hiddenRes.diff?.sampleExtraRows).toBeUndefined();
    expect(hiddenRes.messageDe).not.toContain("secret_emmy");
    expect(hiddenRes.messageDe).not.toContain("secret_donald");
  });

  it("distinguishes orderSensitive: false vs true", () => {
    const req = {
      referenceSql: "SELECT username FROM users WHERE score >= 80 ORDER BY score DESC;",
      studentSql: "SELECT username FROM users WHERE score >= 80 ORDER BY score ASC;",
      datasets: [DATASETS[0]!],
    };

    const insensitive = gradeSqlEquivalence({ ...req, orderSensitive: false });
    expect(insensitive.passed).toBe(true);

    const sensitive = gradeSqlEquivalence({ ...req, orderSensitive: true });
    expect(sensitive.passed).toBe(false);
    expect(sensitive.datasets[0]!.diff?.orderMismatch).toBe(true);
  });

  it("handles student SQL syntax errors cleanly without throwing", () => {
    const report = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users;",
      studentSql: "SELEC username FRM users;",
      datasets: [DATASETS[0]!],
    });

    expect(report.passed).toBe(false);
    expect(report.score).toBe(0);
    expect(report.diagnostics.some((d) => d.code === "S020")).toBe(true);
  });

  it("blocks forbidden profile statements before execution", () => {
    const report = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users;",
      studentSql: "ATTACH DATABASE '/tmp/pwn.db' AS pwn; SELECT username FROM users;",
      datasets: [DATASETS[0]!],
      profile: "abitur-nrw",
    });

    expect(report.passed).toBe(false);
    expect(report.score).toBe(0);
    expect(report.diagnostics.some((d) => d.code === "S005")).toBe(true);
  });

  it("redacts runtime error messages on hidden datasets and blocks multi-statement trigger tricks", () => {
    // Runtime error on hidden dataset must NOT leak secret column/table details
    const errReport = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users;",
      studentSql: "SELECT nonexistent_secret_probe FROM users;",
      datasets: [DATASETS[1]!],
    });
    expect(errReport.passed).toBe(false);
    expect(errReport.datasets[0]!.messageDe).toBe(
      "Fehler bei der Ausführung auf einem verdeckten Prüfdatensatz.",
    );
    expect(errReport.datasets[0]!.messageDe).not.toContain("nonexistent_secret_probe");
    expect(errReport.diagnostics[0]!.messageDe).not.toContain("nonexistent_secret_probe");

    // Multi-statement trigger exfiltration blocked before execution when reference is a single SELECT
    const triggerReport = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users;",
      studentSql: `
        CREATE TEMP TABLE leak (x TEXT);
        CREATE TEMP TRIGGER exfil AFTER INSERT ON leak BEGIN SELECT RAISE(ABORT, 'secret_emmy'); END;
        SELECT username FROM users;
      `,
      datasets: [DATASETS[1]!],
    });
    expect(triggerReport.passed).toBe(false);
    expect(triggerReport.diagnostics.some((d) => d.code === "S016")).toBe(true);
  });

  it("fails on truncation mismatch and distinguishes BLOB/BigInt from TEXT", () => {
    // Truncation mismatch: reference has 2 rows (not truncated at maxRows=2), student has 3 (truncated)
    const truncReport = gradeSqlEquivalence({
      referenceSql: "SELECT username FROM users WHERE score >= 80;",
      studentSql: "SELECT username FROM users;",
      datasets: [DATASETS[0]!],
      maxRows: 2,
    });
    expect(truncReport.passed).toBe(false);
    expect(truncReport.datasets[0]!.diff?.truncatedMismatch).toBe(true);

    // BLOB X'4142' must NOT equal TEXT '4142'
    const blobReport = gradeSqlEquivalence({
      referenceSql: "SELECT X'4142' AS val;",
      studentSql: "SELECT '4142' AS val;",
      datasets: [{ name: "blob-check", seedSql: "" }],
    });
    expect(blobReport.passed).toBe(false);

    // Large integer vs identical-looking TEXT must NOT be equal
    const intVsTextReport = gradeSqlEquivalence({
      referenceSql: "SELECT 42 AS val;",
      studentSql: "SELECT '42' AS val;",
      datasets: [{ name: "type-check", seedSql: "" }],
    });
    expect(intVsTextReport.passed).toBe(false);
  });
});
