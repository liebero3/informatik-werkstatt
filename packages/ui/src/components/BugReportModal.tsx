import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  BugCategory,
  CreateBugReportResponse,
  DiagnosticItem,
  EnvSummary,
  ModuleKind,
} from "@oide/contracts";
import type {
  KnownPiiIdentifiers,
  ReproCaptureService,
  ReproSourceFile,
} from "@oide/client-core";

export interface BugReportModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly reproService: ReproCaptureService;
  readonly env: EnvSummary;
  readonly moduleKind: ModuleKind;
  readonly files: readonly ReproSourceFile[];
  readonly diagnostics: readonly DiagnosticItem[];
  readonly examMode?: boolean;
  readonly initialCategory?: Exclude<BugCategory, "auto_ice">;
  readonly knownIdentifiers?: KnownPiiIdentifiers;
  readonly onSubmitted?: (response: CreateBugReportResponse) => void;
}

interface CategoryTile {
  readonly id: Exclude<BugCategory, "auto_ice">;
  readonly titleDe: string;
  readonly subtitleDe: string;
}

const BUG_CATEGORY_TILES: readonly CategoryTile[] = [
  {
    id: "compiler_wrong",
    titleDe: "Compiler liegt falsch",
    subtitleDe: "Gültiger Code wird abgelehnt oder Fehlermeldung stimmt nicht.",
  },
  {
    id: "runtime_bug",
    titleDe: "Laufzeit- oder Bühnenfehler",
    subtitleDe: "Ausführung hängt, stürzt ab oder zeigt falsches Ergebnis.",
  },
  {
    id: "editor_ui_ipad",
    titleDe: "Editor / iPad-Bedienung",
    subtitleDe: "Tastatur, Touch, Vollbild oder Anzeige funktioniert nicht.",
  },
  {
    id: "other",
    titleDe: "Sonstiges Problem",
    subtitleDe: "Anderer technischer Fehler in der Lernumgebung.",
  },
] as const;

const UNDO_WINDOW_MS = 5_000;

/**
 * 2-Second 1-Click Bug Report Modal with PII-scrubbed `ReproBundleV1` preview,
 * exam quarantine notice, and a 5-second Undo toast calling `reproService.undoReport()`.
 */
export function BugReportModal({
  open,
  onClose,
  reproService,
  env,
  moduleKind,
  files,
  diagnostics,
  examMode = false,
  initialCategory = "compiler_wrong",
  knownIdentifiers,
  onSubmitted,
}: BugReportModalProps) {
  const [category, setCategory] =
    useState<Exclude<BugCategory, "auto_ice">>(initialCategory);
  const [note, setNote] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorDe, setErrorDe] = useState<string | null>(null);
  const [undoToast, setUndoToast] = useState<CreateBugReportResponse | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) {
        clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const previewRequest = useMemo(() => {
    if (!open) {
      return null;
    }
    try {
      return reproService.buildRequest({
        category,
        ...(note.trim().length > 0 ? { summary: note.trim() } : {}),
        env,
        moduleKind,
        files,
        diagnostics,
        examMode,
        ...(knownIdentifiers !== undefined ? { knownIdentifiers } : {}),
      });
    } catch {
      return null;
    }
  }, [
    category,
    diagnostics,
    env,
    examMode,
    files,
    knownIdentifiers,
    moduleKind,
    note,
    open,
    reproService,
  ]);

  const handleSubmit = useCallback(async () => {
    if (previewRequest === null || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorDe(null);
    try {
      const response = await reproService.submitReport(previewRequest);
      onSubmitted?.(response);
      setUndoToast(response);
      setNote("");
      onClose();
      if (undoTimerRef.current !== null) {
        clearTimeout(undoTimerRef.current);
      }
      undoTimerRef.current = setTimeout(() => {
        setUndoToast(null);
        undoTimerRef.current = null;
      }, UNDO_WINDOW_MS);
    } catch {
      setErrorDe("Meldung konnte gerade nicht gesendet werden. Bitte erneut versuchen.");
    } finally {
      setSubmitting(false);
    }
  }, [onClose, onSubmitted, previewRequest, reproService, submitting]);

  const handleUndo = useCallback(async () => {
    if (undoToast === null) {
      return;
    }
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const pending = undoToast;
    setUndoToast(null);
    try {
      await reproService.undoReport(pending.publicId, pending.undoToken);
    } catch {
      // Undo window may already have expired server-side.
    }
  }, [reproService, undoToast]);

  return (
    <>
      {open && (
        <div
          class="oide-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="oide-bug-modal-title"
        >
          <div class="oide-modal">
            <div class="oide-topbar-group" style={{ justifyContent: "space-between" }}>
              <h2 id="oide-bug-modal-title" style={{ margin: 0 }}>
                Problem anonym melden
              </h2>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                aria-label="Dialog schließen"
                onClick={onClose}
              >
                ✕
              </button>
            </div>

            {examMode && (
              <div class="oide-notice" role="status">
                <strong>Klausur-Quarantäne aktiv:</strong> Diese Meldung wird isoliert
                gespeichert und erst nach Freigabe der Klausur ausgewertet. Keine Namen
                oder Sitzungs-IDs werden übertragen.
              </div>
            )}

            <div class="oide-bug-tiles" role="group" aria-label="Problemkategorie wählen">
              {BUG_CATEGORY_TILES.map((tile) => (
                <button
                  key={tile.id}
                  type="button"
                  class="oide-bug-tile"
                  aria-pressed={category === tile.id}
                  onClick={() => setCategory(tile.id)}
                >
                  <strong>{tile.titleDe}</strong>
                  <span style={{ fontSize: "0.85em", color: "var(--oide-fg-muted)" }}>
                    {tile.subtitleDe}
                  </span>
                </button>
              ))}
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span>Optional: 1 kurzer Satz (ohne Namen)</span>
              <input
                type="text"
                maxLength={200}
                value={note}
                placeholder="z. B. Bei der Schleife hängt der Debugger in Zeile 12"
                onInput={(event) => setNote(event.currentTarget.value)}
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--oide-radius-sm)",
                  border: "1px solid var(--oide-border)",
                  background: "var(--oide-surface-raised)",
                }}
              />
            </label>

            <details
              open={previewOpen}
              onToggle={(event) => setPreviewOpen(event.currentTarget.open)}
            >
              <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                Anonymisierte Vorschau (ReproBundleV1, 0 PII)
              </summary>
              <pre
                class="oide-code"
                style={{
                  maxHeight: "180px",
                  overflow: "auto",
                  padding: "8px",
                  background: "var(--oide-surface-sunken)",
                  borderRadius: "var(--oide-radius-sm)",
                  border: "1px solid var(--oide-border)",
                }}
              >
                {previewRequest !== null
                  ? JSON.stringify(previewRequest.reproBundle, null, 2)
                  : "Vorschau nicht verfügbar."}
              </pre>
            </details>

            {errorDe !== null && (
              <div role="alert" style={{ color: "var(--oide-danger)", fontWeight: 500 }}>
                {errorDe}
              </div>
            )}

            <div
              class="oide-topbar-group"
              style={{ justifyContent: "flex-end", gap: "8px" }}
            >
              <button type="button" class="oide-btn" onClick={onClose}>
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--primary"
                disabled={submitting || previewRequest === null}
                onClick={() => void handleSubmit()}
              >
                {submitting ? "Wird gesendet…" : "Anonym senden"}
              </button>
            </div>
          </div>
        </div>
      )}

      {undoToast !== null && (
        <div class="oide-toast" role="status" aria-live="polite">
          <span>Meldung {undoToast.publicId} gesendet.</span>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={() => void handleUndo()}
          >
            Rückgängig (5 s)
          </button>
        </div>
      )}
    </>
  );
}
