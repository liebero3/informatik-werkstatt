import { describe, expect, it } from "vitest";
import { describeLockedHints, pickWorkspaceHelp } from "./workspace-hints.js";

describe("describeLockedHints (#188)", () => {
  it("says how many hints are missing and when the next one opens", () => {
    expect(describeLockedHints({ unlocked: [], lockedCount: 2, failedChecksUntilNext: 3 })).toBe(
      "2 weitere Hilfen sind noch gesperrt. Die nächste öffnet sich, wenn „Prüfen“ noch 3-mal ohne Erfolg bleibt.",
    );
    expect(describeLockedHints({ unlocked: [], lockedCount: 1, failedChecksUntilNext: 1 })).toBe(
      "Eine weitere Hilfe ist noch gesperrt. Die nächste öffnet sich, wenn „Prüfen“ noch einmal ohne Erfolg bleibt.",
    );
    expect(describeLockedHints({ unlocked: [], lockedCount: 0 })).toBeNull();
  });
});

describe("pickWorkspaceHelp (#188)", () => {
  it("takes the whole state from an answer, also what is missing in it", () => {
    const hints = { unlocked: [], lockedCount: 1, failedChecksUntilNext: 1 };
    expect(pickWorkspaceHelp({ hints, passed: false })).toEqual({ hints });
    expect(pickWorkspaceHelp({ helpDisabled: true })).toEqual({ helpDisabled: true });
    expect(pickWorkspaceHelp({ passed: true })).toEqual({});
    expect(pickWorkspaceHelp(null)).toEqual({});
  });
});
