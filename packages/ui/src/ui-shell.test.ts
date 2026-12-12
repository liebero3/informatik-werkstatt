/// <reference types="node" />
import { readFileSync } from "node:fs";
import type { VNode } from "preact";
import { describe, expect, it } from "vitest";
import {
  BookIcon,
  BugIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CompressIcon,
  DownloadIcon,
  ExpandIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskIcon,
  HandIcon,
  HistoryIcon,
  MenuIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SettingsIcon,
  StageIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  createInitialDrawerState,
  partitionTopBarActions,
  reduceDrawerState,
  type IconProps,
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
  it("keeps at most 1 primary action plus shared-wipe inline on compact (< 840px) viewports", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary" }),
      makeAction("grade", { variant: "primary" }),
      makeAction("beamer"),
      makeAction("help"),
      makeAction("glossary"),
      makeAction("snapshot"),
      makeAction("shared-wipe", { variant: "danger", priority: "primary" }),
    ];

    const result = partitionTopBarActions(actions, true, 6);
    expect(result.inline.map((a) => a.id)).toEqual(["run", "shared-wipe"]);
    expect(result.overflow.map((a) => a.id)).toEqual([
      "grade",
      "beamer",
      "help",
      "glossary",
      "snapshot",
    ]);
  });

  it("moves all non-primary actions into overflow on compact viewports when no primary exists", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("beamer"),
      makeAction("help"),
      makeAction("glossary"),
    ];

    const result = partitionTopBarActions(actions, true, 4);
    expect(result.inline).toEqual([]);
    expect(result.overflow.map((a) => a.id)).toEqual(["beamer", "help", "glossary"]);
  });

  it("respects maxInline budget and explicit priority='overflow' on wide (>= 840px) viewports", () => {
    const actions: WorkbenchToolbarAction[] = [
      makeAction("run", { variant: "primary" }),
      makeAction("grade", { priority: "secondary" }),
      makeAction("snapshot", { priority: "secondary" }),
      makeAction("beamer", { priority: "overflow" }),
      makeAction("help", { priority: "secondary" }),
      makeAction("glossary", { priority: "secondary" }),
      makeAction("shared-wipe", { variant: "danger", priority: "primary" }),
    ];

    const result = partitionTopBarActions(actions, false, 4);
    expect(result.inline.map((a) => a.id)).toEqual([
      "run",
      "grade",
      "snapshot",
      "shared-wipe",
    ]);
    expect(result.overflow.map((a) => a.id)).toEqual(["help", "glossary", "beamer"]);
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
