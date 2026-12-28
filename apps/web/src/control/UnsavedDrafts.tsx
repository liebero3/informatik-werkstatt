import type { Drafts } from "./grading-drafts.js";
import type { SubmissionItem } from "./SpeedGraderPanel.js";

export interface UnsavedDraftsProps {
  readonly drafts: Drafts<unknown>;
  readonly submissions: readonly SubmissionItem[];
  readonly isLoaded: boolean;
  readonly onSelect: (submission: SubmissionItem) => void;
}

/** Everything a grading panel has not saved yet: one tap away, or at least counted. */
export function UnsavedDrafts({ drafts, submissions, isLoaded, onSelect }: UnsavedDraftsProps) {
  const listed = submissions.filter((s) => drafts[s.workspaceId] !== undefined);
  const otherCount = Object.keys(drafts).length - listed.length;
  if (listed.length + otherCount === 0) {
    return null;
  }
  return (
    <div role="group" aria-label="Nicht gespeicherte Entwürfe" class="oide-ctrl-row">
      <span class="oide-ctrl-subtitle">Nicht gespeichert:</span>
      {listed.map((s) => (
        <button
          key={s.workspaceId}
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={() => onSelect(s)}
        >
          {s.studentLabel}
        </button>
      ))}
      {otherCount > 0 ? (
        <span class="oide-ctrl-subtitle">
          {isLoaded
            ? `${otherCount} in anderen Aufgaben oder Kursen`
            : otherCount === 1
              ? "1 Entwurf"
              : `${otherCount} Entwürfe`}
        </span>
      ) : null}
    </div>
  );
}
