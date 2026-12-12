import type { PedagogicalPreset, UiProfileId } from "@oide/contracts";

export type HostKind = "standalone" | "lti-iframe" | "embed" | "ipad-app";
export type GitUiLevel = "none" | "milestones" | "simple" | "branches";
export type CodeIntelligenceLevel = "none" | "basic" | "full-ide";

/**
 * Declarative age-appropriate UI profile manifest per CR2-02 §3.2.
 */
export interface UiProfileManifest {
  readonly id: UiProfileId;
  readonly labelDe: string;
  readonly topBarMaxItems: number;
  readonly topBarHeightPx: number;
  readonly touchTargetMinPx: number;
  readonly controlGapPx: number;
  readonly baseFontSizePx: number;
  readonly gitLevel: GitUiLevel;
  readonly codeIntelligence: CodeIntelligenceLevel;
  readonly showFileTree: boolean;
  readonly showFileTabs: boolean;
  readonly pinnableDrawer: boolean;
  readonly showBugButton: boolean;
  readonly showCodeSymbolBar: boolean;
  readonly showSharedWipeButton: boolean;
  readonly showVmMetrics: boolean;
  readonly allowLocalStorage: boolean;
}

/**
 * Hard profile defaults derived from CR2-02 §3.2.
 * TopBar budgets are hard ceilings: explorer <= 5, workshop <= 7, sek2 <= 9.
 */
export const UI_PROFILE_MANIFESTS: Readonly<Record<UiProfileId, UiProfileManifest>> = {
  explorer: {
    id: "explorer",
    labelDe: "Entdecker (Kl. 6)",
    topBarMaxItems: 5,
    topBarHeightPx: 52,
    touchTargetMinPx: 48,
    controlGapPx: 8,
    baseFontSizePx: 17,
    gitLevel: "none",
    codeIntelligence: "none",
    showFileTree: false,
    showFileTabs: false,
    pinnableDrawer: false,
    showBugButton: false, // Explorer only surfaces bug reports on internal crash
    showCodeSymbolBar: false,
    showSharedWipeButton: true,
    showVmMetrics: false,
    allowLocalStorage: true,
  },
  workshop: {
    id: "workshop",
    labelDe: "Werkstatt (Kl. 9/10)",
    topBarMaxItems: 7,
    topBarHeightPx: 52,
    touchTargetMinPx: 40,
    controlGapPx: 6,
    baseFontSizePx: 15,
    gitLevel: "milestones",
    codeIntelligence: "basic",
    showFileTree: true,
    showFileTabs: true,
    pinnableDrawer: false,
    showBugButton: true,
    showCodeSymbolBar: true,
    showSharedWipeButton: false,
    showVmMetrics: false,
    allowLocalStorage: true,
  },
  sek2: {
    id: "sek2",
    labelDe: "Sek II / Abitur (EF–Q2)",
    topBarMaxItems: 9,
    topBarHeightPx: 52,
    touchTargetMinPx: 32,
    controlGapPx: 6,
    baseFontSizePx: 14,
    gitLevel: "simple",
    codeIntelligence: "full-ide",
    showFileTree: true,
    showFileTabs: true,
    pinnableDrawer: true,
    showBugButton: true,
    showCodeSymbolBar: true,
    showSharedWipeButton: false,
    showVmMetrics: true,
    allowLocalStorage: true,
  },
} as const;

export interface UiConfigOverrides {
  readonly topBarMaxItems?: number;
  readonly gitLevel?: GitUiLevel;
  readonly codeIntelligence?: CodeIntelligenceLevel;
  readonly showFileTree?: boolean;
  readonly showFileTabs?: boolean;
  readonly pinnableDrawer?: boolean;
  readonly showBugButton?: boolean;
  readonly showCodeSymbolBar?: boolean;
  readonly showVmMetrics?: boolean;
}

export interface ResolveEffectiveUiConfigInput {
  readonly profile: UiProfileId;
  readonly preset: PedagogicalPreset;
  readonly sharedDevice: boolean;
  readonly hostKind: HostKind;
  readonly overrides?: UiConfigOverrides;
}

export interface EffectiveUiConfig extends UiProfileManifest {
  readonly preset: PedagogicalPreset;
  readonly sharedDevice: boolean;
  readonly hostKind: HostKind;
  readonly examMode: boolean;
  readonly reducedAutocomplete: boolean;
}

/**
 * Pure cascade resolver:
 * `BaseProfile` -> `AssignmentOverrides` -> `PedagogicalPreset` -> `RuntimeEnvironment`.
 *
 * Hard invariants enforced unconditionally:
 * - `topBarMaxItems` can never exceed the base profile's hard budget (`5 / 7 / 9`).
 * - `sharedDevice === true` forces `allowLocalStorage = false` and `showSharedWipeButton = true`.
 * - `hostKind === "embed"` strips account/git/drawer/localStorage chrome.
 */
export function resolveEffectiveUiConfig(
  input: ResolveEffectiveUiConfigInput,
): EffectiveUiConfig {
  const base = UI_PROFILE_MANIFESTS[input.profile];
  const overrides = input.overrides ?? {};

  // 1. Start from base profile and apply bounded assignment overrides
  let topBarMaxItems =
    overrides.topBarMaxItems !== undefined
      ? Math.max(1, Math.min(base.topBarMaxItems, Math.floor(overrides.topBarMaxItems)))
      : base.topBarMaxItems;
  let gitLevel: GitUiLevel = overrides.gitLevel ?? base.gitLevel;
  let codeIntelligence: CodeIntelligenceLevel =
    overrides.codeIntelligence ?? base.codeIntelligence;
  let showFileTree = overrides.showFileTree ?? base.showFileTree;
  let showFileTabs = overrides.showFileTabs ?? base.showFileTabs;
  let pinnableDrawer = overrides.pinnableDrawer ?? base.pinnableDrawer;
  let showBugButton = overrides.showBugButton ?? base.showBugButton;
  let showCodeSymbolBar = overrides.showCodeSymbolBar ?? base.showCodeSymbolBar;
  let showSharedWipeButton = base.showSharedWipeButton;
  const showVmMetrics = overrides.showVmMetrics ?? base.showVmMetrics;
  let allowLocalStorage = base.allowLocalStorage;

  // 2. Pedagogical preset adjustments
  let examMode = false;
  let reducedAutocomplete = false;

  if (input.preset === "abitur_training") {
    reducedAutocomplete = true;
    if (codeIntelligence === "full-ide") {
      codeIntelligence = "basic";
    }
  } else if (input.preset === "exam") {
    examMode = true;
    reducedAutocomplete = true;
    codeIntelligence = "none";
    gitLevel = "none";
  }

  // 3. Runtime environment invariants (sharedDevice & hostKind)
  if (input.sharedDevice) {
    allowLocalStorage = false;
    showSharedWipeButton = true;
  }

  if (input.hostKind === "embed") {
    allowLocalStorage = false;
    showFileTree = false;
    pinnableDrawer = false;
    gitLevel = "none";
    showBugButton = false;
    showSharedWipeButton = false;
    topBarMaxItems = Math.min(topBarMaxItems, 4);
  } else if (input.hostKind === "lti-iframe") {
    // Cross-origin Safari iframe safety: never depend on persistent local storage
    allowLocalStorage = false;
  }

  return {
    id: base.id,
    labelDe: base.labelDe,
    topBarMaxItems,
    topBarHeightPx: base.topBarHeightPx,
    touchTargetMinPx: base.touchTargetMinPx,
    controlGapPx: base.controlGapPx,
    baseFontSizePx: base.baseFontSizePx,
    gitLevel,
    codeIntelligence,
    showFileTree,
    showFileTabs,
    pinnableDrawer,
    showBugButton,
    showCodeSymbolBar,
    showSharedWipeButton,
    showVmMetrics,
    allowLocalStorage,
    preset: input.preset,
    sharedDevice: input.sharedDevice,
    hostKind: input.hostKind,
    examMode,
    reducedAutocomplete,
  };
}
