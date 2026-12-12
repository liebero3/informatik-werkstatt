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
  readonly badgeCount?: number;
  readonly render: () => ComponentChildren;
}

export interface WorkbenchModuleContext {
  readonly activeFilePath: string;
  readonly focusTarget?: (ref: TargetRefV1) => void;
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
