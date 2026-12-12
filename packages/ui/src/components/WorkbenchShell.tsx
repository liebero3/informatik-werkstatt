import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { WorkbenchModule, WorkbenchToolbarAction } from "../module-sdk.js";
import type { EffectiveUiConfig } from "../profiles.js";
import {
  BugIcon,
  CheckIcon,
  CloseIcon,
  CompressIcon,
  ExpandIcon,
  MenuIcon,
  MoreHorizontalIcon,
  PlayIcon,
  TrashIcon,
} from "./Icons.js";
import { SplitHandle } from "./SplitHandle.js";

export type FullscreenSlot = "none" | "primary" | "stage";
export type CompactActiveTab = "primary" | "stage";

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

/**
 * Pure helper that partitions TopBar actions into inline buttons and `⋯` overflow menu items.
 *
 * - On compact viewports (`< 840px`): keeps at most 1 primary action (`variant === "primary"`)
 *   plus the `shared-wipe` danger button inline, moving all other actions into `overflow`.
 * - On wide viewports (`>= 840px`): keeps up to `maxInline` non-overflow actions inline
 *   (prioritizing primary actions and `shared-wipe`), moving explicit `priority === "overflow"`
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

  if (isCompact) {
    let primaryPicked = false;
    for (const action of actions) {
      if (action.priority === "overflow") {
        overflow.push(action);
        continue;
      }
      if (action.id === "shared-wipe") {
        inline.push(action);
        continue;
      }
      if (!primaryPicked && action.variant === "primary" && limit > 0) {
        inline.push(action);
        primaryPicked = true;
        continue;
      }
      overflow.push(action);
    }
    return { inline, overflow };
  }

  const candidates: WorkbenchToolbarAction[] = [];
  const forcedOverflow: WorkbenchToolbarAction[] = [];
  for (const action of actions) {
    if (action.priority === "overflow") {
      forcedOverflow.push(action);
    } else {
      candidates.push(action);
    }
  }

  if (candidates.length <= limit) {
    return { inline: candidates, overflow: forcedOverflow };
  }

  // Pick high-priority actions first without exceeding `limit`, preserving original order.
  const selectedIndices = new Set<number>();
  for (let i = 0; i < candidates.length && selectedIndices.size < limit; i++) {
    const action = candidates[i]!;
    if (
      action.variant === "primary" ||
      action.priority === "primary" ||
      action.id === "shared-wipe"
    ) {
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
  readonly drawerContent?: ComponentChildren;
  readonly bottomLeft?: ComponentChildren;
  readonly bottomRight?: ComponentChildren;
  readonly topBanner?: ComponentChildren;
  readonly onBugReportClick?: () => void;
  readonly onSharedWipeClick?: () => void;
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
  drawerContent,
  bottomLeft,
  bottomRight,
  topBanner,
  onBugReportClick,
  onSharedWipeClick,
}: WorkbenchShellProps) {
  const hasDrawer = drawerContent !== undefined;
  const isCompact = useCompactViewport();
  const isWideDesktop = useWideDesktopViewport();
  const [drawerState, setDrawerState] = useState<DrawerState>(() =>
    createInitialDrawerState(hasDrawer, config.pinnableDrawer, isWideDesktop),
  );
  const [splitPercent, setSplitPercent] = useState(52);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [fullscreen, setFullscreen] = useState<FullscreenSlot>("none");
  const [compactTab, setCompactTab] = useState<CompactActiveTab>("primary");
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [activeInspectorId, setActiveInspectorId] = useState<string>(
    module.InspectorTabs[0]?.id ?? "",
  );
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);

  const canPinDrawer = config.pinnableDrawer && isWideDesktop;
  const effectiveDrawerPinned = canPinDrawer && drawerState.pinned;
  const drawerOpen = hasDrawer && drawerState.open;

  const toggleFullscreen = useCallback((slot: "primary" | "stage") => {
    setFullscreen((prev) => (prev === slot ? "none" : slot));
  }, []);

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
      priority: "primary",
      onClick: onSharedWipeClick,
    });
  }

  // Reserve 1 slot for the title/drawer identity, enforce topBarMaxItems ceiling.
  const maxInlineButtons = Math.max(1, config.topBarMaxItems - 1);
  const { inline: inlineActions, overflow: overflowActions } = partitionTopBarActions(
    rightActions,
    isCompact,
    maxInlineButtons,
  );
  const hasOverflowFooter = overflowMenuFooter !== undefined && overflowMenuFooter !== null;
  const showOverflowTrigger = overflowActions.length > 0 || hasOverflowFooter;

  // Auto-close overflow menu when viewport resize removes the trigger.
  useEffect(() => {
    if (!showOverflowTrigger && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [showOverflowTrigger, overflowOpen]);

  const activeInspector =
    module.InspectorTabs.find((tab) => tab.id === activeInspectorId) ??
    module.InspectorTabs[0];

  const primaryViewProps =
    module.focusTarget !== undefined
      ? { activeFilePath, focusTarget: module.focusTarget }
      : { activeFilePath };

  return (
    <div
      class="oide-shell"
      data-theme={theme}
      data-profile={config.id}
      data-fullscreen={fullscreen}
      data-dragging={draggingSplit ? "true" : "false"}
      data-compact-tab={compactTab}
      data-drawer-pinned={effectiveDrawerPinned ? "true" : "false"}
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
            <span class="oide-topbar-title">{module.title}</span>
          </div>

          <div
            class="oide-topbar-group oide-topbar-right"
            role="toolbar"
            aria-label="Hauptaktionen"
          >
            {inlineActions.map((action) => {
              const variantClass =
                action.variant === "primary"
                  ? " oide-btn--primary"
                  : action.variant === "danger"
                    ? " oide-btn--danger"
                    : "";
              const renderedIcon =
                action.icon !== undefined
                  ? action.icon
                  : action.id === "run"
                    ? <PlayIcon size={14} />
                    : null;
              return (
                <button
                  key={action.id}
                  type="button"
                  class={`oide-btn${variantClass}`}
                  aria-label={action.ariaLabel ?? action.labelDe}
                  aria-pressed={action.pressed}
                  disabled={action.disabled}
                  onClick={action.onClick}
                >
                  {renderedIcon}
                  <span>{action.labelDe}</span>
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
                  aria-haspopup="menu"
                  aria-expanded={overflowOpen}
                  onClick={() => setOverflowOpen((prev) => !prev)}
                >
                  <MoreHorizontalIcon size={16} />
                </button>

                {overflowOpen && (
                  <div class="oide-menu-popover" role="menu" aria-label="Weitere Aktionen">
                    {overflowActions.map((action) => {
                      const dangerClass =
                        action.variant === "danger" ? " oide-menu-item--danger" : "";
                      const isToggle = action.pressed !== undefined;
                      return (
                        <button
                          key={action.id}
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
                      );
                    })}

                    {overflowActions.length > 0 && hasOverflowFooter && (
                      <div class="oide-menu-divider" role="separator" />
                    )}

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

      {/* Compact (< 840px) Apple-Style Segmented Tab Switcher */}
      {!hideCompactTabs && (
        <div class="oide-compact-tabs">
          <div class="oide-segmented" role="tablist" aria-label="Ansicht wechseln">
            <button
              type="button"
              role="tab"
              class="oide-tab"
              aria-selected={compactTab === "primary"}
              onClick={() => setCompactTab("primary")}
            >
              Editor
            </button>
            <button
              type="button"
              role="tab"
              class="oide-tab"
              aria-selected={compactTab === "stage"}
              onClick={() => setCompactTab("stage")}
            >
              Bühne &amp; Ausgabe
            </button>
          </div>
        </div>
      )}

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
              <span class="oide-pane-title">Aufgabe &amp; Dateien</span>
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
            <div class="oide-pane-content">{drawerContent}</div>
          </aside>
        )}

        {/* Split Panes — Zone C and Zone D NEVER change parent node */}
        <div class="oide-split-panes">
          {/* ZONE C: PrimaryWorkspace */}
          <section class="oide-zone-c" aria-label="Arbeitsbereich">
            <div class="oide-pane-header">
              <span class="oide-pane-title">
                {config.showFileTabs ? activeFilePath : module.title}
              </span>
              <button
                type="button"
                class="oide-btn oide-btn--ghost oide-btn--compact"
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
            <div class="oide-pane-content">{module.PrimaryView(primaryViewProps)}</div>
          </section>

          <SplitHandle
            valuePercent={splitPercent}
            onChange={setSplitPercent}
            onDragStateChange={setDraggingSplit}
          />

          {/* ZONE D: Stage & Inspector */}
          <section class="oide-zone-d" aria-label="Bühne und Inspektor">
            <div class="oide-pane-header">
              <div class="oide-tabs" role="tablist" aria-label="Inspektor-Ansichten">
                {module.InspectorTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    class="oide-tab"
                    aria-selected={activeInspector?.id === tab.id}
                    onClick={() => setActiveInspectorId(tab.id)}
                  >
                    {tab.labelDe}
                    {tab.badgeCount !== undefined && tab.badgeCount > 0
                      ? ` (${tab.badgeCount})`
                      : ""}
                  </button>
                ))}
              </div>
              <button
                type="button"
                class="oide-btn oide-btn--ghost oide-btn--compact"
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
            <div class="oide-pane-content" role="tabpanel">
              {activeInspector ? activeInspector.render() : null}
            </div>
          </section>
        </div>
      </div>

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
  );
}
