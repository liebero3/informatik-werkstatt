/// <reference types="node" />
import { readFileSync } from "node:fs";
import type { VNode } from "preact";
import { describe, expect, it } from "vitest";
import {
  BookIcon,
  BrandMarkIcon,
  BugIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CompressIcon,
  DownloadIcon,
  EmptyState,
  ExpandIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskIcon,
  HandIcon,
  HistoryIcon,
  KeyboardIcon,
  MenuIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SearchIcon,
  SettingsIcon,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  UI_PROFILE_MANIFESTS,
  WorkshopSkeleton,
  areSecondarySlotPayloadsEqual,
  computeFitTransform,
  createInitialDrawerState,
  deriveCompactStatusSummary,
  deriveMobileNavItems,
  isEditableKeyboardTarget,
  isOutputInspectorTabId,
  isVirtualKeyboardHeightDrop,
  mergeInspectorTabs,
  partitionTopBarActions,
  reduceDrawerState,
  resolveCollapsedPaneOnFocusRequest,
  resolveLayoutPreset,
  resolveNextLiveStatusAnnouncement,
  resolvePresetInspectorTabId,
  resolveShellMotionMode,
  shouldIgnoreDiagramShortcut,
  WORKBENCH_LAYOUT_PRESETS,
  type IconProps,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchToolbarAction,
} from "./index.js";

function makeAction(
  id: string,
  overrides: Partial<WorkbenchToolbarAction> = {},
): WorkbenchToolbarAction {
  return {
    id,
    labelDe: id,
    onClick: () => {},
    ...overrides,
  };
}

describe("partitionTopBarActions", () => {
  it("always moves shared-wipe into overflow and keeps primary + help-hand inline on compact (< 840px) viewports (#51)", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary" }),
      makeAction("grade", { variant: "primary" }),
      makeAction("beamer"),
      makeAction("help-hand"),
      makeAction("glossary"),
      makeAction("snapshot"),
      makeAction("shared-wipe", { variant: "danger", priority: "primary" }),
    ];

    const result = partitionTopBarActions(actions, true, 6);
    expect(result.inline.map((a) => a.id)).toEqual(["run", "help-hand"]);
    expect(result.overflow.map((a) => a.id)).toEqual([
      "grade",
      "beamer",
      "glossary",
      "snapshot",
      "shared-wipe",
    ]);
  });

  it("keeps help-hand inline on compact viewports even when no primary action exists", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("beamer"),
      makeAction("help-hand"),
      makeAction("glossary"),
    ];

    const result = partitionTopBarActions(actions, true, 4);
    expect(result.inline.map((a) => a.id)).toEqual(["help-hand"]);
    expect(result.overflow.map((a) => a.id)).toEqual(["beamer", "glossary"]);
  });

  it("respects maxInline budget, explicit priority='overflow', and keeps shared-wipe in overflow on wide (>= 840px) viewports (#51)", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary" }),
      makeAction("grade", { priority: "secondary" }),
      makeAction("snapshot", { priority: "secondary" }),
      makeAction("beamer", { priority: "overflow" }),
      makeAction("help-hand", { priority: "secondary" }),
      makeAction("glossary", { priority: "secondary" }),
      makeAction("shared-wipe", { variant: "danger", priority: "primary" }),
    ];

    const result = partitionTopBarActions(actions, false, 4);
    expect(result.inline.map((a) => a.id)).toEqual([
      "run",
      "grade",
      "snapshot",
      "help-hand",
    ]);
    expect(result.overflow.map((a) => a.id)).toEqual([
      "glossary",
      "beamer",
      "shared-wipe",
    ]);
  });

  it("keeps all non-overflow actions inline on wide viewports when within budget", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary" }),
      makeAction("grade"),
      makeAction("beamer", { priority: "overflow" }),
    ];

    const result = partitionTopBarActions(actions, false, 6);
    expect(result.inline.map((a) => a.id)).toEqual(["run", "grade"]);
    expect(result.overflow.map((a) => a.id)).toEqual(["beamer"]);
  });

  it("preserves priority='overflow' even on primary-variant actions", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary", priority: "overflow" }),
      makeAction("secondary-action"),
    ];

    const compact = partitionTopBarActions(actions, true, 4);
    expect(compact.inline).toEqual([]);
    expect(compact.overflow.map((a) => a.id)).toEqual(["run", "secondary-action"]);

    const wide = partitionTopBarActions(actions, false, 4);
    expect(wide.inline.map((a) => a.id)).toEqual(["secondary-action"]);
    expect(wide.overflow.map((a) => a.id)).toEqual(["run"]);
  });

  it("handles empty action lists and zero maxInline safely", () => {
    expect(partitionTopBarActions([], false, 4)).toEqual({ inline: [], overflow: [] });
    const actions = [makeAction("run", { variant: "primary" })];
    const zeroWide = partitionTopBarActions(actions, false, 0);
    expect(zeroWide.inline).toEqual([]);
    expect(zeroWide.overflow.map((a) => a.id)).toEqual(["run"]);

    const zeroCompact = partitionTopBarActions(actions, true, 0);
    expect(zeroCompact.inline).toEqual([]);
    expect(zeroCompact.overflow.map((a) => a.id)).toEqual(["run"]);
  });
});

describe("Crisp Monochrome Inline SVG Icons", () => {
  const ALL_ICONS: ReadonlyArray<readonly [string, (props: IconProps) => VNode]> = [
    ["MenuIcon", MenuIcon],
    ["CloseIcon", CloseIcon],
    ["PlayIcon", PlayIcon],
    ["StopIcon", StopIcon],
    ["CheckIcon", CheckIcon],
    ["FlaskIcon", FlaskIcon],
    ["HistoryIcon", HistoryIcon],
    ["CameraIcon", CameraIcon],
    ["EyeIcon", EyeIcon],
    ["EyeOffIcon", EyeOffIcon],
    ["HandIcon", HandIcon],
    ["BookIcon", BookIcon],
    ["MoreHorizontalIcon", MoreHorizontalIcon],
    ["ExpandIcon", ExpandIcon],
    ["CompressIcon", CompressIcon],
    ["BugIcon", BugIcon],
    ["TrashIcon", TrashIcon],
    ["ChevronDownIcon", ChevronDownIcon],
    ["StepBackIcon", StepBackIcon],
    ["StepForwardIcon", StepForwardIcon],
    ["DownloadIcon", DownloadIcon],
    ["TerminalIcon", TerminalIcon],
    ["StageIcon", StageIcon],
    ["SettingsIcon", SettingsIcon],
  ];

  function unwrapSvgVNode(vnode: VNode): VNode {
    if (typeof vnode.type === "function") {
      const rendered = (vnode.type as (props: Record<string, unknown>) => VNode)(
        vnode.props as Record<string, unknown>,
      );
      return unwrapSvgVNode(rendered);
    }
    return vnode;
  }

  it("renders all 24 icons as accessible monochrome inline SVGs with 1.75px stroke defaults", () => {
    expect(ALL_ICONS).toHaveLength(24);
    for (const [name, IconComponent] of ALL_ICONS) {
      const svg = unwrapSvgVNode(IconComponent({}));
      expect(svg.type, `${name} should render <svg>`).toBe("svg");
      const props = svg.props as Record<string, unknown>;
      expect(props["width"]).toBe(16);
      expect(props["height"]).toBe(16);
      expect(props["viewBox"]).toBe("0 0 24 24");
      expect(props["stroke"]).toBe("currentColor");
      expect(props["stroke-width"]).toBe(1.75);
      expect(props["fill"]).toBe("none");
      expect(props["stroke-linecap"]).toBe("round");
      expect(props["stroke-linejoin"]).toBe("round");
      expect(props["aria-hidden"]).toBe("true");
    }
  });

  it("forwards custom size, strokeWidth, and class props", () => {
    const svg = unwrapSvgVNode(PlayIcon({ size: 20, strokeWidth: 2, class: "custom-icon" }));
    const props = svg.props as Record<string, unknown>;
    expect(props["width"]).toBe(20);
    expect(props["height"]).toBe(20);
    expect(props["stroke-width"]).toBe(2);
    expect(props["class"]).toBe("oide-icon custom-icon");
  });
});

describe("workbench.css mobile viewport containment", () => {
  it("enforces horizontal containment on .oide-pane-content and its direct children", () => {
    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    const paneContentMatch = css.match(/\.oide-pane-content\s*\{([^}]*)\}/);
    expect(paneContentMatch).not.toBeNull();
    const paneContentBlock = paneContentMatch![1]!;
    expect(paneContentBlock).toContain("min-width: 0;");
    expect(paneContentBlock).toContain("max-width: 100%;");
    expect(paneContentBlock).toContain("overflow-x: hidden;");
    expect(paneContentBlock).toContain("overflow-y: auto;");

    const directChildMatch = css.match(/\.oide-pane-content\s*>\s*\*\s*\{([^}]*)\}/);
    expect(directChildMatch).not.toBeNull();
    const directChildBlock = directChildMatch![1]!;
    expect(directChildBlock).toContain("min-width: 0;");
    expect(directChildBlock).toContain("max-width: 100%;");
  });

  it("gates pinned wide-desktop drawer visibility on data-open=\"true\" so close always works", () => {
    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    expect(css).toContain(
      '.oide-shell[data-drawer-pinned="true"] .oide-zone-b[data-open="true"]',
    );
    expect(css).not.toMatch(
      /\.oide-shell\[data-drawer-pinned="true"\]\s+\.oide-zone-b\s*\{/,
    );
  });
});

describe("WorkbenchShell drawer state transitions (#41)", () => {
  it("starts open and pinned on wide desktop when drawer is pinnable, and closed otherwise", () => {
    expect(createInitialDrawerState(true, true, true)).toEqual({
      open: true,
      pinned: true,
    });
    expect(createInitialDrawerState(true, true, false)).toEqual({
      open: false,
      pinned: true,
    });
    expect(createInitialDrawerState(true, false, true)).toEqual({
      open: false,
      pinned: false,
    });
    expect(createInitialDrawerState(false, true, true)).toEqual({
      open: false,
      pinned: true,
    });
  });

  it("closes a pinned drawer via both close (×) and toggle (TopBar) actions", () => {
    const initial = createInitialDrawerState(true, true, true);
    const closedByX = reduceDrawerState(initial, { type: "close" }, true);
    expect(closedByX).toEqual({ open: false, pinned: true });

    const closedByToggle = reduceDrawerState(initial, { type: "toggle" }, true);
    expect(closedByToggle).toEqual({ open: false, pinned: true });

    const reopenedByToggle = reduceDrawerState(closedByToggle, { type: "toggle" }, true);
    expect(reopenedByToggle).toEqual({ open: true, pinned: true });
  });

  it("toggles between pinned docked mode and floating overlay mode without trapping", () => {
    const pinnedOpen = { open: true, pinned: true };
    const overlayOpen = reduceDrawerState(pinnedOpen, { type: "toggle_pin" }, true);
    expect(overlayOpen).toEqual({ open: true, pinned: false });

    const overlayClosed = reduceDrawerState(overlayOpen, { type: "close" }, true);
    expect(overlayClosed).toEqual({ open: false, pinned: false });

    const repinned = reduceDrawerState(overlayClosed, { type: "toggle_pin" }, true);
    expect(repinned).toEqual({ open: true, pinned: true });

    const cannotPin = reduceDrawerState({ open: true, pinned: true }, { type: "toggle_pin" }, false);
    expect(cannotPin).toEqual({ open: true, pinned: false });
  });
});

describe("deriveMobileNavItems (#62)", () => {
  const mkTab = (id: string, labelDe: string, badgeCount?: number): WorkbenchInspectorTab => ({
    id,
    labelDe,
    ...(badgeCount !== undefined ? { badgeCount } : {}),
    render: () => null,
  });

  it("derives Editor, Aufgabe, Ausgabe, and Üben targets for Java/SQL modules", () => {
    const items = deriveMobileNavItems([
      mkTab("task", "Aufgabe"),
      mkTab("console", "Konsole", 2),
      mkTab("practice", "Üben (PRIMM & Parsons)"),
    ]);
    expect(items.map((i) => ({ id: i.id, label: i.labelDe, tab: i.targetCompactTab }))).toEqual([
      { id: "primary", label: "Editor", tab: "primary" },
      { id: "task", label: "Aufgabe", tab: "stage" },
      { id: "console", label: "Ausgabe", tab: "stage" },
      { id: "practice", label: "Üben", tab: "stage" },
    ]);
    expect(items[2]?.badgeCount).toBe(2);
  });

  it("prefers Bühne when stage tab is present (Python)", () => {
    const items = deriveMobileNavItems([
      mkTab("stage", "Bühnen-Demos (A–D)"),
      mkTab("task", "Aufgabe"),
      mkTab("console", "Konsole"),
    ]);
    expect(items.map((i) => i.id)).toEqual(["primary", "task", "stage"]);
    expect(items[2]?.labelDe).toBe("Bühne");
  });

  it("falls back to Editor + Aufgabe / Ausgabe when no inspector tabs exist", () => {
    const items = deriveMobileNavItems([]);
    expect(items.map((i) => i.id)).toEqual(["primary", "stage"]);
  });

  it("detects virtual keyboard height drops > 150px while ignoring iOS pinch-zoom (scale > 1.05)", () => {
    expect(isVirtualKeyboardHeightDrop(844, 520, 1)).toBe(true);
    expect(isVirtualKeyboardHeightDrop(844, 700, 1)).toBe(false);
    expect(isVirtualKeyboardHeightDrop(844, 420, 1.5)).toBe(false);
    expect(isVirtualKeyboardHeightDrop(844, 520, 1.04)).toBe(true);
  });
});

describe("CSS touch targets, fixed 52px TopBar, mobile nav, and cascade order (#51, #62, #63, #64)", () => {
  it("standardizes --oide-topbar-h to 52px across tokens.css and all profiles.ts manifests (#51)", () => {
    const tokensCss = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
    expect(UI_PROFILE_MANIFESTS.explorer.topBarHeightPx).toBe(52);
    expect(UI_PROFILE_MANIFESTS.workshop.topBarHeightPx).toBe(52);
    expect(UI_PROFILE_MANIFESTS.sek2.topBarHeightPx).toBe(52);

    const topBarMatches = [...tokensCss.matchAll(/--oide-topbar-h:\s*(\d+)px;/g)];
    expect(topBarMatches.length).toBeGreaterThanOrEqual(4);
    for (const match of topBarMatches) {
      expect(Number(match[1])).toBe(52);
    }
  });

  it("synchronizes --oide-touch-min and --oide-control-gap with profiles.ts and sets 44px on pointer: coarse (#63)", () => {
    const tokensCss = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
    expect(tokensCss).toContain("--oide-control-gap:");
    expect(tokensCss).toContain(`--oide-touch-min: ${UI_PROFILE_MANIFESTS.explorer.touchTargetMinPx}px;`);
    expect(tokensCss).toContain(`--oide-touch-min: ${UI_PROFILE_MANIFESTS.workshop.touchTargetMinPx}px;`);
    expect(tokensCss).toContain(`--oide-touch-min: ${UI_PROFILE_MANIFESTS.sek2.touchTargetMinPx}px;`);

    const coarseIdx = tokensCss.indexOf("@media (pointer: coarse)");
    expect(coarseIdx).toBeGreaterThan(-1);
    const coarseSlice = tokensCss.slice(coarseIdx);
    expect(coarseSlice).toContain("--oide-touch-min: 44px;");
    expect(coarseSlice).toContain("--oide-control-gap: 8px;");
  });

  it("places @media (pointer: coarse) AFTER .oide-btn--compact and enforces >= 44px on all interactive controls (#63)", () => {
    const workbenchCss = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    const compactIdx = workbenchCss.indexOf(".oide-btn--compact {");
    const coarseIdx = workbenchCss.lastIndexOf("@media (pointer: coarse)");
    expect(compactIdx).toBeGreaterThan(-1);
    expect(coarseIdx).toBeGreaterThan(compactIdx);

    const coarseBlock = workbenchCss.slice(coarseIdx);
    for (const selector of [
      ".oide-btn,",
      ".oide-btn--compact,",
      ".oide-btn--icon,",
      ".oide-tab,",
      ".oide-select,",
      ".oide-menu-item,",
      ".oide-mobile-nav-btn,",
    ]) {
      expect(coarseBlock, `coarse pointer block must include ${selector}`).toContain(selector);
    }
    expect(coarseBlock).toContain("min-height: max(44px, var(--oide-touch-min));");
    expect(coarseBlock).toContain("min-width: max(44px, var(--oide-touch-min));");

    // Desktop fine-pointer .oide-btn--compact must be >= 32px (never 28px)
    const compactMatch = workbenchCss.match(/\.oide-btn--compact\s*\{([^}]*)\}/);
    expect(compactMatch).not.toBeNull();
    expect(compactMatch![1]).toContain("min-height: 32px;");
    expect(compactMatch![1]).not.toContain("28px");
  });

  it("defines .oide-toolbar wrapping utility and keyboard-aware .oide-mobile-nav (#62, #64)", () => {
    const workbenchCss = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    const toolbarMatch = workbenchCss.match(/\.oide-toolbar\s*\{([^}]*)\}/);
    expect(toolbarMatch).not.toBeNull();
    expect(toolbarMatch![1]).toContain("flex-wrap: wrap;");
    expect(toolbarMatch![1]).toContain("max-width: 100%;");

    expect(workbenchCss).toContain('.oide-shell[data-keyboard-open="true"] .oide-mobile-nav');
    expect(workbenchCss).toContain('.oide-shell[data-has-mobile-nav="true"] .oide-zone-e');
    expect(workbenchCss).toContain("env(safe-area-inset-bottom, 0px)");
  });
});

describe("2-pane split-slot integration and container queries (#49, #61)", () => {
  const mkTab = (id: string, labelDe: string, badgeCount?: number): WorkbenchInspectorTab => ({
    id,
    labelDe,
    ...(badgeCount !== undefined ? { badgeCount } : {}),
    render: () => null,
  });

  it("merges module secondary tabs ahead of shell tabs and deduplicates by id (#49)", () => {
    const javaTabs = [
      mkTab("console", "Konsole", 1),
      mkTab("stage", "Bühne"),
      mkTab("tests", "Tests"),
      mkTab("timetravel", "Time-Travel"),
      mkTab("camera", "Zeiger-Kamera"),
    ];
    const shellTabs = [
      mkTab("console", "Shell-Konsole"),
      mkTab("task", "Aufgabe"),
      mkTab("practice", "Üben (PRIMM & Parsons)"),
    ];

    const merged = mergeInspectorTabs(javaTabs, shellTabs);
    expect(merged.map((t) => t.id)).toEqual([
      "console",
      "stage",
      "tests",
      "timetravel",
      "camera",
      "task",
      "practice",
    ]);
    // Module tab wins over duplicate shell tab id
    expect(merged[0]?.labelDe).toBe("Konsole");
    expect(merged[0]?.badgeCount).toBe(1);

    // Fallback when module does not register a secondary slot (e.g. Struktogramm)
    expect(mergeInspectorTabs(undefined, shellTabs)).toBe(shellTabs);
    expect(mergeInspectorTabs([], shellTabs)).toBe(shellTabs);
  });

  it("preserves mobile bottom nav reachability for split-slot modules (#49, #62)", () => {
    const webMerged = mergeInspectorTabs(
      [mkTab("preview", "Vorschau"), mkTab("console", "Konsole")],
      [mkTab("task", "Aufgabe"), mkTab("practice", "Üben (PRIMM & Parsons)")],
    );
    const webNav = deriveMobileNavItems(webMerged);
    expect(webNav.map((i) => i.id)).toEqual(["primary", "task", "console", "practice"]);

    const pythonMerged = mergeInspectorTabs(
      [mkTab("stage", "Bühne"), mkTab("console", "Konsole"), mkTab("variables", "Variablen")],
      [mkTab("task", "Aufgabe"), mkTab("practice", "Üben (PRIMM & Parsons)")],
    );
    const pythonNav = deriveMobileNavItems(pythonMerged);
    expect(pythonNav.map((i) => ({ id: i.id, label: i.labelDe }))).toEqual([
      { id: "primary", label: "Editor" },
      { id: "task", label: "Aufgabe" },
      { id: "stage", label: "Bühne" },
      { id: "practice", label: "Üben" },
    ]);
  });

  it("applies container-type: inline-size to .oide-zone-c, .oide-zone-d, and .oide-pane-content without trapping fullscreen (#61)", () => {
    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");

    const zonesMatch = css.match(/\.oide-zone-c,\s*\.oide-zone-d\s*\{([^}]*)\}/);
    expect(zonesMatch).not.toBeNull();
    expect(zonesMatch![1]).toContain("container-type: inline-size;");
    expect(zonesMatch![1]).toContain("width: 100%;");

    const paneContentMatch = css.match(/\.oide-pane-content\s*\{([^}]*)\}/);
    expect(paneContentMatch).not.toBeNull();
    expect(paneContentMatch![1]).toContain("container-type: inline-size;");
    expect(paneContentMatch![1]).toContain("width: 100%;");

    // .oide-split-panes must NOT set container-type so position: fixed fullscreen never gets trapped
    const splitPanesMatch = css.match(/\.oide-split-panes\s*\{([^}]*)\}/);
    expect(splitPanesMatch).not.toBeNull();
    expect(splitPanesMatch![1]).not.toContain("container-type");
    expect(splitPanesMatch![1]).toContain("--oide-split-primary, 58%");

    // Fullscreen rules remain intact
    expect(css).toContain('.oide-shell[data-fullscreen="primary"] .oide-zone-c');
    expect(css).toContain('.oide-shell[data-fullscreen="stage"] .oide-zone-d');
  });

  it("defines @container rules, fluid clamp() spacing tokens, and reusable workspace CSS classes (#61)", () => {
    const tokensCss = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
    const workbenchCss = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");

    expect(tokensCss).toContain("--oide-space-1: clamp(");
    expect(tokensCss).toContain("--oide-pane-pad: clamp(");

    expect(workbenchCss).toContain("@container (max-width: 420px)");
    expect(workbenchCss).toContain("@container (min-width: 560px)");

    for (const className of [
      ".oide-workspace-pane",
      ".oide-console-pre",
      ".oide-status-pill",
      ".oide-status-pill--ok",
      ".oide-status-pill--error",
      ".oide-status-pill--idle",
      ".oide-card",
      ".oide-empty-state",
      ".oide-metric-grid",
    ]) {
      expect(workbenchCss, `workbench.css must define ${className}`).toContain(className);
    }
  });

  it("stabilizes registerSecondarySlot payloads via areSecondarySlotPayloadsEqual to prevent render loops (#49)", () => {
    const renderPreview = () => null;
    const renderConsole = () => null;
    const payloadA: WorkbenchSecondarySlotPayload = {
      tabs: [
        { id: "preview", labelDe: "Vorschau", keepMounted: true, render: renderPreview },
        { id: "console", labelDe: "Konsole", badgeCount: 0, render: renderConsole },
      ],
      defaultTabId: "preview",
      focusTab: { tabId: "preview", seq: 1, revealOnCompact: true },
    };
    const payloadSameShape: WorkbenchSecondarySlotPayload = {
      tabs: [
        { id: "preview", labelDe: "Vorschau", keepMounted: true, render: renderPreview },
        { id: "console", labelDe: "Konsole", badgeCount: 0, render: renderConsole },
      ],
      defaultTabId: "preview",
      focusTab: { tabId: "preview", seq: 1, revealOnCompact: true },
    };

    expect(areSecondarySlotPayloadsEqual(null, null)).toBe(true);
    expect(areSecondarySlotPayloadsEqual(payloadA, null)).toBe(false);
    expect(areSecondarySlotPayloadsEqual(payloadA, payloadSameShape)).toBe(true);

    // Must detect actual state changes (badgeCount, focusTab.seq, or updated render closure)
    expect(
      areSecondarySlotPayloadsEqual(payloadA, {
        ...payloadSameShape,
        tabs: [
          payloadSameShape.tabs[0]!,
          { ...payloadSameShape.tabs[1]!, badgeCount: 2 },
        ],
      }),
    ).toBe(false);
    expect(
      areSecondarySlotPayloadsEqual(payloadA, {
        ...payloadSameShape,
        focusTab: { tabId: "console", seq: 2, revealOnCompact: true },
      }),
    ).toBe(false);
    expect(
      areSecondarySlotPayloadsEqual(payloadA, {
        ...payloadSameShape,
        tabs: [
          payloadSameShape.tabs[0]!,
          { ...payloadSameShape.tabs[1]!, render: () => null },
        ],
      }),
    ).toBe(false);
  });

  it("hides inactive keepMounted panels with visibility: hidden instead of display: none (#49)", () => {
    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    const inactiveMatch = css.match(
      /\.oide-keep-mounted-panel\[data-inactive="true"\]\s*\{([^}]*)\}/,
    );
    expect(inactiveMatch).not.toBeNull();
    const block = inactiveMatch![1]!;
    expect(block).toContain("position: absolute;");
    expect(block).toContain("inset: 0;");
    expect(block).toContain("visibility: hidden;");
    expect(block).toContain("pointer-events: none;");
    expect(block).toContain("z-index: 0;");
    expect(block).not.toContain("display: none");
    expect(css).not.toContain(".oide-keep-mounted-panel[hidden]");
  });
});

describe("Motion tokens, reduced-motion kill-switch, brand identity & empty states (#67, #72, #73)", () => {
  it("defines motion tokens and both prefers-reduced-motion and [data-motion='reduce'] kill-switches in tokens.css (#72)", () => {
    const tokensCss = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
    expect(tokensCss).toContain("--oide-motion-instant: 80ms;");
    expect(tokensCss).toContain("--oide-motion-fast: 140ms;");
    expect(tokensCss).toContain("--oide-motion-base: 200ms;");
    expect(tokensCss).toContain("--oide-ease-standard: cubic-bezier(0.2, 0, 0, 1);");
    expect(tokensCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(tokensCss).toContain('[data-motion="reduce"]');
    // Must never leak exam-specific identifiers into shared CSS (Zone 3 embed isolation)
    expect(tokensCss.toLowerCase()).not.toContain("exam");
  });

  it("maps examMode to data-motion='reduce' and guards editable keyboard targets (#67, #72)", () => {
    expect(resolveShellMotionMode(true)).toBe("reduce");
    expect(resolveShellMotionMode(false)).toBe("normal");

    expect(isEditableKeyboardTarget(null)).toBe(false);
    expect(isEditableKeyboardTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "textarea" } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableKeyboardTarget({
        tagName: "DIV",
        closest: (sel: string) => (sel === ".cm-content" ? {} : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableKeyboardTarget({
        tagName: "BUTTON",
        closest: () => null,
      } as unknown as EventTarget),
    ).toBe(false);
  });

  it("defines per-workshop accent tokens for all 7 modules and neutralizes them in hc-light/hc-dark (#73)", () => {
    const tokensCss = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
    for (const mod of ["java", "python", "sql", "blocks", "web", "automata", "struktogramm"]) {
      expect(tokensCss).toContain(`[data-module="${mod}"]`);
      expect(tokensCss).toContain(`[data-theme="dark"][data-module="${mod}"]`);
    }
    expect(tokensCss).toContain('[data-theme="hc-light"][data-module]');
    expect(tokensCss).toContain('[data-theme="hc-dark"][data-module]');

    // Isolated themed subtrees without [data-module] must re-declare module accent aliases
    for (const themeSelector of ['[data-theme="dark"]', '[data-theme="hc-light"]', '[data-theme="hc-dark"]']) {
      const idx = tokensCss.indexOf(`${themeSelector} {`);
      expect(idx).toBeGreaterThan(-1);
      const blockEnd = tokensCss.indexOf("}", idx);
      const block = tokensCss.slice(idx, blockEnd);
      expect(block).toContain("--oide-module-accent: var(--oide-accent);");
      expect(block).toContain("--oide-module-accent-soft: var(--oide-accent-soft);");
    }
  });

  it("scopes data-collapsed-pane CSS rules inside @media (min-width: 840px) so compact viewports are never trapped (#65)", () => {
    const workbenchCss = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    const collapsedIdx = workbenchCss.indexOf('.oide-shell[data-collapsed-pane="primary"]');
    expect(collapsedIdx).toBeGreaterThan(-1);
    const preceding = workbenchCss.slice(Math.max(0, collapsedIdx - 120), collapsedIdx);
    expect(preceding).toContain("@media (min-width: 840px)");
  });

  it("renders BrandMarkIcon, SearchIcon, KeyboardIcon, ChevronLeftIcon, ChevronRightIcon as clean monochrome SVGs (#67, #73)", () => {
    for (const IconComponent of [
      BrandMarkIcon,
      SearchIcon,
      KeyboardIcon,
      ChevronLeftIcon,
      ChevronRightIcon,
    ]) {
      const vnode = IconComponent({ size: 18 });
      expect(typeof vnode.type).toBe("function");
    }
  });

  it("renders WorkshopSkeleton with role='status' and aria-busy='true' (#72)", () => {
    const vnode = WorkshopSkeleton({ labelDe: "Java-Werkstatt wird geladen…" });
    const props = vnode.props as Record<string, unknown>;
    expect(props["role"]).toBe("status");
    expect(props["aria-busy"]).toBe("true");
    expect(props["aria-label"]).toBe("Java-Werkstatt wird geladen…");
  });

  it("renders EmptyState with title, description, optional CTA, and shortcut hint (#73)", () => {
    const vnode = EmptyState({
      title: "Noch keine Ausgabe",
      description: "Starte dein Programm, um das Ergebnis hier zu sehen.",
      shortcutHint: "Strg+Enter",
      action: { labelDe: "Ausführen", variant: "primary", onClick: () => {} },
    });
    expect(vnode.type).toBe("div");
    const props = vnode.props as Record<string, unknown>;
    expect(props["class"]).toBe("oide-empty-card");
  });
});

describe("Compact status summary, mobile output memory, keyboard/short-height CSS & DiagramViewport fit (#99, #102, #103, #104, #105)", () => {
  const mkTab = (id: string, labelDe: string, badgeCount?: number): WorkbenchInspectorTab => ({
    id,
    labelDe,
    ...(badgeCount !== undefined ? { badgeCount } : {}),
    render: () => null,
  });

  it("extracts save status, conflicts, errors, and Beamer-Schutz without announcing every keystroke (#99)", () => {
    const saving = deriveCompactStatusSummary("Speichert…");
    expect(saving.severity).toBe("saving");
    expect(saving.announcement).toBe("");

    const saved = deriveCompactStatusSummary("Gespeichert");
    expect(saved.severity).toBe("ok");
    expect(saved.announcement).toBe("Gespeichert");

    const conflict = deriveCompactStatusSummary("Konflikt");
    expect(conflict.severity).toBe("error");
    expect(conflict.hasConflict).toBe(true);
    expect(conflict.announcement).toBe("Konflikt");

    const error = deriveCompactStatusSummary("Speicherfehler");
    expect(error.severity).toBe("error");
    expect(error.hasError).toBe(true);
    expect(error.announcement).toBe("Speicherfehler");

    const frozen = deriveCompactStatusSummary("Klausur eingefroren");
    expect(frozen.severity).toBe("warning");
    expect(frozen.announcement).toBe("Klausur eingefroren");

    const beamer = deriveCompactStatusSummary("Gespeichert · Beamer-Schutz");
    expect(beamer.beamerProtected).toBe(true);
    expect(beamer.announcement).toBe("Gespeichert");

    const beamerFromAction = deriveCompactStatusSummary("Bereit", [
      makeAction("beamer-opt-out", { labelDe: "Beamer-Schutz", pressed: true }),
    ]);
    expect(beamerFromAction.beamerProtected).toBe(true);
    expect(beamerFromAction.announcement).toBe("");

    // Independent Beamer-Schutz transition tracking prevents autosave oscillation (#99)
    const initial = { lastStatusAnnouncement: "", lastBeamerProtected: false };
    const toggledOn = resolveNextLiveStatusAnnouncement(initial, {
      announcement: "",
      beamerProtected: true,
    });
    expect(toggledOn.emit).toBe("Beamer-Schutz aktiv");

    const autosaveStart = resolveNextLiveStatusAnnouncement(toggledOn.nextState, {
      announcement: "",
      beamerProtected: true,
    });
    expect(autosaveStart.emit).toBeNull();

    const autosaveDone = resolveNextLiveStatusAnnouncement(autosaveStart.nextState, {
      announcement: "Gespeichert",
      beamerProtected: true,
    });
    expect(autosaveDone.emit).toBe("Gespeichert");

    const autosaveNextStart = resolveNextLiveStatusAnnouncement(autosaveDone.nextState, {
      announcement: "",
      beamerProtected: true,
    });
    expect(autosaveNextStart.emit).toBeNull();

    const toggledOff = resolveNextLiveStatusAnnouncement(autosaveNextStart.nextState, {
      announcement: "",
      beamerProtected: false,
    });
    expect(toggledOff.emit).toBe("Beamer-Schutz deaktiviert");
  });

  it("remembers the last output sub-tab on mobile nav and expands collapsed Zone D on focus requests (#102)", () => {
    expect(isOutputInspectorTabId("console")).toBe(true);
    expect(isOutputInspectorTabId("camera")).toBe(true);
    expect(isOutputInspectorTabId("tests")).toBe(true);
    expect(isOutputInspectorTabId("task")).toBe(false);
    expect(isOutputInspectorTabId("practice")).toBe(false);

    const javaTabs = [
      mkTab("stage", "Bühne"),
      mkTab("console", "Konsole"),
      mkTab("tests", "Tests", 3),
      mkTab("camera", "Zeiger-Kamera"),
      mkTab("task", "Aufgabe"),
      mkTab("practice", "Üben"),
    ];

    const navRemembered = deriveMobileNavItems(javaTabs, "camera");
    const outputItem = navRemembered.find((item) => item.isOutputGroup === true);
    expect(outputItem?.targetInspectorId).toBe("camera");

    const webTabs = [
      mkTab("preview", "Vorschau"),
      mkTab("console", "Konsole"),
      mkTab("task", "Aufgabe"),
    ];
    const webRemembered = deriveMobileNavItems(webTabs, "preview");
    expect(webRemembered.find((item) => item.isOutputGroup === true)?.targetInspectorId).toBe(
      "preview",
    );

    expect(resolveCollapsedPaneOnFocusRequest("stage")).toBe("none");
    expect(resolveCollapsedPaneOnFocusRequest("primary")).toBe("primary");
    expect(resolveCollapsedPaneOnFocusRequest("none")).toBe("none");
  });

  it("compacts chrome when virtual keyboard is open and keeps short-height panes scrollable with proper CSS cascade order (#103, #104)", () => {
    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    expect(css).toContain('.oide-shell[data-keyboard-open="true"] .oide-zone-a');
    expect(css).toContain('.oide-shell[data-keyboard-open="true"] .oide-cm6-host .cm-scroller');
    expect(css).toContain(".oide-mobile-status-banner");
    expect(css).toContain(".oide-status-pill.oide-mobile-status-chip");

    const workspacePaneIdx = css.indexOf(".oide-workspace-pane {");
    const editorSlotIdx = css.indexOf(".oide-workspace-editor-slot {");
    const mobileNavIdx = css.indexOf("@media (max-width: 839px)");
    const shortHeightIdx = css.indexOf("@media (max-height: 500px)");
    const coarseIdx = css.lastIndexOf("@media (pointer: coarse)");

    expect(shortHeightIdx).toBeGreaterThan(workspacePaneIdx);
    expect(shortHeightIdx).toBeGreaterThan(editorSlotIdx);
    expect(shortHeightIdx).toBeGreaterThan(mobileNavIdx);
    expect(shortHeightIdx).toBeLessThan(coarseIdx);
  });

  it("computes centered fit-to-content transforms with padding and guards non-finite inputs & shortcuts in DiagramViewport (#105)", () => {
    // Wide automaton (600x260) inside narrow 390x320 viewport
    const narrowFit = computeFitTransform(390, 320, { x: 0, y: 0, width: 600, height: 260 });
    expect(narrowFit.scale).toBeCloseTo(0.57, 2);
    expect(narrowFit.offsetX).toBeGreaterThanOrEqual(20);
    expect(narrowFit.offsetY).toBeGreaterThan(0);

    // Small diagram should not upscale beyond 100%
    const smallFit = computeFitTransform(800, 600, { x: 20, y: 10, width: 200, height: 150 });
    expect(smallFit.scale).toBe(1);
    expect(smallFit.offsetX).toBe(280);
    expect(smallFit.offsetY).toBe(215);

    // Zero-sized & non-finite bounds fall back safely to identity
    const identity = { scale: 1, offsetX: 0, offsetY: 0 };
    expect(computeFitTransform(0, 300, { x: 0, y: 0, width: 100, height: 100 })).toEqual(identity);
    expect(computeFitTransform(Number.NaN, 300, { x: 0, y: 0, width: 100, height: 100 })).toEqual(
      identity,
    );
    expect(
      computeFitTransform(400, 300, { x: Number.POSITIVE_INFINITY, y: 0, width: 100, height: 100 }),
    ).toEqual(identity);
    expect(
      computeFitTransform(400, 300, { x: 0, y: 0, width: 100, height: 100 }, { paddingPx: Number.NaN }),
    ).toEqual(identity);

    // Shortcut guard ignores modifier keys and editable targets
    expect(
      shouldIgnoreDiagramShortcut({ ctrlKey: true, metaKey: false, altKey: false, target: null }),
    ).toBe(true);
    expect(
      shouldIgnoreDiagramShortcut({ ctrlKey: false, metaKey: true, altKey: false, target: null }),
    ).toBe(true);
    expect(
      shouldIgnoreDiagramShortcut({ ctrlKey: false, metaKey: false, altKey: true, target: null }),
    ).toBe(true);
    expect(
      shouldIgnoreDiagramShortcut({
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: "INPUT" } as unknown as EventTarget,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreDiagramShortcut({
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: "DIV", closest: (s: string) => (s === ".cm-content" ? {} : null) } as unknown as EventTarget,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreDiagramShortcut({
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: "DIV", closest: () => null } as unknown as EventTarget,
      }),
    ).toBe(false);
  });

  it("resolves layout presets (Schreiben, Vergleichen, Debuggen) and enforces 3-pane + short-height pin-bar CSS (#119, #129)", () => {
    expect(WORKBENCH_LAYOUT_PRESETS.map((p) => p.labelDe)).toEqual([
      "Schreiben",
      "Vergleichen",
      "Debuggen",
    ]);
    expect(resolveLayoutPreset("write").splitPercent).toBe(70);
    expect(resolveLayoutPreset("compare").splitPercent).toBe(52);
    expect(resolveLayoutPreset("debug").splitPercent).toBe(48);

    const tabs: readonly WorkbenchInspectorTab[] = [
      mkTab("console", "Konsole"),
      mkTab("task", "Aufgabe"),
      mkTab("tests", "Tests"),
    ];
    expect(resolvePresetInspectorTabId("compare", tabs)).toBe("task");
    expect(resolvePresetInspectorTabId("debug", tabs)).toBe("console");
    expect(resolvePresetInspectorTabId("write", tabs)).toBe("console");

    const css = readFileSync(new URL("./styles/workbench.css", import.meta.url), "utf8");
    expect(css).toContain("@media (min-width: 1366px)");
    expect(css).toContain('.oide-shell[data-three-pane="true"] .oide-zone-b[data-open="true"]');
    expect(css).toContain('.oide-shell[data-keyboard-open="true"] .oide-task-pin-bar');
    expect(css).toContain('.oide-shell[data-collapsed-pane="primary"] .oide-zone-c .oide-layout-presets');
    expect(css).toContain('.oide-shell[data-collapsed-pane="primary"] .oide-zone-c .oide-task-pin-bar');

    const shortHeightIdx = css.indexOf("@media (max-height: 500px)");
    const coarseIdx = css.lastIndexOf("@media (pointer: coarse)");
    expect(css.slice(shortHeightIdx, coarseIdx)).toContain(".oide-task-pin-bar");
    expect(css.slice(coarseIdx)).toContain(".oide-adaptive-tabs .oide-tab,");
    expect(css.slice(coarseIdx)).toContain(".oide-adaptive-tab-more,");
    expect(css.slice(coarseIdx)).toContain(".oide-blocks-palette-btn,");
  });
});
