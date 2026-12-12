import { describe, expect, it } from "vitest";
import type { BeamerWorkspaceView } from "@oide/contracts";
import {
  applyBeamerOptOutEvent,
  applyBeamerSnapshotEvent,
  clearBeamerProjectionState,
  createBeamerFetchGuard,
  createInitialBeamerProjectionState,
  formatHighlightLinesInput,
  parseHighlightLinesInput,
  reconcileBeamerWorkspaces,
  resolveBeamerCompareLayout,
  resolveDisplayedWorkspace,
  sliceBeamerCodeLines,
} from "./beamer-view-helpers.js";

function makeWorkspace(
  slotId: string,
  anonymousLabel: string,
  content: string,
): BeamerWorkspaceView {
  return {
    slotId,
    anonymousLabel,
    moduleKind: "python",
    files: [{ path: "main.py", content }],
    frozenAt: "2026-12-12T10:00:00.000Z",
  };
}

describe("Beamer Projection, Excerpt, Dual-Compare & Express Opt-Out Helpers (#127)", () => {
  it("parses and formats highlighted line specifications cleanly", () => {
    expect(parseHighlightLinesInput("2, 5-7, 12, 5, invalid, 0")).toEqual([
      2, 5, 6, 7, 12,
    ]);
    expect(parseHighlightLinesInput("8-6")).toEqual([6, 7, 8]);
    expect(formatHighlightLinesInput([12, 5, 6, 7, 2, 5])).toBe("2, 5-7, 12");
    expect(formatHighlightLinesInput([])).toBe("");
  });

  it("slices code excerpts while preserving original 1-based line numbers and highlights", () => {
    const code = "line1\nline2\nline3\nline4\nline5";
    const sliced = sliceBeamerCodeLines(code, 2, 4, [3]);
    expect(sliced.totalLines).toBe(5);
    expect(sliced.effectiveStart).toBe(2);
    expect(sliced.effectiveEnd).toBe(4);
    expect(sliced.isExcerpt).toBe(true);
    expect(sliced.lines).toEqual([
      { lineNumber: 2, text: "line2", highlighted: false },
      { lineNumber: 3, text: "line3", highlighted: true },
      { lineNumber: 4, text: "line4", highlighted: false },
    ]);
  });

  it("chooses toggle layout at 1024px and side-by-side split at Full HD (>= 1280px)", () => {
    expect(resolveBeamerCompareLayout(1024, "split", true, true)).toBe("toggle");
    expect(resolveBeamerCompareLayout(1024, "split", true, true, true)).toBe("split");
    expect(resolveBeamerCompareLayout(1280, "split", true, true)).toBe("split");
    expect(resolveBeamerCompareLayout(1920, "split", true, true)).toBe("split");
    expect(resolveBeamerCompareLayout(1920, "toggle", true, true)).toBe("toggle");
    expect(resolveBeamerCompareLayout(1920, "split", true, false)).toBe("single");
    expect(resolveBeamerCompareLayout(1920, "split", false, false)).toBe("empty");
  });

  it("immediately purges a revoked solution in dual-compare mode even while paused, sliced, and highlighted", () => {
    const wsA = makeWorkspace("slot-10", "Lösung A", "secret_a_1\nsecret_a_2");
    const wsB = makeWorkspace("slot-20", "Lösung B", "public_b_1\npublic_b_2");

    let state = createInitialBeamerProjectionState();
    state = reconcileBeamerWorkspaces(state, [wsA, wsB]);
    state = applyBeamerSnapshotEvent(state, {
      type: "beamer.snapshot",
      courseId: "1",
      slotId: "slot-10",
      anonymousLabel: "Lösung A",
      secondarySlotId: "slot-20",
      secondaryAnonymousLabel: "Lösung B",
      compareMode: "split",
      activePane: "a",
      fontScale: "xl",
      lineWrap: true,
      paused: true,
      excerptStartLine: 1,
      excerptEndLine: 2,
      highlightLines: [2],
      updatedAt: "2026-12-12T10:01:00.000Z",
    });

    expect(state.paused).toBe(true);
    expect(state.frozenBySlotId["slot-10"]).toBeDefined();
    expect(state.frozenBySlotId["slot-20"]).toBeDefined();

    // Student A revokes consent while paused!
    state = applyBeamerOptOutEvent(state, {
      type: "beamer.optout",
      workspaceId: "10",
      optedOut: true,
    });

    // Zero copy of wsA remains anywhere in state!
    expect(JSON.stringify(state)).not.toContain("secret_a_1");
    expect(JSON.stringify(state)).not.toContain("slot-10");
    expect(state.frozenBySlotId["slot-10"]).toBeUndefined();
    // Solution B remains cleanly available as single view.
    expect(state.primarySlotId).toBe("slot-20");
    expect(state.secondarySlotId).toBeNull();
    expect(state.compareMode).toBe("single");
    expect(resolveDisplayedWorkspace(state, state.primarySlotId)?.slotId).toBe(
      "slot-20",
    );
  });

  it("purges revoked frozen solutions on reconnect / re-fetch reconciliation", () => {
    const wsA = makeWorkspace("slot-10", "Lösung A", "secret_a_frozen");
    const wsB = makeWorkspace("slot-20", "Lösung B", "public_b_frozen");

    let state = createInitialBeamerProjectionState();
    state = reconcileBeamerWorkspaces(state, [wsA, wsB]);
    state = applyBeamerSnapshotEvent(state, {
      type: "beamer.snapshot",
      courseId: "1",
      slotId: "slot-10",
      anonymousLabel: "Lösung A",
      secondarySlotId: "slot-20",
      secondaryAnonymousLabel: "Lösung B",
      compareMode: "split",
      paused: true,
      updatedAt: "2026-12-12T10:01:00.000Z",
    });

    // Suppose SSE dropped and wsA opted out while offline; reconnect fetches only [wsB].
    state = reconcileBeamerWorkspaces(state, [
      makeWorkspace("slot-20", "Lösung B", "public_b_updated"),
    ]);

    expect(JSON.stringify(state)).not.toContain("secret_a_frozen");
    expect(state.frozenBySlotId["slot-10"]).toBeUndefined();
    expect(state.primarySlotId).toBe("slot-20");
    expect(state.secondarySlotId).toBeNull();
    // Because paused=true, wsB still shows its frozen snapshot (never revoked).
    expect(
      resolveDisplayedWorkspace(state, state.primarySlotId)?.files[0]?.content,
    ).toBe("public_b_frozen");
  });

  it("preserves frozen code when teacher adjusts excerpt or highlights while paused", () => {
    const wsAInitial = makeWorkspace("slot-10", "Lösung A", "v1_line1\nv1_line2");
    const wsALater = makeWorkspace("slot-10", "Lösung A", "v2_line1\nv2_line2");

    let state = createInitialBeamerProjectionState();
    state = reconcileBeamerWorkspaces(state, [wsAInitial]);
    state = applyBeamerSnapshotEvent(state, {
      type: "beamer.snapshot",
      courseId: "1",
      slotId: "slot-10",
      anonymousLabel: "Lösung A",
      paused: true,
      updatedAt: "2026-12-12T10:01:00.000Z",
    });

    // Live workspace updates in background, teacher changes only highlights while still paused.
    state = reconcileBeamerWorkspaces(state, [wsALater]);
    state = applyBeamerSnapshotEvent(state, {
      type: "beamer.snapshot",
      courseId: "1",
      slotId: "slot-10",
      anonymousLabel: "Lösung A",
      paused: true,
      highlightLines: [2],
      updatedAt: "2026-12-12T10:02:00.000Z",
    });

    expect(
      resolveDisplayedWorkspace(state, "slot-10")?.files[0]?.content,
    ).toBe("v1_line1\nv1_line2");
    expect(state.primaryOptions.highlightLines).toEqual([2]);
  });

  it("prevents stale HTTP fetches from resurrecting revoked solutions after opt-out and clears state on 401/403 or logout", () => {
    const guard = createBeamerFetchGuard();
    const staleFetch = guard.beginFetch();
    expect(guard.isCurrent(staleFetch.seq)).toBe(true);
    expect(staleFetch.signal.aborted).toBe(false);

    // Opt-out arrives while staleFetch is still in flight -> invalidates & aborts staleFetch.
    guard.invalidate();
    expect(staleFetch.signal.aborted).toBe(true);
    expect(guard.isCurrent(staleFetch.seq)).toBe(false);

    const freshFetch = guard.beginFetch();
    expect(guard.isCurrent(freshFetch.seq)).toBe(true);
    expect(guard.isCurrent(staleFetch.seq)).toBe(false);

    // 401/403 or logout completely wipes all workspaces, frozen snapshots, and staged slots.
    const cleared = clearBeamerProjectionState("Sitzung abgelaufen.");
    expect(cleared.workspaces).toEqual([]);
    expect(cleared.frozenBySlotId).toEqual({});
    expect(cleared.primarySlotId).toBeNull();
    expect(cleared.secondarySlotId).toBeNull();
    expect(cleared.statusMessage).toBe("Sitzung abgelaufen.");
  });
});
