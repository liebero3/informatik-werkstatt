import { describe, expect, it } from "vitest";
import {
  formatCountdownTimer,
  formatOralExamProtocol,
  generateOralExamQuestions,
} from "./oral-exam-helpers.js";

describe("5-Min Oral Exam Helpers", () => {
  it("generates line-referenced questions for Java recursion, Queue, null/empty, while, and equals", () => {
    const javaCode = [
      "public class AuftragVerwaltung {",
      "  public int zaehle(Queue<String> q, String ziel) {",
      "    int count = 0;",
      "    while (!q.isEmpty()) {",
      "      String s = q.front();",
      "      if (s != null && s.equals(ziel)) {",
      "        count++;",
      "      }",
      "      q.dequeue();",
      "    }",
      "    return count;",
      "  }",
      "  public int fak(int n) {",
      "    if (n <= 1) return 1;",
      "    return n * fak(n - 1);",
      "  }",
      "}",
    ].join("\n");

    const questions = generateOralExamQuestions([
      { path: "AuftragVerwaltung.java", content: javaCode },
    ]);

    expect(questions.length).toBeGreaterThanOrEqual(3);
    expect(questions.length).toBeLessThanOrEqual(5);

    const categories = new Set(questions.map((q) => q.category));
    expect(categories.has("nrw_ds")).toBe(true);
    expect(categories.has("loop")).toBe(true);
    expect(categories.has("null_empty")).toBe(true);
    expect(categories.has("string_equals")).toBe(true);
    expect(categories.has("recursion")).toBe(true);

    const recQ = questions.find((q) => q.category === "recursion");
    expect(recQ?.line).toBe(15);
    expect(recQ?.questionDe).toContain("Zeile 15");
    expect(recQ?.questionDe).toContain("Abbruchbedingung");
  });

  it("generates SQL-specific questions for JOIN / GROUP BY / HAVING", () => {
    const sqlCode = [
      "SELECT u.username, COUNT(p.id) AS post_count",
      "FROM users u",
      "LEFT JOIN posts p ON p.user_id = u.id",
      "GROUP BY u.username",
      "HAVING COUNT(p.id) >= 2;",
    ].join("\n");

    const questions = generateOralExamQuestions([
      { path: "query.sql", content: sqlCode },
    ]);

    expect(questions.length).toBeGreaterThanOrEqual(3);
    const sqlQ = questions.find((q) => q.category === "sql");
    expect(sqlQ).toBeDefined();
    expect(sqlQ?.line).toBe(3);
    expect(sqlQ?.questionDe).toContain("HAVING");
    expect(sqlQ?.questionDe).toContain("JOIN");
  });

  it("generates Python loop questions and guarantees 3–5 fallback questions on empty code", () => {
    const pyCode = [
      "def summe(zahlen):",
      "    gesamt = 0",
      "    for x in zahlen:",
      "        gesamt += x",
      "    return gesamt",
    ].join("\n");

    const pyQuestions = generateOralExamQuestions([
      { path: "main.py", content: pyCode },
    ]);
    expect(pyQuestions.length).toBeGreaterThanOrEqual(3);
    expect(pyQuestions.some((q) => q.category === "loop")).toBe(true);

    const emptyQuestions = generateOralExamQuestions([]);
    expect(emptyQuestions.length).toBe(3);
    expect(emptyQuestions.some((q) => q.category === "edge_case")).toBe(true);
    expect(emptyQuestions.some((q) => q.category === "modification")).toBe(
      true,
    );
  });

  it("formats countdown timer and structured oral-exam protocol cleanly", () => {
    expect(formatCountdownTimer(300)).toBe("05:00");
    expect(formatCountdownTimer(65)).toBe("01:05");
    expect(formatCountdownTimer(-10)).toBe("00:00");

    const questions = generateOralExamQuestions([]);
    const protocol = formatOralExamProtocol({
      rubric: "with_hint",
      elapsedSeconds: 185,
      questions,
      checkedQuestionIds: [questions[0]!.id],
      notes: "Leerfall nach kurzem Impuls korrekt erklärt.",
    });

    expect(protocol).toContain("[Kurzgespräch 5 Min.]");
    expect(protocol).toContain("Mit Impuls erklärt");
    expect(protocol).toContain("03:05");
    expect(protocol).toContain("[x]");
    expect(protocol).toContain("[ ]");
    expect(protocol).toContain("Notiz: Leerfall nach kurzem Impuls korrekt erklärt.");
  });

  it("caps protocol length safely below backend 4000-char limit even with 10,000-char notes and huge function names", () => {
    const hugeFnName = `f_${"x".repeat(500)}`;
    const hugeJava = [
      "public class Huge {",
      `  public int ${hugeFnName}(int n) {`,
      `    return ${hugeFnName}(n - 1);`,
      "  }",
      "}",
    ].join("\n");

    const questions = generateOralExamQuestions([
      { path: "Huge.java", content: hugeJava },
    ]);
    // Oversized >60-char function name must not blow up question text
    for (const q of questions) {
      expect(q.questionDe.length).toBeLessThan(300);
    }

    const protocol = formatOralExamProtocol({
      rubric: "partially_unsure",
      elapsedSeconds: 299,
      questions,
      checkedQuestionIds: questions.map((q) => q.id),
      notes: "N".repeat(10_000),
    });

    expect(protocol.length).toBeLessThanOrEqual(4000);
    expect(protocol.endsWith("…")).toBe(true);
  });
});
