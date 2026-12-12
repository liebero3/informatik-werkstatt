import type { ComponentChildren } from "preact";
import { useCallback, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { WorkbenchModule, WorkbenchToolbarAction } from "../module-sdk.js";
import type { EffectiveUiConfig } from "../profiles.js";
import { SplitHandle } from "./SplitHandle.js";

export type FullscreenSlot = "none" | "primary" | "stage";
export type CompactActiveTab = "primary" | "stage";

export interface WorkbenchShellProps {
  readonly config: EffectiveUiConfig;
  readonly theme: ThemeId;
  readonly module: WorkbenchModule;
  readonly activeFilePath?: string;
  readonly topBarActions?: readonly WorkbenchToolbarAction[];
  readonly drawerContent?: ComponentChildren;
  readonly bottomLeft?: ComponentChildren;
  readonly bottomRight?: ComponentChildren;
  readonly topBanner?: ComponentChildren;
  readonly onBugReportClick?: () => void;
  readonly onSharedWipeClick?: () => void;
}

/**
 * Unified 5-Zone Workbench Shell (Zone A TopBar, Zone B Left Rail/Drawer,
 * Zone C PrimaryWorkspace, Zone D Stage & Inspector, Zone E BottomTray).
 *
 * Guarantees:
 * - Zero DOM reparenting on fullscreen (`data-fullscreen="stage" | "primary"` via CSS `position: fixed`).
 * - Strict TopBar item budget enforcement per `EffectiveUiConfig.topBarMaxItems`.
 * - Compact `< 840px` tab switching via CSS `visibility: hidden; pointer-events: none` (never `display: none`).
 * - Pointer-capture `<SplitHandle>` with `data-dragging="true"` iframe shield.
 */
export function WorkbenchShell({
  config,
  theme,
  module,
  activeFilePath = "Main.java",
  topBarActions,
  drawerContent,
  bottomLeft,
  bottomRight,
  topBanner,
  onBugReportClick,
  onSharedWipeClick,
}: WorkbenchShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerPinned, setDrawerPinned] = useState(config.pinnableDrawer);
  const [splitPercent, setSplitPercent] = useState(52);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [fullscreen, setFullscreen] = useState<FullscreenSlot>("none");
  const [compactTab, setCompactTab] = useState<CompactActiveTab>("primary");
  const [activeInspectorId, setActiveInspectorId] = useState<string>(
    module.InspectorTabs[0]?.id ?? "",
  );

  const toggleFullscreen = useCallback((slot: "primary" | "stage") => {
    setFullscreen((prev) => (prev === slot ? "none" : slot));
  }, []);

  // Assemble TopBar actions and enforce the profile's hard TopBar item budget.
  const combinedActions: WorkbenchToolbarAction[] = [];
  if (drawerContent !== undefined) {
    combinedActions.push({
      id: "toggle-drawer",
      labelDe: drawerOpen ? "☰ Schließen" : "☰ Aufgabe",
      ariaLabel: "Seitenleiste umschalten",
      pressed: drawerOpen,
      onClick: () => setDrawerOpen((prev) => !prev),
    });
  }
  if (module.toolbarActions !== undefined) {
    for (const action of module.toolbarActions) {
      combinedActions.push(action);
    }
  }
  if (topBarActions !== undefined) {
    for (const action of topBarActions) {
      combinedActions.push(action);
    }
  }
  if (config.showSharedWipeButton && onSharedWipeClick !== undefined) {
    combinedActions.push({
      id: "shared-wipe",
      labelDe: "iPad leeren",
      variant: "danger",
      onClick: onSharedWipeClick,
    });
  }

  // Reserve 1 slot for the title/module identity, enforce topBarMaxItems ceiling.
  const maxActionButtons = Math.max(1, config.topBarMaxItems - 1);
  const budgetedActions = combinedActions.slice(0, maxActionButtons);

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
      data-drawer-pinned={config.pinnableDrawer && drawerPinned ? "true" : "false"}
      style={{ "--oide-split-primary": `${splitPercent}%` }}
    >
      {/* ZONE A: TopBar */}
      <header class="oide-zone-a" aria-label="Werkzeugleiste">
        <div class="oide-topbar-group">
          <span class="oide-topbar-title">{module.title}</span>
        </div>
        <div class="oide-topbar-group" role="toolbar" aria-label="Hauptaktionen">
          {budgetedActions.map((action) => {
            const variantClass =
              action.variant === "primary"
                ? " oide-btn--primary"
                : action.variant === "danger"
                  ? " oide-btn--danger"
                  : "";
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
                {action.labelDe}
              </button>
            );
          })}
        </div>
      </header>

      {/* Optional Auto-ICE or Status Banner */}
      {topBanner !== undefined && topBanner !== null && (
        <div class="oide-top-banner">{topBanner}</div>
      )}

      {/* Compact (< 840px) Tab Switcher */}
      <div class="oide-compact-tabs" role="tablist" aria-label="Ansicht wechseln">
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

      {/* Main Body: Zone B + Zone C + SplitHandle + Zone D */}
      <div class="oide-shell-body">
        {/* ZONE B: Left Rail & Drawer */}
        <aside
          class="oide-zone-b"
          aria-label="Aufgaben- und Dateileiste"
          data-open={drawerOpen ? "true" : "false"}
        >
          <div class="oide-pane-header">
            <strong>Aufgabe &amp; Dateien</strong>
            <div class="oide-topbar-group">
              {config.pinnableDrawer && (
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  aria-pressed={drawerPinned}
                  onClick={() => setDrawerPinned((prev) => !prev)}
                >
                  {drawerPinned ? "Lösen" : "Anheften"}
                </button>
              )}
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                aria-label="Leiste schließen"
                onClick={() => setDrawerOpen(false)}
              >
                ✕
              </button>
            </div>
          </div>
          <div class="oide-pane-content">{drawerContent}</div>
        </aside>

        {/* Split Panes — Zone C and Zone D NEVER change parent node */}
        <div class="oide-split-panes">
          {/* ZONE C: PrimaryWorkspace */}
          <section class="oide-zone-c" aria-label="Arbeitsbereich">
            <div class="oide-pane-header">
              <span>{config.showFileTabs ? activeFilePath : module.title}</span>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                aria-label={
                  fullscreen === "primary"
                    ? "Vollbild beenden"
                    : "Arbeitsbereich im Vollbild"
                }
                aria-pressed={fullscreen === "primary"}
                onClick={() => toggleFullscreen("primary")}
              >
                {fullscreen === "primary" ? "⤢ Verkleinern" : "⤢ Vollbild"}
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
                class="oide-btn oide-btn--compact"
                aria-label={
                  fullscreen === "stage"
                    ? "Vollbild beenden"
                    : "Bühne im Vollbild"
                }
                aria-pressed={fullscreen === "stage"}
                onClick={() => toggleFullscreen("stage")}
              >
                {fullscreen === "stage" ? "⤢ Verkleinern" : "⤢ Vollbild"}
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
        <div class="oide-topbar-group">{bottomLeft}</div>
        <div class="oide-topbar-group">
          {bottomRight}
          {config.showBugButton && onBugReportClick !== undefined && (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={onBugReportClick}
            >
              Problem melden
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
