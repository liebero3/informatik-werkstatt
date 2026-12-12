import { describe, expect, it } from "vitest";
import {
  estimateTabWidthPx,
  partitionAdaptiveTabs,
  type AdaptiveTabItem,
} from "./AdaptiveTabBar.js";
import { BookIcon, FlaskIcon, StageIcon, TerminalIcon } from "./Icons.js";

const ZONE_D_TABS: readonly AdaptiveTabItem[] = [
  { id: "task", label: "Aufgabe", icon: BookIcon({ size: 14 }) },
  { id: "console", label: "Konsole", icon: TerminalIcon({ size: 14 }) },
  {
    id: "practice",
    label: "Üben (PRIMM & Parsons)",
    shortLabel: "Üben",
    icon: FlaskIcon({ size: 14 }),
  },
];

const FIVE_INSPECTOR_TABS: readonly AdaptiveTabItem[] = [
  { id: "console", label: "Konsole", icon: TerminalIcon({ size: 14 }) },
  { id: "stage", label: "Bühne", icon: StageIcon({ size: 14 }) },
  { id: "tests", label: "Tests", icon: FlaskIcon({ size: 14 }), badgeCount: 3 },
  { id: "timetravel", label: "Time-Travel", icon: BookIcon({ size: 14 }) },
  { id: "heap", label: "Zeiger-Kamera", shortLabel: "Zeiger", icon: StageIcon({ size: 14 }) },
];

describe("partitionAdaptiveTabs (#64)", () => {
  it("keeps all tabs with full labels when container is wide enough", () => {
    const result = partitionAdaptiveTabs(ZONE_D_TABS, "task", 520);
    expect(result.visible.map((t) => t.id)).toEqual(["task", "console", "practice"]);
    expect(result.overflow).toEqual([]);
    expect(result.useCompactLabels).toBe(false);
    expect(result.iconOnlyInactive).toBe(false);
    expect(result.activeInOverflow).toBe(false);
  });

  it("switches to shortLabel before overflowing or collapsing to icons", () => {
    // Full labels need ~95 + 95 + 215 = ~405px; short labels need ~95 + 95 + 72 = ~262px
    const result = partitionAdaptiveTabs(ZONE_D_TABS, "task", 310);
    expect(result.visible.map((t) => t.id)).toEqual(["task", "console", "practice"]);
    expect(result.overflow).toEqual([]);
    expect(result.useCompactLabels).toBe(true);
    expect(result.iconOnlyInactive).toBe(false);
  });

  it("collapses inactive tabs with icons to icon-only while keeping active tab label visible", () => {
    // At 210px, short labels (~270px) don't fit, but active label (~95px) + 2 icon-only (~38px each) = ~175px fits!
    const result = partitionAdaptiveTabs(ZONE_D_TABS, "task", 210, {
      compactMode: "icon-active-label",
    });
    expect(result.visible.map((t) => t.id)).toEqual(["task", "console", "practice"]);
    expect(result.overflow).toEqual([]);
    expect(result.iconOnlyInactive).toBe(true);
    expect(result.activeInOverflow).toBe(false);
  });

  it("never collapses to icon-only in overflow-only mode (explorer / file tabs)", () => {
    const result = partitionAdaptiveTabs(ZONE_D_TABS, "task", 210, {
      compactMode: "overflow-only",
    });
    expect(result.iconOnlyInactive).toBe(false);
    expect(result.overflow.length).toBeGreaterThan(0);
    expect(result.visible.some((t) => t.id === "task")).toBe(true);
  });

  it("overflows excess tabs into Mehr menu on narrow 260px containers and keeps active tab visible", () => {
    const result = partitionAdaptiveTabs(FIVE_INSPECTOR_TABS, "heap", 260, {
      compactMode: "overflow-only",
    });
    expect(result.overflow.length).toBeGreaterThan(0);
    expect(result.visible.some((t) => t.id === "heap")).toBe(true);
    expect(result.activeInOverflow).toBe(false);
  });

  it("marks activeInOverflow when container is too narrow for even the active tab plus Mehr", () => {
    const result = partitionAdaptiveTabs(FIVE_INSPECTOR_TABS, "timetravel", 70, {
      compactMode: "overflow-only",
    });
    expect(result.overflow.length).toBe(FIVE_INSPECTOR_TABS.length);
    expect(result.activeInOverflow).toBe(true);
  });

  it("handles empty items and unmeasured width (0 / NaN) gracefully", () => {
    expect(partitionAdaptiveTabs([], "task", 300)).toEqual({
      visible: [],
      overflow: [],
      useCompactLabels: false,
      iconOnlyInactive: false,
      activeInOverflow: false,
    });
    const unmeasured = partitionAdaptiveTabs(ZONE_D_TABS, "task", 0);
    expect(unmeasured.visible).toHaveLength(3);
    expect(unmeasured.overflow).toEqual([]);
  });

  it("estimates wider widths for badged tabs than plain icon-only tabs", () => {
    const plain = estimateTabWidthPx(
      { id: "a", label: "Tests", icon: FlaskIcon({ size: 14 }) },
      { useShortLabel: false, iconOnly: true, minTabWidthPx: 36 },
    );
    const badged = estimateTabWidthPx(
      { id: "a", label: "Tests", icon: FlaskIcon({ size: 14 }), badgeCount: 4 },
      { useShortLabel: false, iconOnly: true, minTabWidthPx: 36 },
    );
    expect(badged).toBeGreaterThan(plain);
  });
});
