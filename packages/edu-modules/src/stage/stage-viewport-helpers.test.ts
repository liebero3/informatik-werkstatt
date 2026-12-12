import { describe, expect, it } from "vitest";
import { COMPACT_STAGE_MAX_WIDTH_PX, isCompactStageWidth } from "./stage-viewport-helpers.js";

describe("StageViewport responsive helpers (#130)", () => {
  it("enables compact collapsible tools for narrow mobile/embed widths (320px, 360px, 520px)", () => {
    expect(isCompactStageWidth(320)).toBe(true);
    expect(isCompactStageWidth(360)).toBe(true);
    expect(isCompactStageWidth(COMPACT_STAGE_MAX_WIDTH_PX)).toBe(true);
  });

  it("keeps full inline toolbar on tablet/desktop widths and ignores non-positive widths", () => {
    expect(isCompactStageWidth(COMPACT_STAGE_MAX_WIDTH_PX + 1)).toBe(false);
    expect(isCompactStageWidth(768)).toBe(false);
    expect(isCompactStageWidth(1200)).toBe(false);
    expect(isCompactStageWidth(0)).toBe(false);
    expect(isCompactStageWidth(-10)).toBe(false);
    expect(isCompactStageWidth(Number.NaN)).toBe(false);
  });
});
