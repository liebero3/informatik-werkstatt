import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPLIT_PERCENT,
  clampSplitPercent,
  computeNextSplitPercentForKey,
} from "./SplitHandle.js";
import { reduceCollapsedPane } from "./WorkbenchShell.js";

describe("SplitHandle orientation, clamping, and keyboard resizing (#65)", () => {
  it("clamps split percentages safely including NaN, Infinity, and reversed bounds", () => {
    expect(clampSplitPercent(50, 25, 75)).toBe(50);
    expect(clampSplitPercent(10, 25, 75)).toBe(25);
    expect(clampSplitPercent(95, 25, 75)).toBe(75);
    expect(clampSplitPercent(Number.NaN, 25, 75)).toBe(25);
    expect(clampSplitPercent(Number.POSITIVE_INFINITY, 25, 75)).toBe(25);
    expect(clampSplitPercent(50, 75, 25)).toBe(50);
  });

  it("handles horizontal split keyboard controls (ArrowLeft/ArrowRight/Home/End/Enter)", () => {
    expect(computeNextSplitPercentForKey("ArrowLeft", 58, 25, 75, 5, "horizontal")).toBe(53);
    expect(computeNextSplitPercentForKey("ArrowRight", 58, 25, 75, 5, "horizontal")).toBe(63);
    expect(computeNextSplitPercentForKey("ArrowLeft", 26, 25, 75, 5, "horizontal")).toBe(25);
    expect(computeNextSplitPercentForKey("ArrowRight", 74, 25, 75, 5, "horizontal")).toBe(75);
    expect(computeNextSplitPercentForKey("Home", 58, 25, 75, 5, "horizontal")).toBe(25);
    expect(computeNextSplitPercentForKey("End", 58, 25, 75, 5, "horizontal")).toBe(75);
    expect(computeNextSplitPercentForKey("Enter", 35, 25, 75, 5, "horizontal")).toBe(
      DEFAULT_SPLIT_PERCENT,
    );
    // Vertical arrows are ignored on a horizontal split
    expect(computeNextSplitPercentForKey("ArrowUp", 58, 25, 75, 5, "horizontal")).toBeNull();
    expect(computeNextSplitPercentForKey("ArrowDown", 58, 25, 75, 5, "horizontal")).toBeNull();
  });

  it("handles vertical split keyboard controls (ArrowUp/ArrowDown/Home/End/Enter)", () => {
    expect(computeNextSplitPercentForKey("ArrowUp", 50, 20, 80, 5, "vertical", 55)).toBe(45);
    expect(computeNextSplitPercentForKey("ArrowDown", 50, 20, 80, 5, "vertical", 55)).toBe(55);
    expect(computeNextSplitPercentForKey("Home", 50, 20, 80, 5, "vertical", 55)).toBe(20);
    expect(computeNextSplitPercentForKey("End", 50, 20, 80, 5, "vertical", 55)).toBe(80);
    expect(computeNextSplitPercentForKey("Enter", 30, 20, 80, 5, "vertical", 55)).toBe(55);
    // Horizontal arrows are ignored on a vertical split
    expect(computeNextSplitPercentForKey("ArrowLeft", 50, 20, 80, 5, "vertical")).toBeNull();
    expect(computeNextSplitPercentForKey("ArrowRight", 50, 20, 80, 5, "vertical")).toBeNull();
  });

  it("enforces the collapse invariant so both panes can never be collapsed simultaneously", () => {
    expect(reduceCollapsedPane("none", "primary")).toBe("primary");
    expect(reduceCollapsedPane("primary", "primary")).toBe("none");
    expect(reduceCollapsedPane("none", "stage")).toBe("stage");
    expect(reduceCollapsedPane("stage", "stage")).toBe("none");
    // Switching collapse target expands the previously collapsed pane
    expect(reduceCollapsedPane("primary", "stage")).toBe("stage");
    expect(reduceCollapsedPane("stage", "primary")).toBe("primary");
  });
});
