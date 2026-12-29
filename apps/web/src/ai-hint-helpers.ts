import type { AgentHintCategory, AiHintDraft, AiHintPlace } from "@oide/contracts";

/** Shared by the cockpit and the learner's view of AI hints. */

export const HINT_CATEGORY_LABELS_DE: Readonly<Record<AgentHintCategory, string>> = {
  error: "Fehler",
  requirement: "Anforderung",
  hint: "Tipp",
  praise: "Lob",
  question: "Frage",
};

export function describePlace({ filePath, startLine, endLine }: AiHintPlace): string {
  if (filePath === null) {
    return "Ganze Abgabe";
  }
  if (startLine === null) {
    return filePath;
  }
  return endLine === null || endLine === startLine
    ? `${filePath}, Zeile ${startLine}`
    : `${filePath}, Zeilen ${startLine} bis ${endLine}`;
}

export function countHints(count: number): string {
  return count === 1 ? "1 Hinweis" : `${count} Hinweise`;
}

/**
 * Whether a draft is ticked before the teacher has looked at it. A learner who has gone on working
 * may have corrected the mistake, and notes for the teacher are not meant for learners.
 */
export function isTickedAtFirst(hint: Pick<AiHintDraft, "stale" | "teacherOnly">): boolean {
  return hint.stale !== true && !hint.teacherOnly;
}
