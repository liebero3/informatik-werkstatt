import { useLayoutEffect, useRef } from "preact/hooks";
import { ParsonsWidget } from "@oide/ui";
import type { AutoParsonsResult } from "./to-parsons.js";
import type { BlocksPythonHandoffBundle } from "./to-python-handoff.js";

export interface BlocksParsonsDialogProps {
  readonly result: AutoParsonsResult;
  /** Optional one-way transition into Python once the pupil solved the code puzzle. */
  readonly onOpenInPython?: () => void;
  readonly onClose: () => void;
}

/**
 * Native modal dialog hosting the client-side 2D Parsons puzzle generated from the pupil's own
 * block program. Uses `<dialog>` (like `ReplaceProgramDialog`) so CSS container queries on the
 * blocks pane never trap the overlay.
 */
export function BlocksParsonsDialog({
  result,
  onOpenInPython,
  onClose,
}: BlocksParsonsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    dialogRef.current?.showModal?.();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog oide-blk-bridge-dialog"
      aria-labelledby="oide-blk-parsons-title"
      onClose={onClose}
    >
      <div class="oide-blk-dialog-head">
        <h2 id="oide-blk-parsons-title">
          {result.ok ? result.titleDe : "Als Code-Puzzle üben"}
        </h2>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={() => {
            if (dialogRef.current?.open) {
              dialogRef.current.close();
            } else {
              onClose();
            }
          }}
        >
          Schließen
        </button>
      </div>
      {result.ok ? (
        <>
          <p class="oide-blk-dialog-intro">
            Ordne die Python-Zeilen deines eigenen Blockprogramms in der richtigen Reihenfolge und
            Einrückung — sortiere Ablenker-Zeilen aus. Dein Blockprogramm bleibt unverändert.
          </p>
          {result.noteDe !== undefined ? (
            <p role="note" class="oide-card oide-card--warning oide-blk-dialog-note">
              {result.noteDe}
            </p>
          ) : null}
          <ParsonsWidget
            titleDe={result.titleDe}
            blocks={result.blocks}
            initialOrder={result.initialOrder}
            maxIndent={result.maxIndent}
            {...(onOpenInPython !== undefined
              ? {
                  onOpenInEditor: () => {
                    if (dialogRef.current?.open) {
                      dialogRef.current.close();
                    } else {
                      onClose();
                    }
                    onOpenInPython();
                  },
                }
              : {})}
          />
        </>
      ) : (
        <div class="oide-stack">
          <p role="status" class="oide-card oide-card--warning oide-blk-dialog-note">
            {result.reasonDe}
          </p>
          <div class="oide-modal-actions">
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              onClick={() => {
                if (dialogRef.current?.open) {
                  dialogRef.current.close();
                } else {
                  onClose();
                }
              }}
            >
              Verstanden
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

export interface BlocksPythonHandoffDialogProps {
  readonly bundle: BlocksPythonHandoffBundle;
  readonly followUpTitleDe?: string;
  readonly onCancel: () => void;
  readonly onConfirm: (bundle: BlocksPythonHandoffBundle) => void;
}

/**
 * Confirmation & honest preview dialog for the one-way "In Python weiterbearbeiten" transition.
 */
export function BlocksPythonHandoffDialog({
  bundle,
  followUpTitleDe,
  onCancel,
  onConfirm,
}: BlocksPythonHandoffDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    dialogRef.current?.showModal?.();
  }, []);

  const previewLines = bundle.mainPy.trimEnd().split("\n");
  const previewText =
    previewLines.length > 14
      ? `${previewLines.slice(0, 14).join("\n")}\n# … (${previewLines.length - 14} weitere Zeilen)`
      : bundle.mainPy.trimEnd();

  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog oide-blk-bridge-dialog"
      role="alertdialog"
      aria-labelledby="oide-blk-handoff-title"
      aria-describedby="oide-blk-handoff-desc"
      onClose={onCancel}
    >
      <h2 id="oide-blk-handoff-title">In Python weiterbearbeiten</h2>
      <p id="oide-blk-handoff-desc">
        {followUpTitleDe !== undefined
          ? `Dein Blockprogramm wird als Python-Code in die Folgeaufgabe „${followUpTitleDe}“ übernommen. Dein Blockoriginal bleibt unverändert erhalten.`
          : "Es wird ein eigenständiger Python-Entwurf aus deinem Blockprogramm erzeugt. Dein Blockoriginal bleibt unverändert erhalten."}
      </p>
      <p class="oide-blk-handoff-files">
        <strong>Übertragene Dateien:</strong>{" "}
        {bundle.files.map((file) => file.path).join(" · ")}
      </p>
      {bundle.warnings.length > 0 ? (
        <div role="note" class="oide-card oide-card--warning oide-blk-dialog-note">
          <strong>
            {bundle.isExact
              ? "Hinweis zur Übertragung:"
              : "Sinngemäß / noch nicht direkt 1:1 übertragbar:"}
          </strong>
          <ul class="oide-blk-handoff-warnings">
            {bundle.warnings.map((warning) => (
              <li key={warning.kind}>{warning.messageDe}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <pre class="oide-code oide-console-pre oide-blk-handoff-preview" tabIndex={0}>
        {previewText}
      </pre>
      <div class="oide-modal-actions">
        <button
          type="button"
          class="oide-btn"
          onClick={() => {
            if (dialogRef.current?.open) {
              dialogRef.current.close();
            } else {
              onCancel();
            }
          }}
        >
          Abbrechen
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--primary"
          onClick={() => {
            if (dialogRef.current?.open) {
              dialogRef.current.close();
            }
            onConfirm(bundle);
          }}
        >
          In Python öffnen
        </button>
      </div>
    </dialog>
  );
}
