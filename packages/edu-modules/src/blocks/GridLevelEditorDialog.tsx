import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { GridWorldDocument } from "@oide/stage/core";
import { GridLevelEditor } from "../stage-tools/GridLevelEditor.js";
import { validateGridLevel } from "../stage-tools/grid-editor-doc.js";

export interface GridLevelEditorDialogProps {
  readonly initialLevel: GridWorldDocument;
  readonly onCancel: () => void;
  readonly onSave: (nextLevel: GridWorldDocument) => void;
}

/**
 * Native modal dialog hosting `GridLevelEditor` directly on a block program's `gridMap` (#153).
 * Uses `<dialog>` + `showModal()` so container queries in the workspace pane never clip it.
 * Strictly 0 bytes of browser storage (all drafts live in RAM).
 */
export function GridLevelEditorDialog({
  initialLevel,
  onCancel,
  onSave,
}: GridLevelEditorDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [draft, setDraft] = useState<GridWorldDocument>(initialLevel);
  const validation = validateGridLevel(draft);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const commitAndClose = (nextLevel: GridWorldDocument) => {
    onSave(nextLevel);
  };

  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog oide-blk-level-dialog"
      aria-labelledby="oide-blk-level-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <div class="oide-blk-level-header">
        <h2 id="oide-blk-level-title">Gitterwelt-Level bearbeiten</h2>
        <div class="oide-blk-level-actions">
          <button type="button" class="oide-btn" onClick={onCancel}>
            Abbrechen
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            disabled={!validation.valid}
            onClick={() => commitAndClose(draft)}
          >
            Übernehmen
          </button>
        </div>
      </div>
      <div class="oide-blk-level-body">
        <GridLevelEditor
          initialLevel={initialLevel}
          onChange={setDraft}
          onApplyToStage={commitAndClose}
        />
      </div>
    </dialog>
  );
}
