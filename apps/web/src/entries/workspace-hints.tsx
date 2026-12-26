import type { WorkspaceDetail, WorkspaceHints } from "@oide/contracts";
import { TieredHintsPanel } from "@oide/ui";

export type WorkspaceHelp = Pick<WorkspaceDetail, "hints" | "helpDisabled">;

/**
 * Reads the help from an answer about the workspace. The answer always holds the whole state, so
 * what is missing in it is gone.
 */
export function pickWorkspaceHelp(answer: unknown): WorkspaceHelp {
  const { hints, helpDisabled } = (answer ?? {}) as WorkspaceHelp;
  return {
    ...(hints !== undefined ? { hints } : {}),
    ...(helpDisabled !== undefined ? { helpDisabled } : {}),
  };
}

/** Why the remaining hints are locked, and when the next one opens. */
export function describeLockedHints(hints: WorkspaceHints): string | null {
  const { lockedCount, failedChecksUntilNext: missing } = hints;
  if (lockedCount === 0 || missing === undefined) {
    return null;
  }
  const remaining =
    lockedCount === 1 ? "Eine weitere Hilfe ist" : `${lockedCount} weitere Hilfen sind`;
  const checks = missing === 1 ? "noch einmal" : `noch ${missing}-mal`;
  return `${remaining} noch gesperrt. Die nächste öffnet sich, wenn „Prüfen“ ${checks} ohne Erfolg bleibt.`;
}

/** Hints of the open course assignment (#188), as far as the server has unlocked them. */
export function WorkspaceHintsSection({ hints }: { readonly hints: WorkspaceHints }) {
  return (
    <TieredHintsPanel
      headingDe="Hilfen zu dieser Aufgabe"
      hints={hints.unlocked.map(({ level, title, body }) => ({
        tier: level,
        titleDe: `Hilfe ${level}: ${title}`,
        markdown: body,
      }))}
      lockedCount={hints.lockedCount}
      lockedNoteDe={describeLockedHints(hints)}
    />
  );
}
