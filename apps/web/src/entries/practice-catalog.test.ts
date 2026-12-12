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
