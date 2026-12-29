import type {
  AssignmentSummary,
  ModuleKind,
  PedagogicalPreset,
} from "@oide/contracts";

export type CockpitTab =
  | "lesson"
  | "help"
  | "beamer"
  | "speedgrader"
  | "exams"
  | "ai-drafts"
  | "oral"
  | "bugs";

export interface CockpitNavItem {
  readonly id: CockpitTab;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const COCKPIT_NAV_ITEMS: readonly CockpitNavItem[] = [
  {
    id: "lesson",
    label: "Unterricht",
    shortLabel: "Unterricht",
    description: "Aktueller Kurs, Aufgaben und direkte Stunden-Aktionen",
  },
  {
    id: "help",
    label: "Live-Hilfe",
    shortLabel: "Hilfe",
    description: "Ruhige Warteschlange offener Schüler-Hilferufe",
  },
  {
    id: "beamer",
    label: "Beamer",
    shortLabel: "Beamer",
    description: "Anonyme Projektion, Ausschnitt, Markierung und Vergleich",
  },
  {
    id: "speedgrader",
    label: "SpeedGrader 2.0",
    shortLabel: "SpeedGrader",
    description: "Abgaben sichten und Rückmeldungen schreiben",
  },
  {
    id: "exams",
    label: "Prüfungen & Klausuren",
    shortLabel: "Prüfungen",
    description: "Klausuren starten, einsammeln und archivieren",
  },
  {
    id: "ai-drafts",
    label: "KI-Entwürfe",
    shortLabel: "KI-Entwürfe",
    description: "Hinweise der KI prüfen, ändern und freigeben",
  },
  {
    id: "oral",
    label: "Kurzgespräch (5 Min.)",
    shortLabel: "Kurzgespräch",
    description: "Verständnisfragen mit Timer und Protokoll",
  },
  {
    id: "bugs",
    label: "Fehlermeldungen",
    shortLabel: "Fehler",
    description: "Gemeldete Bug-Cluster sichten und freigeben",
  },
];

export interface PartitionedCockpitNav {
  readonly primary: readonly CockpitNavItem[];
  readonly overflow: readonly CockpitNavItem[];
}

/**
 * Partitions Cockpit navigation items by viewport width so that:
 * - 390 px (phone): 3 primary tabs + "Mehr" menu (0 clipped labels)
 * - 768 px (tablet portrait): 4 primary tabs + "Mehr" menu
 * - 1024 px+ (tablet landscape / desktop): 5 primary tabs + "Mehr" menu
 */
export function partitionCockpitNavItems(
  viewportWidth: number,
): PartitionedCockpitNav {
  const safeWidth = Number.isFinite(viewportWidth) ? viewportWidth : 1024;
  const primaryCount = safeWidth >= 1024 ? 5 : safeWidth >= 680 ? 4 : 3;
  return {
    primary: COCKPIT_NAV_ITEMS.slice(0, primaryCount),
    overflow: COCKPIT_NAV_ITEMS.slice(primaryCount),
  };
}

export interface MoreMenuSummary {
  readonly label: string;
  readonly hasActiveOverflow: boolean;
  readonly activeItem: CockpitNavItem | null;
}

export function getMoreMenuSummary(
  activeTab: CockpitTab,
  overflow: readonly CockpitNavItem[],
): MoreMenuSummary {
  const activeItem = overflow.find((item) => item.id === activeTab) ?? null;
  if (activeItem === null) {
    return {
      label: "Mehr",
      hasActiveOverflow: false,
      activeItem: null,
    };
  }
  return {
    label: `Mehr · ${activeItem.shortLabel}`,
    hasActiveOverflow: true,
    activeItem,
  };
}

export interface AssignmentSelectionState {
  readonly status: "loading" | "empty" | "selected" | "default" | "missing";
  readonly effectiveAssignment: AssignmentSummary | null;
  readonly warningMessage: string | null;
}

/**
 * Resolves the active assignment selection while preserving teacher context across tabs
 * and warning promptly if a previously selected assignment is unavailable in the current course.
 */
export function resolveAssignmentSelectionState(
  assignments: readonly AssignmentSummary[],
  selectedAssignmentId: string,
  loading: boolean,
): AssignmentSelectionState {
  if (loading) {
    const found =
      selectedAssignmentId.length > 0
        ? (assignments.find((a) => a.id === selectedAssignmentId) ?? null)
        : (assignments[0] ?? null);
    return {
      status: "loading",
      effectiveAssignment: found,
      warningMessage: null,
    };
  }

  if (assignments.length === 0) {
    if (selectedAssignmentId.length > 0) {
      return {
        status: "missing",
        effectiveAssignment: null,
        warningMessage:
          "Die gewählte Aufgabe ist in diesem Kurs nicht verfügbar. Dieser Kurs enthält aktuell noch keine Aufgaben.",
      };
    }
    return {
      status: "empty",
      effectiveAssignment: null,
      warningMessage: null,
    };
  }

  if (selectedAssignmentId.length === 0) {
    return {
      status: "default",
      effectiveAssignment: assignments[0] ?? null,
      warningMessage: null,
    };
  }

  const matched = assignments.find((a) => a.id === selectedAssignmentId) ?? null;
  if (matched !== null) {
    return {
      status: "selected",
      effectiveAssignment: matched,
      warningMessage: null,
    };
  }

  return {
    status: "missing",
    effectiveAssignment: null,
    warningMessage:
      "Die zuvor gewählte Aufgabe ist in diesem Kurs nicht verfügbar. Bitte wähle eine verfügbare Aufgabe aus.",
  };
}

const MODULE_KIND_LABELS_DE: Readonly<Record<ModuleKind, string>> = {
  struktogramm: "Struktogramm",
  java: "Java 21",
  sql: "SQL (SQLite)",
  python: "Python",
  web: "Web (HTML/CSS/JS)",
  blocks: "Blöcke (Kl. 6)",
  automata: "Automaten",
};

const PRESET_LABELS_DE: Readonly<Record<PedagogicalPreset, string>> = {
  practice: "Übung",
  abitur_training: "Abitur-Training",
  exam: "Klausur",
};

function toOptions<K extends string>(
  labels: Readonly<Record<K, string>>,
): readonly { readonly id: K; readonly label: string }[] {
  return (Object.keys(labels) as K[]).map((id) => ({ id, label: labels[id] }));
}

export const MODULE_KIND_OPTIONS = toOptions(MODULE_KIND_LABELS_DE);
export const PRESET_OPTIONS = toOptions(PRESET_LABELS_DE);

export function getModuleKindLabelDe(kind: ModuleKind): string {
  return MODULE_KIND_LABELS_DE[kind];
}

export function getPresetLabelDe(preset: PedagogicalPreset): string {
  return PRESET_LABELS_DE[preset];
}
