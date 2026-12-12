import { OIDE_API_PREFIX } from "@oide/contracts";

export interface DidacticChip {
  readonly tag: string;
  readonly label: string;
  readonly snippet: string;
}

export const DIDACTIC_CHIPS: readonly DidacticChip[] = [
  {
    tag: "#leerfall",
    label: "#leerfall",
    snippet: "#leerfall Bitte den Leerfall (z. B. isEmpty()) vor dem Zugriff abfangen.",
  },
  {
    tag: "#null-check",
    label: "#null-check",
    snippet: "#null-check Bitte auf null prüfen, bevor Methoden aufgerufen werden.",
  },
  {
    tag: "#naming",
    label: "#naming",
    snippet: "#naming Bitte sprechende Bezeichner für Variablen und Methoden wählen.",
  },
  {
    tag: "#gut-strukturiert",
    label: "#gut-strukturiert",
    snippet: "#gut-strukturiert Klar gegliederter und gut lesbarer Code!",
  },
];

export interface SpeedGraderKeyEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly target?: {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
  } | null;
}

export interface SpeedGraderNavState {
  readonly currentIndex: number;
  readonly totalCount: number;
  readonly blindMode: boolean;
}

export interface SpeedGraderNavResult {
  readonly action: "next" | "prev" | "toggle_blind" | "none";
  readonly nextIndex: number;
  readonly nextBlindMode: boolean;
}

export function isEditableEventTarget(
  target: SpeedGraderKeyEventLike["target"],
): boolean {
  if (target === null || target === undefined) {
    return false;
  }
  if (target.isContentEditable === true) {
    return true;
  }
  const tag = (target.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function resolveSpeedGraderKeyAction(
  event: SpeedGraderKeyEventLike,
  state: SpeedGraderNavState,
): SpeedGraderNavResult {
  if (
    event.ctrlKey === true ||
    event.metaKey === true ||
    event.altKey === true ||
    isEditableEventTarget(event.target)
  ) {
    return {
      action: "none",
      nextIndex: state.currentIndex,
      nextBlindMode: state.blindMode,
    };
  }

  const key = event.key.toLowerCase();
  if (key === "j") {
    const maxIndex = Math.max(0, state.totalCount - 1);
    return {
      action: "next",
      nextIndex: state.totalCount > 0 ? Math.min(maxIndex, state.currentIndex + 1) : 0,
      nextBlindMode: state.blindMode,
    };
  }
  if (key === "k") {
    return {
      action: "prev",
      nextIndex: state.totalCount > 0 ? Math.max(0, state.currentIndex - 1) : 0,
      nextBlindMode: state.blindMode,
    };
  }
  if (key === "b") {
    return {
      action: "toggle_blind",
      nextIndex: state.currentIndex,
      nextBlindMode: !state.blindMode,
    };
  }

  return {
    action: "none",
    nextIndex: state.currentIndex,
    nextBlindMode: state.blindMode,
  };
}

export function insertDidacticChip(
  currentText: string,
  chipTagOrSnippet: string,
): string {
  const chip = DIDACTIC_CHIPS.find(
    (c) => c.tag === chipTagOrSnippet || c.snippet === chipTagOrSnippet,
  );
  const textToInsert = chip !== undefined ? chip.snippet : chipTagOrSnippet;
  const trimmed = currentText.trimEnd();
  if (trimmed.length === 0) {
    return textToInsert;
  }
  return `${trimmed}\n${textToInsert}`;
}

export function buildSubmissionsUrl(
  courseId: string,
  assignmentId: string,
  blindMode: boolean,
): string {
  const params = new URLSearchParams();
  if (assignmentId.length > 0) {
    params.set("assignmentId", assignmentId);
  }
  params.set("blind", blindMode ? "1" : "0");
  return `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/submissions?${params.toString()}`;
}

export function formatBlindSubmissionLabel(zeroBasedIndex: number): string {
  return `Abgabe #${Math.max(1, zeroBasedIndex + 1)}`;
}
