import { describe, expect, it } from "vitest";
import {
  DIDACTIC_CHIPS,
  buildSubmissionsUrl,
  formatBlindSubmissionLabel,
  insertDidacticChip,
  isEditableEventTarget,
  resolveSpeedGraderKeyAction,
} from "./speedgrader-helpers.js";

describe("SpeedGrader 2.0 UI Helpers", () => {
  it("handles j/k/b keyboard navigation and clamps bounds", () => {
    const next = resolveSpeedGraderKeyAction(
      { key: "j", target: { tagName: "BODY" } },
      { currentIndex: 0, totalCount: 3, blindMode: false },
    );
    expect(next).toEqual({ action: "next", nextIndex: 1, nextBlindMode: false });

    const clampedNext = resolveSpeedGraderKeyAction(
      { key: "j", target: { tagName: "DIV" } },
      { currentIndex: 2, totalCount: 3, blindMode: false },
    );
    expect(clampedNext).toEqual({
      action: "next",
      nextIndex: 2,
      nextBlindMode: false,
    });

    const prev = resolveSpeedGraderKeyAction(
      { key: "k", target: { tagName: "BODY" } },
      { currentIndex: 2, totalCount: 3, blindMode: false },
    );
    expect(prev).toEqual({ action: "prev", nextIndex: 1, nextBlindMode: false });

    const toggleBlind = resolveSpeedGraderKeyAction(
      { key: "b", target: { tagName: "BODY" } },
      { currentIndex: 1, totalCount: 3, blindMode: false },
    );
    expect(toggleBlind).toEqual({
      action: "toggle_blind",
      nextIndex: 1,
      nextBlindMode: true,
    });
  });

  it("ignores keyboard shortcuts when focus is inside input, textarea, select, or contentEditable", () => {
    expect(isEditableEventTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableEventTarget({ tagName: "BUTTON" })).toBe(false);

    for (const tag of ["INPUT", "TEXTAREA", "SELECT"]) {
      const res = resolveSpeedGraderKeyAction(
        { key: "j", target: { tagName: tag } },
        { currentIndex: 0, totalCount: 5, blindMode: false },
      );
      expect(res.action).toBe("none");
      expect(res.nextIndex).toBe(0);
    }

    const withCtrl = resolveSpeedGraderKeyAction(
      { key: "b", ctrlKey: true, target: { tagName: "BODY" } },
      { currentIndex: 0, totalCount: 5, blindMode: false },
    );
    expect(withCtrl.action).toBe("none");
    expect(withCtrl.nextBlindMode).toBe(false);
  });

  it("inserts didactic comment chips cleanly into empty and non-empty feedback text", () => {
    expect(DIDACTIC_CHIPS.map((c) => c.tag)).toEqual([
      "#leerfall",
      "#null-check",
      "#naming",
      "#gut-strukturiert",
    ]);

    const first = insertDidacticChip("", "#leerfall");
    expect(first).toContain("#leerfall");
    expect(first).toContain("isEmpty()");

    const second = insertDidacticChip(first, "#naming");
    expect(second.split("\n")).toHaveLength(2);
    expect(second).toContain("#leerfall");
    expect(second).toContain("#naming");
  });

  it("builds blind-mode submissions URLs and deterministic anonymous labels", () => {
    expect(buildSubmissionsUrl("42", "99", true)).toBe(
      "/api/v2/courses/42/submissions?assignmentId=99&blind=1",
    );
    expect(buildSubmissionsUrl("42", "", false)).toBe(
      "/api/v2/courses/42/submissions?blind=0",
    );
    expect(formatBlindSubmissionLabel(0)).toBe("Abgabe #1");
    expect(formatBlindSubmissionLabel(4)).toBe("Abgabe #5");
  });
});
