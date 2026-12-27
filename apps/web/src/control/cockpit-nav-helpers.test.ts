import { describe, expect, it } from "vitest";
import type { AssignmentSummary } from "@oide/contracts";
import {
  getModuleKindLabelDe,
  getMoreMenuSummary,
  getPresetLabelDe,
  partitionCockpitNavItems,
  resolveAssignmentSelectionState,
} from "./cockpit-nav-helpers.js";

function makeAssignment(id: string, title: string): AssignmentSummary {
  return {
    id,
    courseId: "1",
    slug: `kurs/${id}`,
    title,
    moduleKind: "java",
    preset: "practice",
  };
}

describe("Cockpit Tablet Navigation & Selection Helpers (#126)", () => {
  it("partitions nav cleanly across 390 px, 768 px, and 1024 px without hiding tabs", () => {
    const mobile = partitionCockpitNavItems(390);
    expect(mobile.primary.map((i) => i.id)).toEqual([
      "lesson",
      "help",
      "beamer",
    ]);
    expect(mobile.overflow.map((i) => i.id)).toEqual([
      "speedgrader",
      "exams",
      "ai-drafts",
      "oral",
      "bugs",
    ]);

    const tabletPortrait = partitionCockpitNavItems(768);
    expect(tabletPortrait.primary.map((i) => i.id)).toEqual([
      "lesson",
      "help",
      "beamer",
      "speedgrader",
    ]);
    expect(tabletPortrait.overflow.map((i) => i.id)).toEqual([
      "exams",
      "ai-drafts",
      "oral",
      "bugs",
    ]);

    const tabletLandscape = partitionCockpitNavItems(1024);
    expect(tabletLandscape.primary.map((i) => i.id)).toEqual([
      "lesson",
      "help",
      "beamer",
      "speedgrader",
      "exams",
    ]);
    expect(tabletLandscape.overflow.map((i) => i.id)).toEqual(["ai-drafts", "oral", "bugs"]);
  });

  it("highlights the active destination in the Mehr button when an overflow tab is active", () => {
    const { overflow } = partitionCockpitNavItems(390);
    expect(getMoreMenuSummary("lesson", overflow)).toEqual({
      label: "Mehr",
      hasActiveOverflow: false,
      activeItem: null,
    });

    const activeSpeedGrader = getMoreMenuSummary("speedgrader", overflow);
    expect(activeSpeedGrader.hasActiveOverflow).toBe(true);
    expect(activeSpeedGrader.label).toBe("Mehr · SpeedGrader");
    expect(activeSpeedGrader.activeItem?.id).toBe("speedgrader");
  });

  it("preserves selected assignment and warns promptly when an assignment is unavailable", () => {
    const list = [
      makeAssignment("10", "Verzweigung mit if und else verstehen"),
      makeAssignment("11", "Schleifen mit for und while vergleichen"),
    ];

    const selected = resolveAssignmentSelectionState(list, "11", false);
    expect(selected.status).toBe("selected");
    expect(selected.effectiveAssignment?.id).toBe("11");
    expect(selected.warningMessage).toBeNull();

    const missing = resolveAssignmentSelectionState(list, "999", false);
    expect(missing.status).toBe("missing");
    expect(missing.effectiveAssignment).toBeNull();
    expect(missing.warningMessage).toContain("nicht verfügbar");

    const emptyMissing = resolveAssignmentSelectionState([], "11", false);
    expect(emptyMissing.status).toBe("missing");
    expect(emptyMissing.warningMessage).toContain("keine Aufgaben");

    const defaultPick = resolveAssignmentSelectionState(list, "", false);
    expect(defaultPick.status).toBe("default");
    expect(defaultPick.effectiveAssignment?.id).toBe("10");
  });

  it("maps module kinds and presets to readable German labels", () => {
    expect(getModuleKindLabelDe("java")).toBe("Java 21");
    expect(getModuleKindLabelDe("struktogramm")).toBe("Struktogramm");
    expect(getPresetLabelDe("practice")).toBe("Übung");
    expect(getPresetLabelDe("abitur_training")).toBe("Abitur-Training");
  });
});
