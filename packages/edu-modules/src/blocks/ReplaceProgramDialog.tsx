import { useLayoutEffect, useRef } from "preact/hooks";

export interface ReplaceProgramDialogProps {
  readonly templateLabelDe: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/**
 * Asks before a template replaces the pupil's blocks. Same look and wording as the other
 * confirmations (`oide-modal`), but a native dialog: the workspace pane is a query container and
 * would trap a `position: fixed` overlay. The browser keeps the focus inside and handles Escape.
 */
export function ReplaceProgramDialog({
  templateLabelDe,
  onCancel,
  onConfirm,
}: ReplaceProgramDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => dialogRef.current?.showModal(), []);
  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog"
      role="alertdialog"
      aria-labelledby="oide-blk-replace-title"
      aria-describedby="oide-blk-replace-desc"
      onClose={onCancel}
    >
      <h2 id="oide-blk-replace-title">Dein Programm durch die Vorlage ersetzen?</h2>
      <p id="oide-blk-replace-desc">
        Alle Bausteine in deinem Programm werden gelöscht. Danach steht hier die Vorlage „
        {templateLabelDe}“.
      </p>
      <div class="oide-modal-actions">
        <button type="button" class="oide-btn" onClick={() => dialogRef.current?.close()}>
          Abbrechen
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--danger"
          onClick={() => {
            dialogRef.current?.close();
            onConfirm();
          }}
        >
          Programm ersetzen
        </button>
      </div>
    </dialog>
  );
}
