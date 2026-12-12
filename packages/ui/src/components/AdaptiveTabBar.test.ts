import { describe, expect, it } from "vitest";
import {
  computeAdaptivePopoverLayout,
  estimateTabWidthPx,
  findNextEnabledIndex,
  getVisibleTabTabIndex,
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

  it("keeps visible labels at laptop widths (>= 360px) instead of collapsing inactive tabs to icon-only (#129)", () => {
    // At 380px, FIVE_INSPECTOR_TABS (~460px total) does not fit with labels,
    // so it overflows cleanly into Mehr while keeping visible tab labels readable.
    const result = partitionAdaptiveTabs(FIVE_INSPECTOR_TABS, "console", 380, {
      compactMode: "icon-active-label",
    });
    expect(result.iconOnlyInactive).toBe(false);
    expect(result.overflow.length).toBeGreaterThan(0);
    expect(result.visible.some((t) => t.id === "console")).toBe(true);
  });

  it("respects alwaysShowLabel for rare-symbol tabs even on narrow containers (#129)", () => {
    const rareTabs: readonly AdaptiveTabItem[] = [
      { id: "console", label: "Konsole", icon: TerminalIcon({ size: 14 }) },
      { id: "timetravel", label: "Time-Travel", icon: BookIcon({ size: 14 }), alwaysShowLabel: true },
    ];
    const width = estimateTabWidthPx(rareTabs[1]!, {
      useShortLabel: true,
      iconOnly: true,
      minTabWidthPx: 36,
    });
    const normalWidth = estimateTabWidthPx(rareTabs[0]!, {
      useShortLabel: true,
      iconOnly: true,
      minTabWidthPx: 36,
    });
    expect(width).toBeGreaterThan(normalWidth);
  });

  it("reserves realistic width for the labeled Mehr overflow trigger to avoid clipping (#129)", () => {
    // At 180px with overflow-only: 96px reserved for Mehr leaves ~74px budget,
    // so only 1 tab (or 0 if wider than 74px) stays visible and nothing clips behind overflow: hidden.
    const result = partitionAdaptiveTabs(FIVE_INSPECTOR_TABS, "console", 180, {
      compactMode: "overflow-only",
    });
    expect(result.overflow.length).toBeGreaterThanOrEqual(4);
    expect(result.visible.length).toBeLessThanOrEqual(1);
  });
});

describe("AdaptiveTabBar popover layout & keyboard a11y", () => {
  it("anchors right cleanly inside 320px/390px viewports and places below when space suffices", () => {
    const layout = computeAdaptivePopoverLayout(
      { top: 96, bottom: 132, right: 312 },
      320,
      640,
    );
    expect(layout.placement).toBe("below");
    expect(layout.top).toBe(138);
    expect(layout.right).toBe(8);
    expect(layout.maxHeight).toBe(494);
  });

  it("clamps right offset on narrow 320px viewport when trigger is near the left edge", () => {
    const layout = computeAdaptivePopoverLayout(
      { top: 100, bottom: 136, right: 80 },
      320,
      640,
    );
    // Available width is 304px; minReadableWidth=200 => maxRightOffset=112 so popover stays on-screen
    expect(layout.right).toBeLessThanOrEqual(112);
    expect(layout.right).toBeGreaterThanOrEqual(8);
  });

  it("flips above trigger and caps maxHeight when space below is tight", () => {
    const layout = computeAdaptivePopoverLayout(
      { top: 520, bottom: 560, right: 380 },
      390,
      640,
    );
    expect(layout.placement).toBe("above");
    expect(layout.bottom).toBe(126);
    expect(layout.top).toBeUndefined();
    expect(layout.maxHeight).toBe(506);
  });

  it("skips disabled items during Arrow/Home/End keyboard navigation", () => {
    const items: readonly AdaptiveTabItem[] = [
      { id: "a", label: "A", disabled: true },
      { id: "b", label: "B" },
      { id: "c", label: "C", disabled: true },
      { id: "d", label: "D" },
    ];
    expect(findNextEnabledIndex(items, 0, "first")).toBe(1);
    expect(findNextEnabledIndex(items, 0, "last")).toBe(3);
    expect(findNextEnabledIndex(items, 1, "next")).toBe(3);
    expect(findNextEnabledIndex(items, 3, "next")).toBe(1);
    expect(findNextEnabledIndex(items, 3, "prev")).toBe(1);
    expect(findNextEnabledIndex([{ disabled: true }], 0, "first")).toBe(-1);
  });

  it("keeps tablist keyboard-reachable via first enabled visible tab when active tab is in overflow", () => {
    const visible: readonly AdaptiveTabItem[] = [
      { id: "disabled-first", label: "Disabled", disabled: true },
      { id: "task", label: "Aufgabe" },
      { id: "console", label: "Konsole" },
    ];
    // Active tab "practice" is in overflow -> index 1 ("task") gets tabIndex 0
    expect(getVisibleTabTabIndex(visible, "practice", 0)).toBe(-1);
    expect(getVisibleTabTabIndex(visible, "practice", 1)).toBe(0);
    expect(getVisibleTabTabIndex(visible, "practice", 2)).toBe(-1);

    // Active tab "console" is visible -> index 2 gets tabIndex 0
    expect(getVisibleTabTabIndex(visible, "console", 1)).toBe(-1);
    expect(getVisibleTabTabIndex(visible, "console", 2)).toBe(0);
  });
});
