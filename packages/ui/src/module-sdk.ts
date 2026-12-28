import type { ComponentChildren } from "preact";
import type { ModuleKind, TargetRefV1 } from "@oide/contracts";

export type WorkbenchToolbarPriority = "primary" | "secondary" | "overflow";

export interface WorkbenchToolbarAction {
  readonly id: string;
  readonly labelDe: string;
  readonly ariaLabel?: string;
  readonly icon?: ComponentChildren;
  readonly priority?: WorkbenchToolbarPriority;
  readonly variant?: "default" | "primary" | "danger";
  readonly disabled?: boolean;
  readonly pressed?: boolean;
  readonly onClick: () => void;
}

export interface WorkbenchInspectorTab {
  readonly id: string;
  readonly labelDe: string;
  readonly shortLabelDe?: string;
  readonly icon?: ComponentChildren;
  readonly badgeCount?: number;
  readonly keepMounted?: boolean;
  readonly render: () => ComponentChildren;
}

export interface WorkbenchSecondaryTabFocusRequest {
  readonly tabId: string;
  readonly seq: number;
  readonly revealOnCompact?: boolean;
}

export interface WorkbenchSecondarySlotPayload {
  /** Empty if the shown file has no output: phones then show the editor. */
  readonly tabs: readonly WorkbenchInspectorTab[];
  readonly defaultTabId?: string;
  readonly focusTab?: WorkbenchSecondaryTabFocusRequest;
}

export interface WorkbenchModuleContext {
  readonly activeFilePath: string;
  readonly focusTarget?: (ref: TargetRefV1) => void;
  /**
   * Optional split-slot registrar provided by `WorkbenchShell`.
   * Allows workspace modules to render their primary editor/canvas in Zone C
   * while projecting their secondary tabs (Stage, Console, Tests, Debugger,
   * Preview, etc.) into Zone D's unified `<AdaptiveTabBar>`.
   */
  readonly registerSecondarySlot?: (
    payload: WorkbenchSecondarySlotPayload | null,
  ) => void;
}

/**
 * Unified SDK interface implemented by all 7 instructional workbench modules
 * (`blocks`, `python`, `web`, `java`, `sql`, `struktogramm`, `automata`).
 */
export interface WorkbenchModule {
  readonly id: string;
  readonly kind: ModuleKind;
  readonly title: string;
  readonly PrimaryView: (props: WorkbenchModuleContext) => ComponentChildren;
  readonly InspectorTabs: readonly WorkbenchInspectorTab[];
  readonly toolbarActions?: readonly WorkbenchToolbarAction[];
  readonly focusTarget?: (ref: TargetRefV1) => void;
}
