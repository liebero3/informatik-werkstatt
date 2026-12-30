import { useRef, useState } from "preact/hooks";
import type { ThemeId, UiProfileId } from "@oide/contracts";
import { CloseIcon, DialogBox } from "@oide/ui";
import {
  MAX_CHECKPOINT_LABEL_LENGTH,
  formatCheckpointTimeDe,
  type RamCheckpoint,
} from "./ram-checkpoints.js";

export interface RamCheckpointsModalProps {
  readonly open: boolean;
  readonly theme: ThemeId;
  readonly profileId: UiProfileId;
  readonly workshopLabelDe: string;
  readonly checkpoints: readonly RamCheckpoint[];
  readonly onSaveCheckpoint: (label: string) => void;
  readonly onRestoreCheckpoint: (checkpointId: string) => void;
  readonly onDeleteCheckpoint: (checkpointId: string) => void;
  readonly onClearAll: () => void;
  readonly onClose: () => void;
}

export function RamCheckpointsModal({
  open,
  theme,
  profileId,
  workshopLabelDe,
  checkpoints,
  onSaveCheckpoint,
  onRestoreCheckpoint,
  onDeleteCheckpoint,
  onClearAll,
  onClose,
}: RamCheckpointsModalProps) {
  const [labelDraft, setLabelDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  if (!open) {
    return null;
  }

  return (
    <div
      class="oide-modal-backdrop"
      data-theme={theme}
      data-profile={profileId}
      style={{ zIndex: 95 }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <DialogBox
        initialFocusRef={inputRef}
        onEscape={onClose}
        class="oide-modal"
        role="dialog"
        aria-labelledby="oide-ram-checkpoints-title"
        style={{ width: "min(560px, 100%)" }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            borderBottom: "1px solid var(--oide-border)",
            paddingBottom: "8px",
          }}
        >
          <h2 id="oide-ram-checkpoints-title" style={{ margin: 0, fontSize: "1.05rem" }}>
            Stand merken — RAM-Checkpoints ({workshopLabelDe})
          </h2>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Dialog schließen"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--oide-fg-muted)" }}>
          Zwischenstände werden ausschließlich im Arbeitsspeicher dieser Sitzung gehalten (0 Bytes
          lokaler Browser-Speicher). Zum dauerhaften Sichern nutze den Datei- oder Projekt-Export.
        </p>

        <form
          style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}
          onSubmit={(event) => {
            event.preventDefault();
            onSaveCheckpoint(labelDraft);
            setLabelDraft("");
          }}
        >
          <input
            ref={inputRef}
            type="text"
            maxLength={MAX_CHECKPOINT_LABEL_LENGTH}
            aria-label="Bezeichnung für Zwischenstand (optional)"
            placeholder="Optional: Name, z. B. „Vor Umbau“…"
            value={labelDraft}
            onInput={(e) => setLabelDraft(e.currentTarget.value)}
            class="oide-toolbar-input"
            style={{ flex: "1 1 200px", minHeight: "36px", padding: "0 10px" }}
          />
          <button type="submit" class="oide-btn oide-btn--primary oide-btn--compact">
            Stand merken
          </button>
        </form>

        {checkpoints.length === 0 ? (
          <p
            style={{
              margin: 0,
              padding: "14px",
              borderRadius: "var(--oide-radius-sm)",
              border: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
              fontSize: "0.86rem",
              color: "var(--oide-fg-muted)",
            }}
          >
            Noch kein Zwischenstand in dieser Sitzung gemerkt.
          </p>
        ) : (
          <ul
            aria-label="Gemerkte RAM-Stände"
            style={{
              listStyle: "none",
              margin: 0,
              padding: 0,
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              maxHeight: "280px",
              overflowY: "auto",
            }}
          >
            {checkpoints.map((cp) => (
              <li
                key={cp.id}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "10px 12px",
                  borderRadius: "var(--oide-radius-sm)",
                  border: "1px solid var(--oide-border)",
                  background: "var(--oide-surface-raised)",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
                  <strong style={{ fontSize: "0.9rem", overflowWrap: "anywhere" }}>
                    {cp.label}
                  </strong>
                  <span style={{ fontSize: "0.78rem", color: "var(--oide-fg-muted)" }}>
                    {formatCheckpointTimeDe(cp.createdAt)} · {cp.files.length}{" "}
                    {cp.files.length === 1 ? "Datei" : "Dateien"} ·{" "}
                    <span class="oide-code">{cp.activeFilePath}</span>
                  </span>
                </div>
                <div style={{ display: "inline-flex", gap: "6px", flexShrink: 0 }}>
                  <button
                    type="button"
                    class="oide-btn oide-btn--primary oide-btn--compact"
                    onClick={() => onRestoreCheckpoint(cp.id)}
                  >
                    Wiederherstellen
                  </button>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={() => onDeleteCheckpoint(cp.id)}
                  >
                    Löschen
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div class="oide-modal-actions">
          {checkpoints.length > 0 ? (
            <button type="button" class="oide-btn" onClick={onClearAll}>
              Alle leeren
            </button>
          ) : null}
          <button type="button" class="oide-btn" onClick={onClose}>
            Schließen
          </button>
        </div>
      </DialogBox>
    </div>
  );
}
