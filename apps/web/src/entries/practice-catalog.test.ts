import { describe, expect, it } from "vitest";
import type { ModuleKind, UiProfileId } from "@oide/contracts";
import {
  getWorkshopPracticeEntry,
  resolveWorkshopTaskMarkdown,
} from "./practice-catalog.js";

const ALL_WORKSHOPS: readonly ModuleKind[] = [
  "blocks",
  "python",
  "web",
  "java",
  "sql",
  "struktogramm",
  "automata",
];

const ALL_PROFILES: readonly UiProfileId[] = ["explorer", "workshop", "sek2"];

describe("practice-catalog (#117)", () => {
  it("provides a workshop-specific entry for all 7 workshops across all 3 profiles", () => {
    for (const kind of ALL_WORKSHOPS) {
      for (const profile of ALL_PROFILES) {
        const entry = getWorkshopPracticeEntry(kind, profile);
        expect(entry.moduleKind).toBe(kind);
        expect(entry.starterTitleDe.trim().length).toBeGreaterThan(5);
        expect(entry.starterTaskMarkdown).not.toContain("OCC");
        expect(entry.starterTaskMarkdown).not.toContain("Wähle links");
        expect(entry.predictQuestionDe.trim().length).toBeGreaterThan(10);
        expect(entry.expectedResultDe.trim().length).toBeGreaterThan(10);
        expect(entry.hints.length).toBeGreaterThanOrEqual(3);

        if (entry.parsons !== undefined) {
          expect(entry.parsons.targetModuleKind).toBe(kind);
          const blockIds = new Set(entry.parsons.blocks.map((b) => b.id));
          expect(entry.parsons.initialOrder.length).toBe(blockIds.size);
          for (const id of entry.parsons.initialOrder) {
            expect(blockIds.has(id)).toBe(true);
          }
        } else {
          expect(entry.alternativeTitleDe?.trim().length).toBeGreaterThan(5);
          expect(entry.alternativeChecks?.length).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it("never leaks Java hints, Queue, dequeue(), or Generics into non-Java workshops", () => {
    const nonJavaWorkshops = ALL_WORKSHOPS.filter((k) => k !== "java");
    const forbiddenTokens = ["Queue<", "dequeue(", "enqueue(", "System.out", "NRW-Queue"];

    for (const kind of nonJavaWorkshops) {
      for (const profile of ALL_PROFILES) {
        const entry = getWorkshopPracticeEntry(kind, profile);
        const combined = [
          entry.starterTitleDe,
          entry.starterTaskMarkdown,
          entry.primmHeadingDe,
          entry.predictQuestionDe,
          entry.expectedResultDe,
          entry.hintsHeadingDe,
          ...entry.hints.map((h) => `${h.titleDe} ${h.markdown}`),
          ...(entry.parsons?.blocks.map((b) => b.code) ?? []),
          ...(entry.alternativeChecks?.map((c) => `${c.promptDe} ${c.answerDe}`) ?? []),
        ].join("\n");

        for (const token of forbiddenTokens) {
          expect(
            combined,
            `${kind}/${profile} must not contain Java token "${token}"`,
          ).not.toContain(token);
        }
      }
    }
  });

  it("adapts Java practice content by learning profile (no Generics in explorer/workshop, NRW-Queue in sek2)", () => {
    const explorerJava = getWorkshopPracticeEntry("java", "explorer");
    const workshopJava = getWorkshopPracticeEntry("java", "workshop");
    const sek2Java = getWorkshopPracticeEntry("java", "sek2");

    expect(explorerJava.predictQuestionDe).not.toContain("Queue");
    expect(workshopJava.predictQuestionDe).not.toContain("Queue");
    expect(explorerJava.parsons?.blocks.map((b) => b.code).join("\n")).not.toContain("Queue<");
    expect(sek2Java.predictQuestionDe).toContain("Queue");
    expect(sek2Java.parsons?.blocks.map((b) => b.code).join("\n")).toContain("Queue<String>");
    expect(sek2Java.parsons?.allowOpenInEditor).toBe(true);
  });

  it("matches the opened starter examples for blocks and sql", () => {
    const blocks = getWorkshopPracticeEntry("blocks", "explorer");
    expect(blocks.starterTitleDe).toContain("Sechseck");
    expect(blocks.predictQuestionDe).toContain("60°");
    expect(blocks.parsons).toBeUndefined();

    const sql = getWorkshopPracticeEntry("sql", "sek2");
    expect(sql.starterTitleDe).toContain("LEFT JOIN");
    expect(sql.predictQuestionDe).toContain("LEFT JOIN");
    expect(sql.parsons?.blocks.some((b) => b.code.includes("LEFT JOIN"))).toBe(true);
  });

  it("never reveals the solution in the prediction placeholder", () => {
    const solutionTokens: Readonly<Record<ModuleKind, RegExp>> = {
      blocks: /sechs|startrichtung/i,
      python: /zwölf/i,
      web: /dunkel|hell|geklickt/i,
      java: /hallo|leer/i,
      sql: /likes|katherine/i,
      struktogramm: /wahr|falsch|ja-|nein-/i,
      automata: /verworfen|akzeptiert|q[01]/i,
    };
    for (const kind of ALL_WORKSHOPS) {
      for (const profile of ALL_PROFILES) {
        const placeholder = getWorkshopPracticeEntry(kind, profile).predictPlaceholderDe;
        expect(placeholder.trim().length, `${kind}/${profile}`).toBeGreaterThan(10);
        // Every expected number is part of a solution, so placeholders carry no digits at all.
        expect(placeholder, `${kind}/${profile}`).not.toMatch(/\d/);
        expect(placeholder, `${kind}/${profile}`).not.toMatch(solutionTokens[kind]);
      }
    }
  });

  it("keeps the sentence openings short enough for the prediction field on a 320 px phone", () => {
    for (const kind of ALL_WORKSHOPS) {
      for (const profile of ALL_PROFILES) {
        const placeholder = getWorkshopPracticeEntry(kind, profile).predictPlaceholderDe;
        if (placeholder.startsWith("Ich vermute:")) {
          // The field shows 236 px of text there; 42 characters measured at most 229 px.
          expect(placeholder.length, `${kind}/${profile}`).toBeLessThanOrEqual(42);
        }
      }
    }
  });

  it("describes the struktogramm workshop as it is: no single-step mode, branches Wahr/Falsch", () => {
    for (const profile of ALL_PROFILES) {
      const text = JSON.stringify(getWorkshopPracticeEntry("struktogramm", profile));
      expect(text).not.toMatch(/Einzelschritt/i);
      expect(text).not.toMatch(/\bJa\b(?! —)|\bNein\b/);
      expect(text).toContain("Wahr-Zweig");
    }
  });

  it("announces exactly as many self-checks as it lists", () => {
    const numerals: Readonly<Record<string, number>> = { drei: 3, vier: 4, fünf: 5 };
    for (const kind of ALL_WORKSHOPS) {
      const entry = getWorkshopPracticeEntry(kind, "workshop");
      if (entry.alternativeChecks === undefined) {
        continue;
      }
      const announced = /diese[r]? (drei|vier|fünf) /.exec(entry.alternativeIntroDe ?? "")?.[1];
      expect(numerals[announced ?? ""], kind).toBe(entry.alternativeChecks.length);
    }
  });

  it("has a web parsons solution that runs on its own", () => {
    const blocks = getWorkshopPracticeEntry("web", "workshop").parsons?.blocks ?? [];
    const code = blocks
      .filter((b) => b.isDistractor !== true)
      .map((b) => b.code)
      .join("\n");
    let onClick: (() => void) | undefined;
    let toggles = 0;
    const documentStub = {
      getElementById: () => ({
        addEventListener: (_type: string, handler: () => void) => {
          onClick = handler;
        },
      }),
      querySelector: () => ({ classList: { toggle: () => (toggles += 1) } }),
    };
    new Function("document", code)(documentStub);
    onClick?.();
    expect(toggles).toBe(1);
  });

  it("does not call the SQL clause order an execution order", () => {
    const message = getWorkshopPracticeEntry("sql", "workshop").parsons?.solvedMessageDe;
    expect(message).toContain("Schreibreihenfolge");
    expect(message).not.toContain("Ausführung");
  });

  it("gives active course assignment markdown strict precedence over guest starter tasks", () => {
    const courseMd = resolveWorkshopTaskMarkdown(
      {
        title: "Sortieralgorithmen",
        instructionsMarkdown: "Implementiere BubbleSort.",
      },
      "blocks",
      "explorer",
    );
    expect(courseMd).toBe("# Sortieralgorithmen\n\nImplementiere BubbleSort.");

    const emptyCourseMd = resolveWorkshopTaskMarkdown(
      {
        title: "Leere Kursaufgabe",
        instructionsMarkdown: "   ",
      },
      "sql",
      "sek2",
    );
    expect(emptyCourseMd).toContain("Leere Kursaufgabe");
    expect(emptyCourseMd).toContain("keine Aufgabenstellung hinterlegt");
    expect(emptyCourseMd).not.toContain("LEFT JOIN");

    const guestMd = resolveWorkshopTaskMarkdown(null, "blocks", "explorer");
    expect(guestMd).toContain("Sechseck");
  });
});
