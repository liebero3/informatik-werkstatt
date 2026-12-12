import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type {
  WorkbenchInspectorTab,
  WorkbenchModule,
  WorkbenchSecondarySlotPayload,
  WorkbenchToolbarAction,
} from "../module-sdk.js";
import type { EffectiveUiConfig } from "../profiles.js";
import { AdaptiveTabBar, type AdaptiveTabItem } from "./AdaptiveTabBar.js";
import {
  BookIcon,
  BrandMarkIcon,
  BugIcon,
  CameraIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CompressIcon,
  ExpandIcon,
  EyeIcon,
  FlaskIcon,
  HistoryIcon,
  MenuIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SearchIcon,
  StageIcon,
  TerminalIcon,
  TrashIcon,
} from "./Icons.js";
import { CommandPalette, type CommandPaletteItem } from "./CommandPalette.js";
import { ShortcutHelpModal } from "./ShortcutHelpModal.js";
import {
  DEFAULT_SPLIT_PERCENT,
  SplitHandle,
  clampSplitPercent,
} from "./SplitHandle.js";
import { useDialogFocusTrap } from "./focus-trap.js";

export type FullscreenSlot = "none" | "primary" | "stage";
export type CompactActiveTab = "primary" | "stage";
export type CollapsedPane = "none" | "primary" | "stage";
export type WorkbenchLayoutPreset = "write" | "compare" | "debug";

export interface LayoutPresetConfig {
  readonly id: WorkbenchLayoutPreset;
  readonly labelDe: string;
  readonly descriptionDe: string;
  readonly splitPercent: number;
  readonly collapsedPane: CollapsedPane;
  readonly preferredInspectorTabIds: readonly string[];
}

export const WORKBENCH_LAYOUT_PRESETS: readonly LayoutPresetConfig[] = [
  {
    id: "write",
    labelDe: "Schreiben",
    descriptionDe: "Großer Code-Editor, kompakte Ausgabe",
    splitPercent: 70,
    collapsedPane: "none",
    preferredInspectorTabIds: ["console", "preview", "stage"],
  },
  {
    id: "compare",
    labelDe: "Vergleichen",
    descriptionDe: "Ausgewogene 50/50-Ansicht für Aufgabe, Vorschau und Code",
    splitPercent: 52,
    collapsedPane: "none",
    preferredInspectorTabIds: ["task", "preview", "stage"],
  },
  {
    id: "debug",
    labelDe: "Debuggen",
    descriptionDe: "Mehr Platz für Konsole, Tests, Variablen und Zeitreise",
    splitPercent: 48,
    collapsedPane: "none",
    preferredInspectorTabIds: ["console", "tests", "timetravel", "camera", "variables"],
  },
];

/**
 * Returns the deterministic layout configuration for a workbench preset (#119).
 */
export function resolveLayoutPreset(preset: WorkbenchLayoutPreset): LayoutPresetConfig {
  return (
    WORKBENCH_LAYOUT_PRESETS.find((entry) => entry.id === preset) ??
    WORKBENCH_LAYOUT_PRESETS[0]!
  );
}

/**
 * Selects the best matching inspector tab for a layout preset without remounting panes (#119).
 */
export function resolvePresetInspectorTabId(
  preset: WorkbenchLayoutPreset,
  availableTabs: readonly WorkbenchInspectorTab[],
): string | null {
  const cfg = resolveLayoutPreset(preset);
  for (const preferredId of cfg.preferredInspectorTabIds) {
    if (availableTabs.some((tab) => tab.id === preferredId)) {
      return preferredId;
    }
  }
  return null;
}

export interface WorkbenchDrawerView {
  readonly id: string;
  readonly labelDe: string;
  readonly render: () => ComponentChildren;
}

/**
 * Pure reducer for collapsible split panes (#65).
 * Enforces the invariant that both Zone C and Zone D can never be collapsed simultaneously.
 */
export function reduceCollapsedPane(
  current: CollapsedPane,
  toggleTarget: "primary" | "stage",
): CollapsedPane {
  return current === toggleTarget ? "none" : toggleTarget;
}

/**
 * Expands Zone D automatically when a module emits an explicit `focusTab`
 * request (e.g. after Run, JUnit, or Debug) while Zone D is collapsed (#102).
 */
export function resolveCollapsedPaneOnFocusRequest(current: CollapsedPane): CollapsedPane {
  return current === "stage" ? "none" : current;
}

/**
 * Returns true when an inspector tab ID belongs to the output/results group
 * (i.e. anything other than `task` or `practice`, #102).
 */
export function isOutputInspectorTabId(tabId: string): boolean {
  return tabId.length > 0 && tabId !== "task" && tabId !== "practice";
}

export type CompactStatusSeverity = "idle" | "saving" | "ok" | "warning" | "error";

export interface CompactStatusSummary {
  readonly label: string;
  readonly details: readonly string[];
  readonly severity: CompactStatusSeverity;
  readonly hasConflict: boolean;
  readonly hasError: boolean;
  readonly beamerProtected: boolean;
  /** Polite screen-reader announcement for meaningful state transitions (empty for idle/saving). */
  readonly announcement: string;
}

function collectNodeText(node: ComponentChildren, out: string[]): void {
  if (node === null || node === undefined || typeof node === "boolean") {
    return;
  }
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      collectNodeText(child, out);
    }
    return;
  }
  if (typeof node === "object" && "props" in node) {
    const props = (node as { readonly props?: { readonly children?: ComponentChildren } }).props;
    if (props?.children !== undefined) {
      collectNodeText(props.children, out);
    }
  }
}

/**
 * Extracts a concise status summary from `bottomRight` and `topBarActions` so
 * compact (`< 840px`) viewports keep save status, conflicts, errors, and active
 * Beamer-Schutz accessible even when Zone E is replaced by `.oide-mobile-nav` (#99).
 */
export function deriveCompactStatusSummary(
  bottomRight: ComponentChildren,
  topBarActions?: readonly WorkbenchToolbarAction[],
): CompactStatusSummary {
  const chunks: string[] = [];
  collectNodeText(bottomRight, chunks);
  const joined = chunks.join(" ").replace(/\s+/g, " ").trim();
  const rawParts = joined
    .split("·")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  let beamerProtected = rawParts.some((part) => part.toLowerCase().includes("beamer-schutz"));
  if (!beamerProtected && topBarActions !== undefined) {
    beamerProtected = topBarActions.some(
      (action) =>
        action.pressed === true &&
        (action.id.toLowerCase().includes("beamer") ||
          action.labelDe.toLowerCase().includes("beamer")),
    );
  }

  const nonBeamerParts = rawParts.filter(
    (part) => !part.toLowerCase().includes("beamer-schutz"),
  );
  const primary = nonBeamerParts[0] ?? "";
  const lower = primary.toLowerCase();

  let severity: CompactStatusSeverity = "idle";
  let hasConflict = false;
  let hasError = false;
  let announcement = "";

  if (lower.includes("konflikt")) {
    severity = "error";
    hasConflict = true;
    announcement = primary;
  } else if (lower.includes("fehler") || lower.includes("offline")) {
    severity = "error";
    hasError = true;
    announcement = primary;
  } else if (lower.includes("eingefroren") || lower.includes("gesperrt")) {
    severity = "warning";
    announcement = primary;
  } else if (lower.includes("gespeichert")) {
    severity = "ok";
    announcement = primary;
  } else if (lower.includes("speichert")) {
    severity = "saving";
    // Do not announce every keystroke/autosave start.
    announcement = "";
  }

  return {
    label: primary.length > 0 ? primary : beamerProtected ? "Beamer-Schutz" : "",
    details: rawParts,
    severity,
    hasConflict,
    hasError,
    beamerProtected,
    announcement,
  };
}

export interface LiveStatusTrackerState {
  readonly lastStatusAnnouncement: string;
  readonly lastBeamerProtected: boolean;
}

/**
 * Computes the next polite screen-reader announcement without oscillating
 * between save status and Beamer-Schutz on every autosave cycle (#99).
 * Beamer-Schutz is only announced when `beamerProtected` actually toggles.
 */
export function resolveNextLiveStatusAnnouncement(
  prev: LiveStatusTrackerState,
  summary: Pick<CompactStatusSummary, "announcement" | "beamerProtected">,
): { readonly nextState: LiveStatusTrackerState; readonly emit: string | null } {
  const parts: string[] = [];

  if (summary.beamerProtected !== prev.lastBeamerProtected) {
    parts.push(summary.beamerProtected ? "Beamer-Schutz aktiv" : "Beamer-Schutz deaktiviert");
  }

  let nextStatusAnnouncement = prev.lastStatusAnnouncement;
  if (summary.announcement.length > 0) {
    if (summary.announcement !== prev.lastStatusAnnouncement) {
      parts.push(summary.announcement);
      nextStatusAnnouncement = summary.announcement;
    }
  } else {
    nextStatusAnnouncement = "";
  }

  return {
    nextState: {
      lastStatusAnnouncement: nextStatusAnnouncement,
      lastBeamerProtected: summary.beamerProtected,
    },
    emit: parts.length > 0 ? parts.join(". ") : null,
  };
}

/**
 * Maps `config.examMode` to the generic DOM attribute value `data-motion` (#72).
 * Uses a generic attribute name so Zone 3 embed CSS stays free of exam-specific identifiers.
 */
export function resolveShellMotionMode(examMode: boolean): "reduce" | "normal" {
  return examMode ? "reduce" : "normal";
}

/**
 * Returns true when the keyboard event target is a text input, select, contentEditable
 * surface, or CodeMirror editor (`.cm-content`), so bare shortcuts like `?` never fire while typing.
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const el = target as {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
    readonly closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  if (typeof el.closest === "function" && el.closest(".cm-content") !== null) {
    return true;
  }
  return false;
}

export interface DrawerState {
  readonly open: boolean;
  readonly pinned: boolean;
}

export type DrawerAction =
  | { readonly type: "toggle" }
  | { readonly type: "open" }
  | { readonly type: "close" }
  | { readonly type: "toggle_pin" };

/**
 * Computes a consistent initial drawer state so the TopBar toggle and CSS layout
 * never disagree (e.g. pinned on `>= 1280px` starts visibly open).
 */
export function createInitialDrawerState(
  hasDrawerContent: boolean,
  pinnableDrawer: boolean,
  isWideDesktop: boolean,
): DrawerState {
  return {
    open: hasDrawerContent && pinnableDrawer && isWideDesktop,
    pinned: pinnableDrawer,
  };
}

/**
 * Pure state transitions for Zone B drawer open/close and pinned/overlay layout mode.
 *
 * - `close` and `toggle` always open/close the drawer even when pinned.
 * - `toggle_pin` switches between docked push-content mode (`pinned: true`) and
 *   floating overlay mode (`pinned: false`) without trapping the user.
 */
export function reduceDrawerState(
  state: DrawerState,
  action: DrawerAction,
  canPin: boolean,
): DrawerState {
  switch (action.type) {
    case "toggle":
      return { ...state, open: !state.open };
    case "open":
      return { ...state, open: true };
    case "close":
      return { ...state, open: false };
    case "toggle_pin":
      if (!canPin) {
        return { open: state.open, pinned: false };
      }
      if (state.pinned) {
        return { open: state.open, pinned: false };
      }
      return { open: true, pinned: true };
  }
}

export interface PartitionedTopBarActions {
  readonly inline: readonly WorkbenchToolbarAction[];
  readonly overflow: readonly WorkbenchToolbarAction[];
}

export interface MobileNavItem {
  readonly id: string;
  readonly labelDe: string;
  readonly targetCompactTab: CompactActiveTab;
  readonly targetInspectorId?: string;
  readonly badgeCount?: number;
  /** True for the output/results slot representing all non-task, non-practice sub-tabs (#102). */
  readonly isOutputGroup?: boolean;
}

/**
 * Derives thumb-friendly bottom navigation targets for compact (`< 840px`) viewports
 * so Zone C (Editor) and Zone D (`Aufgabe`, `Ausgabe`/`Bühne`, `Üben`) are always reachable.
 * When `lastOutputTabId` is supplied and matches an available output tab, the output
 * button returns to that exact sub-tab instead of resetting to a default (#102).
 */
export function deriveMobileNavItems(
  inspectorTabs: readonly WorkbenchInspectorTab[],
  lastOutputTabId?: string,
): readonly MobileNavItem[] {
  const items: MobileNavItem[] = [
    {
      id: "primary",
      labelDe: "Editor",
      targetCompactTab: "primary",
    },
  ];

  const taskTab = inspectorTabs.find((tab) => tab.id === "task");
  const stageTab = inspectorTabs.find((tab) => tab.id === "stage");
  const consoleTab = inspectorTabs.find((tab) => tab.id === "console");
  const practiceTab = inspectorTabs.find((tab) => tab.id === "practice");

  if (taskTab !== undefined) {
    items.push({
      id: "task",
      labelDe: "Aufgabe",
      targetCompactTab: "stage",
      targetInspectorId: taskTab.id,
      ...(taskTab.badgeCount !== undefined ? { badgeCount: taskTab.badgeCount } : {}),
    });
  }

  const rememberedOutputTab =
    lastOutputTabId !== undefined && isOutputInspectorTabId(lastOutputTabId)
      ? inspectorTabs.find((tab) => tab.id === lastOutputTabId)
      : undefined;

  const defaultOutputTab =
    stageTab ??
    consoleTab ??
    inspectorTabs.find((tab) => isOutputInspectorTabId(tab.id));

  const outputTab = rememberedOutputTab ?? defaultOutputTab;

  if (outputTab !== undefined) {
    const outputBadgeCount =
      outputTab.badgeCount ??
      inspectorTabs.find((tab) => isOutputInspectorTabId(tab.id) && (tab.badgeCount ?? 0) > 0)
        ?.badgeCount;
    items.push({
      id: defaultOutputTab?.id ?? outputTab.id,
      labelDe: (defaultOutputTab?.id ?? outputTab.id) === "stage" ? "Bühne" : "Ausgabe",
      targetCompactTab: "stage",
      targetInspectorId: outputTab.id,
      isOutputGroup: true,
      ...(outputBadgeCount !== undefined ? { badgeCount: outputBadgeCount } : {}),
    });
  } else if (taskTab === undefined && practiceTab === undefined) {
    items.push({
      id: "stage",
      labelDe: "Aufgabe / Ausgabe",
      targetCompactTab: "stage",
      isOutputGroup: true,
    });
  }

  if (practiceTab !== undefined) {
    items.push({
      id: "practice",
      labelDe: "Üben",
      targetCompactTab: "stage",
      targetInspectorId: practiceTab.id,
      ...(practiceTab.badgeCount !== undefined ? { badgeCount: practiceTab.badgeCount } : {}),
    });
  }

  return items;
}

/**
 * Pure helper that partitions TopBar actions into inline buttons and `⋯` overflow menu items.
 *
 * - `shared-wipe` ("iPad leeren") is ALWAYS placed in `overflow` (never inline) to prevent
 *   accidental one-tap session wipes (#51).
 * - On compact viewports (`< 840px`): keeps at most 1 primary action (`variant === "primary"`)
 *   plus `help-hand` (so students can always raise their hand) inline within `maxInline`,
 *   moving all other actions into `overflow`.
 * - On wide viewports (`>= 840px`): keeps up to `maxInline` non-overflow actions inline
 *   (prioritizing primary actions), moving explicit `priority === "overflow"`, `shared-wipe`,
 *   and excess actions into `overflow`.
 */
export function partitionTopBarActions(
  actions: readonly WorkbenchToolbarAction[],
  isCompact: boolean,
  maxInline: number,
): PartitionedTopBarActions {
  const limit = Math.max(0, Math.floor(maxInline));
  const inline: WorkbenchToolbarAction[] = [];
  const overflow: WorkbenchToolbarAction[] = [];
  const trailingDangerOverflow: WorkbenchToolbarAction[] = [];

  if (isCompact) {
    let primaryPicked = false;
    for (const action of actions) {
      if (action.id === "shared-wipe") {
        trailingDangerOverflow.push(action);
        continue;
      }
      if (action.priority === "overflow") {
        overflow.push(action);
        continue;
      }
      if (!primaryPicked && action.variant === "primary" && inline.length < limit) {
        inline.push(action);
        primaryPicked = true;
        continue;
      }
      if (action.id === "help-hand" && inline.length < limit) {
        inline.push(action);
        continue;
      }
      overflow.push(action);
    }
    return { inline, overflow: [...overflow, ...trailingDangerOverflow] };
  }

  const candidates: WorkbenchToolbarAction[] = [];
  const forcedOverflow: WorkbenchToolbarAction[] = [];
  for (const action of actions) {
    if (action.id === "shared-wipe") {
      trailingDangerOverflow.push(action);
    } else if (action.priority === "overflow") {
      forcedOverflow.push(action);
    } else {
      candidates.push(action);
    }
  }

  if (candidates.length <= limit) {
    return {
      inline: candidates,
      overflow: [...forcedOverflow, ...trailingDangerOverflow],
    };
  }

  // Pick high-priority actions first without exceeding `limit`, preserving original order.
  const selectedIndices = new Set<number>();
  for (let i = 0; i < candidates.length && selectedIndices.size < limit; i++) {
    const action = candidates[i]!;
    if (action.variant === "primary" || action.priority === "primary") {
      selectedIndices.add(i);
    }
  }
  for (let i = 0; i < candidates.length && selectedIndices.size < limit; i++) {
    if (!selectedIndices.has(i)) {
      selectedIndices.add(i);
    }
  }

  for (let i = 0; i < candidates.length; i++) {
    if (selectedIndices.has(i)) {
      inline.push(candidates[i]!);
    } else {
      overflow.push(candidates[i]!);
    }
  }
  for (const action of forcedOverflow) {
    overflow.push(action);
  }
  for (const action of trailingDangerOverflow) {
    overflow.push(action);
  }

  return { inline, overflow };
}

export interface WorkbenchShellProps {
  readonly config: EffectiveUiConfig;
  readonly theme: ThemeId;
  readonly module: WorkbenchModule;
  readonly activeFilePath?: string;
  readonly topBarActions?: readonly WorkbenchToolbarAction[];
  readonly overflowMenuFooter?: ComponentChildren;
  readonly hideCompactTabs?: boolean;
  readonly isKeyboardOpen?: boolean;
  readonly drawerContent?: ComponentChildren;
  readonly bottomLeft?: ComponentChildren;
  readonly bottomRight?: ComponentChildren;
  readonly topBanner?: ComponentChildren;
  readonly onBugReportClick?: () => void;
  readonly onSharedWipeClick?: () => void;
  /** Optional command palette entries wired to global `Strg+K` / `⌘K` (#67). */
  readonly commands?: readonly CommandPaletteItem[];
  /** Initial Zone C primary split ratio percentage (default 58, #65). */
  readonly initialSplitRatio?: number;
  /** Called whenever the user resizes or resets the split ratio (persisted by parent / RAM only, #65). */
  readonly onSplitRatioChange?: (ratio: number) => void;
  /** Whether to display the clean-room geometric brand mark in the TopBar (default true, #73). */
  readonly showBrandMark?: boolean;
  /** Optional active layout preset ("write" | "compare" | "debug", #119). */
  readonly layoutPreset?: WorkbenchLayoutPreset;
  /** Called when the user switches layout presets ("Schreiben", "Vergleichen", "Debuggen", #119). */
  readonly onLayoutPresetChange?: (preset: WorkbenchLayoutPreset) => void;
  /** Shows the compact layout preset selector in desktop headers (#119). */
  readonly showLayoutPresets?: boolean;
  /** Optional custom heading for Zone B sidebar (defaults to "Aufgabe & Dateien", #119). */
  readonly drawerTitleDe?: string;
  /** Optional switchable views inside Zone B (e.g. task content vs. project files, #119). */
  readonly drawerViews?: readonly WorkbenchDrawerView[];
  readonly activeDrawerViewId?: string;
  readonly onDrawerViewChange?: (viewId: string) => void;
  /** Optional pinned task-step bar rendered inside Zone C above the primary workspace (#119). */
  readonly pinnedTaskBar?: ComponentChildren;
  /** Optional directly visible search entry button in TopBar (works without keyboard, #120). */
  readonly onOpenSearch?: () => void;
  /** Optional callback for opening the command palette from the visible TopBar trigger (#120). */
  readonly onOpenCommandPalette?: () => void;
  /** Custom label for the visible TopBar search button (defaults to "Suchen", #120). */
  readonly searchButtonLabelDe?: string;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(query);
    const handleChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches);
    };
    setMatches(mq.matches);
    mq.addEventListener("change", handleChange);
    return () => {
      mq.removeEventListener("change", handleChange);
    };
  }, [query]);

  return matches;
}

function useCompactViewport(): boolean {
  return useMediaQuery("(max-width: 839px)");
}

function useWideDesktopViewport(): boolean {
  return useMediaQuery("(min-width: 1280px)");
}

function useThreePaneDesktopViewport(): boolean {
  return useMediaQuery("(min-width: 1366px)");
}

const VIRTUAL_KEYBOARD_DROP_PX = 150;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.05;

/**
 * Pure helper detecting an open virtual keyboard from `visualViewport` metrics.
 * Guards against iOS pinch-zoom (`scale > 1.05`) so zooming never falsely hides `.oide-mobile-nav`.
 */
export function isVirtualKeyboardHeightDrop(
  innerHeight: number,
  viewportHeight: number,
  scale = 1,
): boolean {
  if (typeof scale === "number" && scale > PINCH_ZOOM_SCALE_THRESHOLD) {
    return false;
  }
  return innerHeight - viewportHeight > VIRTUAL_KEYBOARD_DROP_PX;
}

/**
 * Detects an open virtual keyboard via `visualViewport` height drop (> 150px)
 * so `.oide-mobile-nav` hides automatically and never obscures typed code on iOS/iPadOS.
 */
function useVirtualKeyboardDetected(): boolean {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || window.visualViewport === null || window.visualViewport === undefined) {
      return;
    }
    const vv = window.visualViewport;
    const check = () => {
      setOpen(isVirtualKeyboardHeightDrop(window.innerHeight, vv.height, vv.scale));
    };
    check();
    vv.addEventListener("resize", check, { passive: true });
    window.addEventListener("resize", check, { passive: true });
    return () => {
      vv.removeEventListener("resize", check);
      window.removeEventListener("resize", check);
    };
  }, []);

  return open;
}

/**
 * Structural equality check for `WorkbenchSecondarySlotPayload` so identical
 * registrations bail out without scheduling redundant Preact re-renders.
 */
export function areSecondarySlotPayloadsEqual(
  a: WorkbenchSecondarySlotPayload | null,
  b: WorkbenchSecondarySlotPayload | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  if (a.defaultTabId !== b.defaultTabId) {
    return false;
  }
  if (
    a.focusTab?.tabId !== b.focusTab?.tabId ||
    a.focusTab?.seq !== b.focusTab?.seq ||
    a.focusTab?.revealOnCompact !== b.focusTab?.revealOnCompact
  ) {
    return false;
  }
  if (a.tabs.length !== b.tabs.length) {
    return false;
  }
  for (let i = 0; i < a.tabs.length; i++) {
    const tabA = a.tabs[i]!;
    const tabB = b.tabs[i]!;
    if (
      tabA.id !== tabB.id ||
      tabA.labelDe !== tabB.labelDe ||
      tabA.shortLabelDe !== tabB.shortLabelDe ||
      tabA.badgeCount !== tabB.badgeCount ||
      tabA.keepMounted !== tabB.keepMounted ||
      tabA.render !== tabB.render
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Merges secondary tabs projected by a split-slot workspace module with the
 * shell-level inspector tabs (e.g. `Aufgabe`, `Üben`), deduplicating by `id`
 * so module-provided tabs always take precedence and appear first.
 */
export function mergeInspectorTabs(
  secondaryTabs: readonly WorkbenchInspectorTab[] | undefined,
  moduleTabs: readonly WorkbenchInspectorTab[],
): readonly WorkbenchInspectorTab[] {
  if (secondaryTabs === undefined || secondaryTabs.length === 0) {
    return moduleTabs;
  }
  const seen = new Set<string>();
  const merged: WorkbenchInspectorTab[] = [];
  for (const tab of secondaryTabs) {
    if (!seen.has(tab.id)) {
      seen.add(tab.id);
      merged.push(tab);
    }
  }
  for (const tab of moduleTabs) {
    if (!seen.has(tab.id)) {
      seen.add(tab.id);
      merged.push(tab);
    }
  }
  return merged;
}

function getInspectorTabIcon(tab: WorkbenchInspectorTab): ComponentChildren {
  if (tab.icon !== undefined) {
    return tab.icon;
  }
  switch (tab.id) {
    case "task":
      return <BookIcon size={14} />;
    case "console":
      return <TerminalIcon size={14} />;
    case "stage":
      return <StageIcon size={14} />;
    case "practice":
    case "tests":
      return <FlaskIcon size={14} />;
    case "timetravel":
      return <HistoryIcon size={14} />;
    case "camera":
      return <CameraIcon size={14} />;
    case "preview":
      return <EyeIcon size={14} />;
    default:
      return undefined;
  }
}

function getInspectorTabShortLabel(tab: WorkbenchInspectorTab): string | undefined {
  if (tab.shortLabelDe !== undefined && tab.shortLabelDe.length > 0) {
    return tab.shortLabelDe;
  }
  if (tab.id === "practice" && tab.labelDe.length > 10) {
    return "Üben";
  }
  if (tab.id === "stage" && tab.labelDe.length > 10) {
    return "Bühne";
  }
  if (tab.id === "camera" && tab.labelDe.length > 10) {
    return "Kamera";
  }
  return undefined;
}

function getMobileNavIcon(id: string): ComponentChildren {
  switch (id) {
    case "primary":
      return <PlayIcon size={16} />;
    case "task":
      return <BookIcon size={16} />;
    case "stage":
      return <StageIcon size={16} />;
    case "practice":
      return <FlaskIcon size={16} />;
    default:
      return <TerminalIcon size={16} />;
  }
}

/**
 * Unified 5-Zone Workbench Shell (Zone A TopBar, Zone B Left Rail/Drawer,
 * Zone C PrimaryWorkspace, Zone D Stage & Inspector, Zone E BottomTray).
 *
 * Guarantees:
 * - Zero DOM reparenting on fullscreen (`data-fullscreen="stage" | "primary"` via CSS `position: fixed`).
 * - Strict TopBar item budget enforcement per `EffectiveUiConfig.topBarMaxItems` with responsive `⋯` OverflowMenu.
 * - Compact `< 840px` tab switching via CSS `visibility: hidden; pointer-events: none` (never `display: none`).
 * - Pointer-capture `<SplitHandle>` with `data-dragging="true"` iframe shield.
 */
export function WorkbenchShell({
  config,
  theme,
  module,
  activeFilePath = "Main.java",
  topBarActions,
  overflowMenuFooter,
  hideCompactTabs = false,
  isKeyboardOpen = false,
  drawerContent,
  bottomLeft,
  bottomRight,
  topBanner,
  onBugReportClick,
  onSharedWipeClick,
  commands,
  initialSplitRatio,
  onSplitRatioChange,
  showBrandMark = true,
  layoutPreset,
  onLayoutPresetChange,
  showLayoutPresets = false,
  drawerTitleDe = "Aufgabe & Dateien",
  drawerViews,
  activeDrawerViewId,
  onDrawerViewChange,
  pinnedTaskBar,
  onOpenSearch,
  onOpenCommandPalette,
  searchButtonLabelDe = "Suchen",
}: WorkbenchShellProps) {
  const hasDrawerViews = drawerViews !== undefined && drawerViews.length > 0;
  const hasDrawer = drawerContent !== undefined || hasDrawerViews;
  const isCompact = useCompactViewport();
  const isWideDesktop = useWideDesktopViewport();
  const isThreePaneDesktop = useThreePaneDesktopViewport();
  const detectedKeyboardOpen = useVirtualKeyboardDetected();
  const keyboardOpen = isKeyboardOpen || detectedKeyboardOpen;
  const [drawerState, setDrawerState] = useState<DrawerState>(() =>
    createInitialDrawerState(hasDrawer, config.pinnableDrawer, isWideDesktop),
  );
  const [internalLayoutPreset, setInternalLayoutPreset] = useState<WorkbenchLayoutPreset>(
    layoutPreset ?? "compare",
  );
  const [internalDrawerViewId, setInternalDrawerViewId] = useState<string>(
    activeDrawerViewId ?? drawerViews?.[0]?.id ?? "",
  );
  const effectiveLayoutPreset = layoutPreset ?? internalLayoutPreset;
  const effectiveDrawerViewId = activeDrawerViewId ?? internalDrawerViewId;
  const [splitPercent, setSplitPercent] = useState<number>(() =>
    clampSplitPercent(initialSplitRatio ?? DEFAULT_SPLIT_PERCENT, 25, 75),
  );
  const [collapsedPane, setCollapsedPane] = useState<CollapsedPane>("none");
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [fullscreen, setFullscreen] = useState<FullscreenSlot>("none");
  const [compactTab, setCompactTab] = useState<CompactActiveTab>("primary");
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [wipeConfirmOpen, setWipeConfirmOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Pure RAM MRU command IDs (0 bytes localStorage — sharedDevice safe)
  const [recentCommandIds, setRecentCommandIds] = useState<readonly string[]>([]);
  const [secondarySlotState, setSecondarySlotState] = useState<{
    readonly moduleId: string;
    readonly payload: WorkbenchSecondarySlotPayload;
  } | null>(null);
  const [activeInspectorId, setActiveInspectorId] = useState<string>(
    module.InspectorTabs[0]?.id ?? "",
  );
  const slotInitializedModuleRef = useRef<string | null>(null);
  const lastHandledFocusSeqRef = useRef<number>(0);
  const lastOutputTabIdRef = useRef<string | null>(null);
  const lastOutputTabByModuleRef = useRef<Map<string, string>>(new Map());
  const [liveStatusAnnouncement, setLiveStatusAnnouncement] = useState<string>("");
  const liveStatusTrackerRef = useRef<LiveStatusTrackerState | null>(null);
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wipeDialogRef = useRef<HTMLDivElement | null>(null);
  const wipeCancelRef = useRef<HTMLButtonElement | null>(null);

  const registerSecondarySlot = useCallback(
    (payload: WorkbenchSecondarySlotPayload | null) => {
      setSecondarySlotState((prev) => {
        if (payload === null) {
          return prev === null ? prev : null;
        }
        if (
          prev !== null &&
          prev.moduleId === module.id &&
          areSecondarySlotPayloadsEqual(prev.payload, payload)
        ) {
          return prev;
        }
        return { moduleId: module.id, payload };
      });
    },
    [module.id],
  );

  const effectiveSecondarySlot =
    secondarySlotState !== null && secondarySlotState.moduleId === module.id
      ? secondarySlotState.payload
      : null;

  const mergedInspectorTabs = useMemo(
    () => mergeInspectorTabs(effectiveSecondarySlot?.tabs, module.InspectorTabs),
    [effectiveSecondarySlot?.tabs, module.InspectorTabs],
  );

  const selectInspectorTab = useCallback(
    (tabId: string) => {
      setActiveInspectorId(tabId);
      if (isOutputInspectorTabId(tabId)) {
        lastOutputTabIdRef.current = tabId;
        lastOutputTabByModuleRef.current.set(module.id, tabId);
      }
    },
    [module.id],
  );

  // Reset slot focus tracking whenever the active module switches, restoring per-workshop output tab memory (#102).
  useEffect(() => {
    slotInitializedModuleRef.current = null;
    lastHandledFocusSeqRef.current = 0;
    const remembered = lastOutputTabByModuleRef.current.get(module.id) ?? null;
    lastOutputTabIdRef.current = remembered;
    const fallbackId = module.InspectorTabs[0]?.id ?? "";
    setActiveInspectorId(remembered ?? fallbackId);
  }, [module.id]);

  // Select the module's default secondary tab when its split-slot first registers.
  useEffect(() => {
    if (effectiveSecondarySlot === null) {
      return;
    }
    if (slotInitializedModuleRef.current !== module.id) {
      slotInitializedModuleRef.current = module.id;
      const remembered = lastOutputTabByModuleRef.current.get(module.id);
      const hasRemembered =
        remembered !== undefined &&
        effectiveSecondarySlot.tabs.some((tab) => tab.id === remembered);
      const preferred = hasRemembered
        ? remembered
        : (effectiveSecondarySlot.defaultTabId ?? effectiveSecondarySlot.tabs[0]?.id);
      if (preferred !== undefined) {
        setActiveInspectorId(preferred);
        if (isOutputInspectorTabId(preferred)) {
          lastOutputTabIdRef.current = preferred;
          lastOutputTabByModuleRef.current.set(module.id, preferred);
        }
      }
    }
  }, [effectiveSecondarySlot, module.id]);

  // Honor explicit focus requests (e.g. after Run, JUnit, Debug) without overriding manual tab clicks (#102).
  useEffect(() => {
    const req = effectiveSecondarySlot?.focusTab;
    if (req === undefined || req.seq <= lastHandledFocusSeqRef.current) {
      return;
    }
    lastHandledFocusSeqRef.current = req.seq;
    setActiveInspectorId(req.tabId);
    if (isOutputInspectorTabId(req.tabId)) {
      lastOutputTabIdRef.current = req.tabId;
      lastOutputTabByModuleRef.current.set(module.id, req.tabId);
    }
    if (isCompact && req.revealOnCompact !== false) {
      setCompactTab("stage");
    }
    setCollapsedPane((prev) => resolveCollapsedPaneOnFocusRequest(prev));
  }, [effectiveSecondarySlot?.focusTab, isCompact, module.id]);

  const canPinDrawer = (config.pinnableDrawer && isWideDesktop) || isThreePaneDesktop;
  const effectiveDrawerPinned = canPinDrawer && drawerState.pinned;
  const drawerOpen = hasDrawer && drawerState.open;
  const effectiveCollapsedPane: CollapsedPane = isCompact ? "none" : collapsedPane;
  const shellMotionMode = resolveShellMotionMode(config.examMode);
  const isThreePaneActive = isThreePaneDesktop && effectiveDrawerPinned && drawerOpen;

  // Reset collapsed pane when entering compact (< 840px) viewport so rotating an iPad never hides a pane (#65).
  useEffect(() => {
    if (isCompact && collapsedPane !== "none") {
      setCollapsedPane("none");
    }
  }, [isCompact, collapsedPane]);

  const toggleFullscreen = useCallback((slot: "primary" | "stage") => {
    setFullscreen((prev) => (prev === slot ? "none" : slot));
  }, []);

  const handleSplitChange = useCallback(
    (nextRatio: number) => {
      const clamped = Math.round(clampSplitPercent(nextRatio, 25, 75));
      setSplitPercent(clamped);
      if (collapsedPane !== "none") {
        setCollapsedPane("none");
      }
      onSplitRatioChange?.(clamped);
    },
    [collapsedPane, onSplitRatioChange],
  );

  // Sync splitPercent when parent switches module-specific initialSplitRatio (#65).
  useEffect(() => {
    if (initialSplitRatio !== undefined) {
      setSplitPercent(Math.round(clampSplitPercent(initialSplitRatio, 25, 75)));
    }
  }, [initialSplitRatio]);

  // Apply layout preset ("Schreiben", "Vergleichen", "Debuggen") without remounting Zone C or Zone D (#119).
  const applyLayoutPreset = useCallback(
    (preset: WorkbenchLayoutPreset) => {
      const cfg = resolveLayoutPreset(preset);
      setInternalLayoutPreset(preset);
      setSplitPercent(cfg.splitPercent);
      setCollapsedPane(cfg.collapsedPane);
      onSplitRatioChange?.(cfg.splitPercent);
      const preferredTab = resolvePresetInspectorTabId(preset, mergedInspectorTabs);
      if (preferredTab !== null) {
        selectInspectorTab(preferredTab);
      }
      onLayoutPresetChange?.(preset);
    },
    [mergedInspectorTabs, onLayoutPresetChange, onSplitRatioChange, selectInspectorTab],
  );

  // Sync controlled layoutPreset changes from parent without remounting editors.
  useEffect(() => {
    if (layoutPreset === undefined) {
      return;
    }
    const cfg = resolveLayoutPreset(layoutPreset);
    setInternalLayoutPreset(layoutPreset);
    setSplitPercent(cfg.splitPercent);
    setCollapsedPane(cfg.collapsedPane);
  }, [layoutPreset]);

  // Global keyboard shortcuts: Mod+K for Command Palette, `?` for Shortcut Help, Escape for Fullscreen (#65, #67).
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        if (commands !== undefined && commands.length > 0) {
          event.preventDefault();
          setShortcutsOpen(false);
          setPaletteOpen((prev) => !prev);
        }
        return;
      }
      if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !paletteOpen &&
        !wipeConfirmOpen &&
        !isEditableKeyboardTarget(event.target)
      ) {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        fullscreen !== "none" &&
        !paletteOpen &&
        !shortcutsOpen &&
        !wipeConfirmOpen &&
        !overflowOpen
      ) {
        setFullscreen("none");
      }
    };
    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [commands, fullscreen, overflowOpen, paletteOpen, shortcutsOpen, wipeConfirmOpen]);

  const wrappedPaletteCommands = useMemo<readonly CommandPaletteItem[]>(() => {
    if (commands === undefined || commands.length === 0) {
      return [];
    }
    return commands.map((cmd) => ({
      ...cmd,
      onSelect: () => {
        setRecentCommandIds((prev) => [
          cmd.id,
          ...prev.filter((id) => id !== cmd.id),
        ].slice(0, 10));
        cmd.onSelect();
      },
    }));
  }, [commands]);

  // Close non-pinned overlay drawer on Escape and restore focus to the TopBar trigger.
  useEffect(() => {
    if (!drawerOpen || effectiveDrawerPinned || typeof document === "undefined") {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDrawerState((prev) => reduceDrawerState(prev, { type: "close" }, canPinDrawer));
        drawerTriggerRef.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [canPinDrawer, drawerOpen, effectiveDrawerPinned]);

  // Close overflow menu on Escape (restoring focus to trigger) or outside pointerdown.
  useEffect(() => {
    if (!overflowOpen || typeof document === "undefined") {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOverflowOpen(false);
        overflowTriggerRef.current?.focus();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const anchor = menuAnchorRef.current;
      if (anchor !== null && event.target instanceof Node && !anchor.contains(event.target)) {
        setOverflowOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [overflowOpen]);

  // Trap keyboard focus inside shared-wipe confirmation modal, handle Escape, and restore focus (#113).
  useDialogFocusTrap(wipeConfirmOpen && onSharedWipeClick !== undefined, wipeDialogRef, {
    initialFocusRef: wipeCancelRef,
    restoreFocusRef: overflowTriggerRef,
    onEscape: () => setWipeConfirmOpen(false),
  });

  // Assemble right-side TopBar actions (drawer toggle lives cleanly in the left group).
  const rightActions: WorkbenchToolbarAction[] = [];
  if (module.toolbarActions !== undefined) {
    for (const action of module.toolbarActions) {
      rightActions.push(action);
    }
  }
  if (topBarActions !== undefined) {
    for (const action of topBarActions) {
      rightActions.push(action);
    }
  }
  if (config.showSharedWipeButton && onSharedWipeClick !== undefined) {
    rightActions.push({
      id: "shared-wipe",
      labelDe: "iPad leeren",
      icon: <TrashIcon size={15} />,
      variant: "danger",
      priority: "overflow",
      onClick: () => setWipeConfirmOpen(true),
    });
  }

  const compactStatus = useMemo(
    () => deriveCompactStatusSummary(bottomRight, rightActions),
    [bottomRight, topBarActions, module.toolbarActions],
  );

  // Announce meaningful status and Beamer-Schutz transitions independently without autosave oscillation (#99).
  useEffect(() => {
    if (liveStatusTrackerRef.current === null) {
      liveStatusTrackerRef.current = {
        lastStatusAnnouncement: compactStatus.announcement,
        lastBeamerProtected: compactStatus.beamerProtected,
      };
      if (compactStatus.announcement.length > 0) {
        setLiveStatusAnnouncement(compactStatus.announcement);
      }
      return;
    }
    const { nextState, emit } = resolveNextLiveStatusAnnouncement(
      liveStatusTrackerRef.current,
      compactStatus,
    );
    liveStatusTrackerRef.current = nextState;
    if (emit !== null) {
      setLiveStatusAnnouncement(emit);
    }
  }, [compactStatus.announcement, compactStatus.beamerProtected]);

  // Reserve 1 slot for the title/drawer identity, enforce topBarMaxItems ceiling.
  const maxInlineButtons = Math.max(1, config.topBarMaxItems - 1);
  const { inline: inlineActions, overflow: overflowActions } = partitionTopBarActions(
    rightActions,
    isCompact,
    maxInlineButtons,
  );
  const hasOverflowFooter = overflowMenuFooter !== undefined && overflowMenuFooter !== null;
  const hasCompactBugAction = isCompact && config.showBugButton && onBugReportClick !== undefined;
  const hasCompactStatusInMenu =
    isCompact &&
    !hideCompactTabs &&
    (compactStatus.label.length > 0 || compactStatus.beamerProtected || bottomLeft !== undefined);
  const showOverflowTrigger =
    overflowActions.length > 0 || hasOverflowFooter || hasCompactBugAction || hasCompactStatusInMenu;

  // Auto-close overflow menu when viewport resize removes the trigger.
  useEffect(() => {
    if (!showOverflowTrigger && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [showOverflowTrigger, overflowOpen]);

  const activeInspector =
    mergedInspectorTabs.find((tab) => tab.id === activeInspectorId) ??
    mergedInspectorTabs[0];

  const RARE_SYMBOL_TAB_IDS = useMemo(
    () => new Set(["timetravel", "camera", "tests", "practice", "variables"]),
    [],
  );

  const adaptiveInspectorTabs: readonly AdaptiveTabItem[] = useMemo(
    () =>
      mergedInspectorTabs.map((tab) => {
        const icon = getInspectorTabIcon(tab);
        const shortLabel = getInspectorTabShortLabel(tab);
        return {
          id: tab.id,
          label: tab.labelDe,
          ...(shortLabel !== undefined ? { shortLabel } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(tab.badgeCount !== undefined ? { badgeCount: tab.badgeCount } : {}),
          ...(RARE_SYMBOL_TAB_IDS.has(tab.id) ? { alwaysShowLabel: true } : {}),
        };
      }),
    [RARE_SYMBOL_TAB_IDS, mergedInspectorTabs],
  );

  const mobileNavItems = useMemo(
    () => deriveMobileNavItems(mergedInspectorTabs, lastOutputTabIdRef.current ?? undefined),
    [mergedInspectorTabs, activeInspector?.id],
  );

  const primaryViewProps =
    module.focusTarget !== undefined
      ? { activeFilePath, focusTarget: module.focusTarget, registerSecondarySlot }
      : { activeFilePath, registerSecondarySlot };

  return (
    <>
      <div
        class="oide-shell"
        data-theme={theme}
        data-profile={config.id}
        data-module={module.kind}
        data-motion={shellMotionMode}
        data-collapsed-pane={effectiveCollapsedPane}
        data-fullscreen={fullscreen}
        data-dragging={draggingSplit ? "true" : "false"}
        data-compact-tab={compactTab}
        data-has-mobile-nav={!hideCompactTabs ? "true" : "false"}
        data-keyboard-open={keyboardOpen ? "true" : "false"}
        data-drawer-pinned={effectiveDrawerPinned ? "true" : "false"}
        data-three-pane={isThreePaneActive ? "true" : "false"}
        data-layout-preset={effectiveLayoutPreset}
        style={{ "--oide-split-primary": `${splitPercent}%` }}
      >
      {/* ZONE A: TopBar */}
      <header
        class="oide-zone-a"
        aria-label="Werkzeugleiste"
        data-menu-open={overflowOpen ? "true" : "false"}
      >
        <div class="oide-topbar-inner">
          <div class="oide-topbar-group oide-topbar-left">
            {hasDrawer && (
              <button
                ref={drawerTriggerRef}
                type="button"
                class="oide-btn oide-btn--ghost"
                aria-label={drawerOpen ? "Seitenleiste schließen" : "Seitenleiste öffnen"}
                aria-pressed={drawerOpen}
                onClick={() =>
                  setDrawerState((prev) =>
                    reduceDrawerState(prev, { type: "toggle" }, canPinDrawer),
                  )
                }
              >
                {drawerOpen ? <CloseIcon size={16} /> : <MenuIcon size={16} />}
                <span class="oide-topbar-drawer-label">
                  {drawerOpen ? "Schließen" : "Aufgabe"}
                </span>
              </button>
            )}
            {showBrandMark && <BrandMarkIcon size={18} class="oide-brand-mark" />}
            <span class="oide-topbar-title">{module.title}</span>
          </div>

          <div
            class="oide-topbar-group oide-topbar-right"
            role="toolbar"
            aria-label="Hauptaktionen"
          >
            {(onOpenSearch !== undefined || onOpenCommandPalette !== undefined) && (
              <button
                type="button"
                class="oide-btn oide-btn--ghost oide-topbar-search-btn"
                aria-label={`${searchButtonLabelDe} öffnen`}
                title={`${searchButtonLabelDe} (Strg+K / ⌘K)`}
                onClick={() => {
                  if (onOpenSearch !== undefined) {
                    onOpenSearch();
                  } else if (onOpenCommandPalette !== undefined) {
                    onOpenCommandPalette();
                  } else if (wrappedPaletteCommands.length > 0) {
                    setPaletteOpen(true);
                  }
                }}
              >
                <SearchIcon size={15} />
                <span>{searchButtonLabelDe}</span>
                <kbd class="oide-kbd oide-topbar-search-kbd">⌘K</kbd>
              </button>
            )}
            {inlineActions.map((action) => {
              const variantClass =
                action.variant === "primary"
                  ? " oide-btn--primary"
                  : action.variant === "danger"
                    ? " oide-btn--danger"
                    : " oide-btn--ghost";
              const renderedIcon =
                action.icon !== undefined
                  ? action.icon
                  : action.id === "run"
                    ? <PlayIcon size={14} />
                    : null;
              const compactHideLabel = action.id === "help-hand" && renderedIcon !== null;
              return (
                <button
                  key={action.id}
                  type="button"
                  class={`oide-btn${variantClass}`}
                  aria-label={action.ariaLabel ?? action.labelDe}
                  title={action.ariaLabel ?? action.labelDe}
                  aria-pressed={action.pressed}
                  disabled={action.disabled}
                  onClick={action.onClick}
                >
                  {renderedIcon}
                  <span
                    class={compactHideLabel ? "oide-topbar-action-label--compact-hide" : undefined}
                  >
                    {action.labelDe}
                  </span>
                </button>
              );
            })}

            {showOverflowTrigger && (
              <div class="oide-menu-anchor" ref={menuAnchorRef}>
                <button
                  ref={overflowTriggerRef}
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--icon"
                  aria-label="Weitere Aktionen"
                  title="Weitere Aktionen"
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  onClick={() => setOverflowOpen((prev) => !prev)}
                >
                  <MoreHorizontalIcon size={16} />
                </button>

                {overflowOpen && (
                  <div class="oide-menu-popover" role="menu" aria-label="Weitere Aktionen">
                    {overflowActions.map((action, index) => {
                      const dangerClass =
                        action.variant === "danger" ? " oide-menu-item--danger" : "";
                      const isToggle = action.pressed !== undefined;
                      const needsDangerDivider =
                        action.id === "shared-wipe" && index > 0;
                      return (
                        <div key={action.id}>
                          {needsDangerDivider && (
                            <div class="oide-menu-divider" role="separator" />
                          )}
                          <button
                            type="button"
                            role={isToggle ? "menuitemcheckbox" : "menuitem"}
                            class={`oide-menu-item${dangerClass}`}
                            aria-label={action.ariaLabel ?? action.labelDe}
                            aria-checked={isToggle ? action.pressed : undefined}
                            disabled={action.disabled}
                            onClick={() => {
                              setOverflowOpen(false);
                              action.onClick();
                            }}
                          >
                            {action.icon !== undefined && (
                              <span class="oide-menu-item-icon">{action.icon}</span>
                            )}
                            <span class="oide-menu-item-label">{action.labelDe}</span>
                            {action.pressed === true && (
                              <span class="oide-menu-item-check">
                                <CheckIcon size={14} />
                              </span>
                            )}
                          </button>
                        </div>
                      );
                    })}

                    {hasCompactStatusInMenu && (
                      <>
                        {overflowActions.length > 0 && (
                          <div class="oide-menu-divider" role="separator" />
                        )}
                        <div class="oide-menu-status" aria-label="Speicher- und Sitzungsstatus">
                          {bottomLeft !== undefined && bottomLeft !== null && (
                            <div class="oide-menu-status-row">{bottomLeft}</div>
                          )}
                          {(compactStatus.label.length > 0 || compactStatus.beamerProtected) && (
                            <div class="oide-menu-status-row">
                              {compactStatus.label.length > 0 && (
                                <span
                                  class={`oide-status-pill ${
                                    compactStatus.severity === "error"
                                      ? "oide-status-pill--error"
                                      : compactStatus.severity === "ok"
                                        ? "oide-status-pill--ok"
                                        : compactStatus.severity === "warning"
                                          ? "oide-status-pill--accent"
                                          : "oide-status-pill--idle"
                                  }`}
                                >
                                  {compactStatus.label}
                                </span>
                              )}
                              {compactStatus.beamerProtected && (
                                <span class="oide-status-pill oide-status-pill--accent">
                                  Beamer-Schutz aktiv
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    {hasCompactBugAction && (
                      <>
                        {(overflowActions.length > 0 || hasCompactStatusInMenu) && (
                          <div class="oide-menu-divider" role="separator" />
                        )}
                        <button
                          type="button"
                          role="menuitem"
                          class="oide-menu-item"
                          aria-label="Problem melden"
                          onClick={() => {
                            setOverflowOpen(false);
                            onBugReportClick();
                          }}
                        >
                          <span class="oide-menu-item-icon">
                            <BugIcon size={15} />
                          </span>
                          <span class="oide-menu-item-label">Problem melden</span>
                        </button>
                      </>
                    )}

                    {(overflowActions.length > 0 || hasCompactStatusInMenu || hasCompactBugAction) &&
                      hasOverflowFooter && <div class="oide-menu-divider" role="separator" />}

                    {hasOverflowFooter && (
                      <div class="oide-menu-footer">{overflowMenuFooter}</div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Optional Auto-ICE or Status Banner */}
      {topBanner !== undefined && topBanner !== null && (
        <div class="oide-top-banner">{topBanner}</div>
      )}

      {/* Compact (< 840px) persistent conflict/error status banner (#99) */}
      {isCompact && !hideCompactTabs && (compactStatus.hasConflict || compactStatus.hasError) && (
        <div class="oide-mobile-status-banner" role="alert">
          <span class="oide-mobile-status-banner-text">
            {compactStatus.details.join(" · ") || compactStatus.label}
          </span>
          {config.showBugButton && onBugReportClick !== undefined && (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={onBugReportClick}
            >
              <BugIcon size={14} />
              <span>Problem melden</span>
            </button>
          )}
        </div>
      )}

      {/* Polite screen-reader status announcements for meaningful state changes (#99) */}
      <div class="oide-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveStatusAnnouncement}
      </div>

      {/* Main Body: Zone B + Zone C + SplitHandle + Zone D */}
      <div class="oide-shell-body">
        {/* ZONE B: Left Rail & Drawer */}
        {hasDrawer && (
          <aside
            class="oide-zone-b"
            aria-label="Aufgaben- und Dateileiste"
            data-open={drawerOpen ? "true" : "false"}
          >
            <div class="oide-pane-header">
              <span class="oide-pane-title">{drawerTitleDe}</span>
              <div class="oide-topbar-group">
                {canPinDrawer && (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    aria-pressed={drawerState.pinned}
                    aria-label={
                      drawerState.pinned
                        ? "Seitenleiste als Overlay anzeigen"
                        : "Seitenleiste anheften"
                    }
                    title={
                      drawerState.pinned
                        ? "Seitenleiste lösen und als Overlay anzeigen"
                        : "Seitenleiste angeheftet lassen"
                    }
                    onClick={() =>
                      setDrawerState((prev) =>
                        reduceDrawerState(prev, { type: "toggle_pin" }, canPinDrawer),
                      )
                    }
                  >
                    {drawerState.pinned ? "Als Overlay" : "Anheften"}
                  </button>
                )}
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                  aria-label="Seitenleiste schließen"
                  title="Seitenleiste schließen"
                  onClick={() =>
                    setDrawerState((prev) =>
                      reduceDrawerState(prev, { type: "close" }, canPinDrawer),
                    )
                  }
                >
                  <CloseIcon size={15} />
                </button>
              </div>
            </div>
            {hasDrawerViews && (
              <div class="oide-drawer-tabs" role="tablist" aria-label="Seitenleisten-Ansicht">
                {drawerViews.map((view) => {
                  const isActive =
                    view.id ===
                    (drawerViews.some((v) => v.id === effectiveDrawerViewId)
                      ? effectiveDrawerViewId
                      : drawerViews[0]!.id);
                  return (
                    <button
                      key={view.id}
                      type="button"
                      role="tab"
                      class="oide-tab"
                      aria-selected={isActive}
                      onClick={() => {
                        setInternalDrawerViewId(view.id);
                        onDrawerViewChange?.(view.id);
                      }}
                    >
                      {view.labelDe}
                    </button>
                  );
                })}
              </div>
            )}
            <div class="oide-pane-content">
              {hasDrawerViews
                ? (
                    drawerViews.find((v) => v.id === effectiveDrawerViewId) ?? drawerViews[0]!
                  ).render()
                : drawerContent}
            </div>
          </aside>
        )}

        {/* Split Panes — Zone C and Zone D NEVER change parent node */}
        <div class="oide-split-panes">
          {/* ZONE C: PrimaryWorkspace */}
          <section class="oide-zone-c" aria-label="Arbeitsbereich">
            <div class="oide-pane-header">
              <div class="oide-pane-title-group">
                <span class="oide-pane-title">
                  {config.showFileTabs ? activeFilePath : module.title}
                </span>
                {isCompact &&
                  !hideCompactTabs &&
                  (compactStatus.label.length > 0 || compactStatus.beamerProtected) && (
                    <button
                      type="button"
                      class={`oide-mobile-status-chip oide-status-pill ${
                        compactStatus.severity === "error"
                          ? "oide-status-pill--error"
                          : compactStatus.severity === "ok"
                            ? "oide-status-pill--ok"
                            : compactStatus.severity === "warning" || compactStatus.beamerProtected
                              ? "oide-status-pill--accent"
                              : "oide-status-pill--idle"
                      }`}
                      aria-label={`Status: ${compactStatus.details.join(", ") || compactStatus.label}. Menü öffnen`}
                      onClick={() => setOverflowOpen(true)}
                    >
                      <span>{compactStatus.label || "Beamer-Schutz"}</span>
                      {compactStatus.beamerProtected && compactStatus.label !== "Beamer-Schutz" && (
                        <span aria-hidden="true">· Schutz</span>
                      )}
                    </button>
                  )}
              </div>
              <div class="oide-pane-header-actions">
                {showLayoutPresets &&
                  !isCompact &&
                  fullscreen === "none" &&
                  effectiveCollapsedPane !== "primary" && (
                  <div
                    class="oide-layout-presets"
                    role="group"
                    aria-label="Ansichts-Voreinstellung"
                  >
                    {WORKBENCH_LAYOUT_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        class="oide-btn oide-btn--ghost oide-btn--compact"
                        aria-pressed={effectiveLayoutPreset === preset.id}
                        title={preset.descriptionDe}
                        onClick={() => applyLayoutPreset(preset.id)}
                      >
                        {preset.labelDe}
                      </button>
                    ))}
                  </div>
                )}
                {fullscreen === "none" && (
                  <button
                    type="button"
                    class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon oide-collapse-btn"
                    aria-label={
                      collapsedPane === "primary"
                        ? "Arbeitsbereich wieder ausklappen"
                        : "Arbeitsbereich einklappen"
                    }
                    title={
                      collapsedPane === "primary"
                        ? "Arbeitsbereich wieder ausklappen"
                        : "Arbeitsbereich einklappen"
                    }
                    aria-expanded={collapsedPane !== "primary"}
                    onClick={() =>
                      setCollapsedPane((prev) => reduceCollapsedPane(prev, "primary"))
                    }
                  >
                    {collapsedPane === "primary" ? (
                      <ChevronRightIcon size={14} />
                    ) : (
                      <ChevronLeftIcon size={14} />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-fullscreen-btn"
                  aria-label={
                    fullscreen === "primary"
                      ? "Vollbild beenden"
                      : "Arbeitsbereich im Vollbild"
                  }
                  aria-pressed={fullscreen === "primary"}
                  onClick={() => toggleFullscreen("primary")}
                >
                  {fullscreen === "primary" ? (
                    <CompressIcon size={14} />
                  ) : (
                    <ExpandIcon size={14} />
                  )}
                  <span class="oide-fullscreen-label">
                    {fullscreen === "primary" ? "Beenden" : "Vollbild"}
                  </span>
                </button>
              </div>
            </div>
            {pinnedTaskBar !== undefined &&
              pinnedTaskBar !== null &&
              effectiveCollapsedPane !== "primary" &&
              pinnedTaskBar}
            <div class="oide-pane-content">{module.PrimaryView(primaryViewProps)}</div>
          </section>

          <SplitHandle
            valuePercent={splitPercent}
            defaultPercent={DEFAULT_SPLIT_PERCENT}
            onChange={handleSplitChange}
            onDragStateChange={setDraggingSplit}
          />

          {/* ZONE D: Stage & Inspector */}
          <section class="oide-zone-d" aria-label="Bühne und Inspektor">
            <div class="oide-pane-header">
              <AdaptiveTabBar
                items={adaptiveInspectorTabs}
                activeId={activeInspector?.id ?? ""}
                onSelect={selectInspectorTab}
                ariaLabel="Inspektor-Ansichten"
                compactMode={config.id === "explorer" ? "overflow-only" : "icon-active-label"}
              />
              <div class="oide-pane-header-actions">
                {fullscreen === "none" && (
                  <button
                    type="button"
                    class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon oide-collapse-btn"
                    aria-label={
                      collapsedPane === "stage"
                        ? "Ausgabe und Bühne wieder ausklappen"
                        : "Ausgabe und Bühne einklappen"
                    }
                    title={
                      collapsedPane === "stage"
                        ? "Ausgabe und Bühne wieder ausklappen"
                        : "Ausgabe und Bühne einklappen"
                    }
                    aria-expanded={collapsedPane !== "stage"}
                    onClick={() =>
                      setCollapsedPane((prev) => reduceCollapsedPane(prev, "stage"))
                    }
                  >
                    {collapsedPane === "stage" ? (
                      <ChevronLeftIcon size={14} />
                    ) : (
                      <ChevronRightIcon size={14} />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-fullscreen-btn"
                  aria-label={
                    fullscreen === "stage"
                      ? "Vollbild beenden"
                      : "Bühne im Vollbild"
                  }
                  aria-pressed={fullscreen === "stage"}
                  onClick={() => toggleFullscreen("stage")}
                >
                  {fullscreen === "stage" ? (
                    <CompressIcon size={14} />
                  ) : (
                    <ExpandIcon size={14} />
                  )}
                  <span class="oide-fullscreen-label">
                    {fullscreen === "stage" ? "Beenden" : "Vollbild"}
                  </span>
                </button>
              </div>
            </div>
            <div class="oide-pane-content" role="tabpanel">
              {mergedInspectorTabs.map((tab) => {
                const isActive = activeInspector?.id === tab.id;
                if (!isActive && !tab.keepMounted) {
                  return null;
                }
                if (tab.keepMounted) {
                  return (
                    <div
                      key={tab.id}
                      class="oide-keep-mounted-panel"
                      data-inactive={isActive ? "false" : "true"}
                      aria-hidden={!isActive}
                      ref={(el) => {
                        if (el !== null) {
                          el.inert = !isActive;
                        }
                      }}
                    >
                      {tab.render()}
                    </div>
                  );
                }
                return <div key={tab.id} class="oide-inspector-panel">{tab.render()}</div>;
              })}
            </div>
          </section>
        </div>
      </div>

      {/* Compact (< 840px) Thumb-Friendly Bottom Navigation Bar (#62) */}
      {!hideCompactTabs && (
        <nav class="oide-mobile-nav" aria-label="Ansicht wechseln" role="tablist">
          {mobileNavItems.map((item) => {
            const isSelected =
              item.targetCompactTab === "primary"
                ? compactTab === "primary"
                : compactTab === "stage" &&
                  (item.isOutputGroup === true
                    ? activeInspector === undefined || isOutputInspectorTabId(activeInspector.id)
                    : item.targetInspectorId === undefined ||
                      activeInspector?.id === item.targetInspectorId);
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                class="oide-mobile-nav-btn"
                aria-selected={isSelected}
                onClick={() => {
                  setCompactTab(item.targetCompactTab);
                  if (item.isOutputGroup === true) {
                    const remembered = lastOutputTabIdRef.current;
                    const resolvedTarget =
                      remembered !== null &&
                      mergedInspectorTabs.some((tab) => tab.id === remembered)
                        ? remembered
                        : item.targetInspectorId;
                    if (resolvedTarget !== undefined) {
                      selectInspectorTab(resolvedTarget);
                    }
                  } else if (item.targetInspectorId !== undefined) {
                    selectInspectorTab(item.targetInspectorId);
                  }
                }}
              >
                {getMobileNavIcon(item.id)}
                <span>{item.labelDe}</span>
                {item.badgeCount !== undefined && item.badgeCount > 0 ? (
                  <span class="oide-mobile-nav-badge">{item.badgeCount}</span>
                ) : null}
              </button>
            );
          })}
        </nav>
      )}

      {/* ZONE E: BottomTray & StatusStrip */}
      <footer class="oide-zone-e" aria-label="Statusleiste">
        <div class="oide-statusbar-left">{bottomLeft}</div>
        <div class="oide-statusbar-right">
          {bottomRight}
          {config.showBugButton && onBugReportClick !== undefined && (
            <button
              type="button"
              class="oide-btn oide-btn--ghost oide-btn--compact"
              aria-label="Problem melden"
              onClick={onBugReportClick}
            >
              <BugIcon size={14} />
              <span class="oide-bug-label">Problem melden</span>
            </button>
          )}
        </div>
      </footer>
      </div>

      {/* Accessible German Confirmation Modal for Shared-Device Wipe (#51) — rendered as sibling
          outside .oide-shell so .oide-shell's transform stacking context never places CodeSymbolBar above it */}
      {wipeConfirmOpen && onSharedWipeClick !== undefined && (
        <div
          class="oide-modal-backdrop"
          data-theme={theme}
          data-profile={config.id}
          data-motion={shellMotionMode}
          style={{ zIndex: 95 }}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setWipeConfirmOpen(false);
              overflowTriggerRef.current?.focus();
            }
          }}
        >
          <div
            ref={wipeDialogRef}
            tabIndex={-1}
            class="oide-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="oide-wipe-confirm-title"
            aria-describedby="oide-wipe-confirm-desc"
          >
            <h2 id="oide-wipe-confirm-title" style={{ margin: 0, fontSize: "1.05rem" }}>
              iPad-Sitzung wirklich leeren?
            </h2>
            <p
              id="oide-wipe-confirm-desc"
              style={{ margin: 0, fontSize: "0.92rem", color: "var(--oide-fg-muted)" }}
            >
              Alle ungespeicherten Änderungen im Editor werden verworfen und deine Anmeldung
              wird beendet. Auf geteilten Geräten bleiben 0 Bytes lokal gespeichert.
            </p>
            <div class="oide-modal-actions">
              <button
                ref={wipeCancelRef}
                type="button"
                class="oide-btn"
                onClick={() => {
                  setWipeConfirmOpen(false);
                  overflowTriggerRef.current?.focus();
                }}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--danger"
                onClick={() => {
                  setWipeConfirmOpen(false);
                  onSharedWipeClick();
                }}
              >
                <TrashIcon size={15} />
                <span>Jetzt leeren</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Command Palette & Shortcut Help Modals (#67) — rendered outside .oide-shell stacking context */}
      {wrappedPaletteCommands.length > 0 && (
        <CommandPalette
          open={paletteOpen}
          items={wrappedPaletteCommands}
          recentIds={recentCommandIds}
          examMode={config.examMode}
          theme={theme}
          profileId={config.id}
          motionMode={shellMotionMode}
          onClose={() => setPaletteOpen(false)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
      )}

      <ShortcutHelpModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        theme={theme}
        profileId={config.id}
        motionMode={shellMotionMode}
      />
    </>
  );
}
