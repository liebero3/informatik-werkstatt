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
});
