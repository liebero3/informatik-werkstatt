import { useEffect, useMemo, useRef } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { CloseIcon } from "./Icons.js";
import { useDialogFocusTrap } from "./focus-trap.js";
import { computeLineDiff } from "./line-diff.js";

/** `both` keeps the other version in the file and the own text as a copy. */
export type SaveConflictChoice = "mine" | "other" | "both";

export interface SaveConflictDialogProps {
  readonly filePath: string;
  /** Both versions to compare; `null` for blocks and diagrams, whose data nobody can read. */
  readonly texts: { readonly own: string; readonly other: string } | null;
  /** Set for text that was found in this browser when the task was opened. */
  readonly ownTime?: string;
  readonly otherTime?: string;
  readonly canKeepBoth: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
  readonly onChoose: (choice: SaveConflictChoice) => void;
  readonly onLater: () => void;
}

export interface MarkedLine {
  readonly text: string;
  readonly isOnlyHere: boolean;
}

/** The lines of both versions; those the other version does not have are marked. */
export function markDifferentLines(
  ownText: string,
  otherText: string,
): { readonly own: readonly MarkedLine[]; readonly other: readonly MarkedLine[] } {
  const { lines } = computeLineDiff(otherText, ownText);
  const pick = (missing: "add" | "remove") =>
    lines
      .filter((line) => line.kind !== missing)
      .map((line) => ({ text: line.text, isOnlyHere: line.kind !== "equal" }));
  return { own: pick("remove"), other: pick("add") };
}

/** Asks which of two versions of a file counts. Nothing is lost while it is open or put off. */
export function SaveConflictDialog({
  filePath,
  texts,
  ownTime,
  otherTime,
  canKeepBoth,
  busy,
  error,
  theme,
  profileId,
  motionMode,
  onChoose,
  onLater,
}: SaveConflictDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // It can open while someone is typing: the first focus must not be on a button.
  const versionsRef = useRef<HTMLDivElement | null>(null);
  const later = () => {
    if (!busy) {
      onLater();
    }
  };
  useDialogFocusTrap(true, dialogRef, { initialFocusRef: versionsRef, onEscape: later });

  const marked = useMemo(
    () => (texts !== null ? markDifferentLines(texts.own, texts.other) : null),
    [texts?.other, texts?.own],
  );
  useEffect(() => {
    for (const pane of dialogRef.current?.querySelectorAll(".oide-conflict-text") ?? []) {
      const first = pane.querySelector("mark");
      if (first !== null) {
        pane.scrollTop = first.offsetTop - (pane as HTMLElement).offsetTop - 30;
      }
    }
  }, [marked]);

  const renderVersion = (
    title: string,
    time: string | undefined,
    lines: readonly MarkedLine[] | undefined,
    choice: SaveConflictChoice,
    action: string,
    consequence: string,
  ) => (
    <section class="oide-conflict-version" aria-label={title}>
      <h3>
        {title}
        {time !== undefined ? (
          <span style={{ fontWeight: 400, color: "var(--oide-fg-muted)" }}> · {time}</span>
        ) : null}
      </h3>
      {lines !== undefined ? (
        <div class="oide-conflict-text" role="group" aria-label={`${title}: Inhalt`} tabIndex={0}>
          {lines.map((line, index) =>
            line.isOnlyHere ? (
              <mark key={index}>{line.text}</mark>
            ) : (
              <div key={index}>{line.text}</div>
            ),
          )}
        </div>
      ) : null}
      <button type="button" class="oide-btn" disabled={busy} onClick={() => onChoose(choice)}>
        {action}
      </button>
      <span style={{ fontSize: "0.85rem", color: "var(--oide-fg-muted)" }}>{consequence}</span>
    </section>
  );

  return (
    <div
      class="oide-modal-backdrop"
      data-theme={theme}
      data-profile={profileId}
      data-motion={motionMode}
    >
      <div
        ref={dialogRef}
        class="oide-modal oide-history-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oide-conflict-title"
        aria-describedby="oide-conflict-intro"
      >
        <div class="oide-shortcut-header">
          <h2
            id="oide-conflict-title"
            style={{ margin: 0, fontSize: "1.05rem", overflowWrap: "anywhere" }}
          >
            Zwei Fassungen von „{filePath}“
          </h2>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Später entscheiden"
            disabled={busy}
            onClick={later}
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <p id="oide-conflict-intro" style={{ margin: 0 }}>
          Gespeichert ist eine andere Fassung dieser Datei, zum Beispiel aus einem zweiten Tab, von
          einem anderen Gerät oder ein früherer Stand von dir. Welche Fassung soll gelten?
          {texts !== null ? " Unterschiede sind markiert." : ""}
        </p>
        <div
          ref={versionsRef}
          class="oide-conflict-versions"
          role="group"
          aria-label="Beide Fassungen"
          tabIndex={0}
        >
          {renderVersion(
            "Deine Fassung hier",
            ownTime,
            marked?.own,
            "mine",
            "Meine Fassung behalten",
            "Die andere Fassung findest du danach im Verlauf.",
          )}
          {renderVersion(
            "Andere Fassung",
            otherTime,
            marked?.other,
            "other",
            "Andere Fassung übernehmen",
            "Deine Fassung hier wird verworfen.",
          )}
        </div>
        {error !== null ? (
          <div class="oide-notice" role="alert">
            {error}
          </div>
        ) : null}
        <div class="oide-modal-actions">
          {canKeepBoth ? (
            <button type="button" class="oide-btn" disabled={busy} onClick={() => onChoose("both")}>
              Andere übernehmen, meine als Kopie behalten
            </button>
          ) : null}
          <button type="button" class="oide-btn" disabled={busy} onClick={later}>
            Später entscheiden
          </button>
        </div>
      </div>
    </div>
  );
}
