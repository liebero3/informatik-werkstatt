import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { CloseIcon, HistoryIcon } from "./Icons.js";

export type LineDiffKind = "equal" | "add" | "remove";

export interface LineDiffEntry {
  readonly kind: LineDiffKind;
  readonly text: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
}

export interface LineDiffResult {
  readonly lines: readonly LineDiffEntry[];
  readonly addedCount: number;
  readonly removedCount: number;
  readonly unchangedCount: number;
  /** True when the LCS cap was exceeded and a safe linear-time fallback diff was emitted. */
  readonly truncated: boolean;
}

export type SnapshotRefKind = "baseline" | "auto" | "manual" | "exam-frozen";

export interface SnapshotHistoryEntry {
  readonly oid: string;
  readonly createdAt: string;
  readonly refKind: SnapshotRefKind;
  readonly labelDe?: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface SnapshotHistoryModalProps {
  readonly open: boolean;
  readonly snapshots: readonly SnapshotHistoryEntry[];
  readonly currentFiles: Readonly<Record<string, string>>;
  readonly initialFilePath?: string;
  readonly readOnly?: boolean;
  readonly restoring?: boolean;
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
  readonly onClose: () => void;
  readonly onRestore: (snapshotOid: string) => void;
}

/** Maximum combined line budget for exact LCS DP before falling back to linear diff. */
export const MAX_LCS_DIFF_LINES = 2000;
/** Maximum DP cell count (`m * n`) to guarantee bounded memory (< ~2 MB) and < 5 ms runtime. */
const MAX_LCS_DP_CELLS = 400_000;

function splitLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  return text.split(/\r?\n/);
}

/**
 * Pure zero-dependency LCS line diff with prefix/suffix trimming and a strict
 * line/cell cap (`maxLines <= 2000`, `m * n <= 400_000`) so adversarial or very
 * large files fall back cleanly to a linear-time diff without hanging.
 */
export function computeLineDiff(
  before: string,
  after: string,
  maxLines: number = MAX_LCS_DIFF_LINES,
): LineDiffResult {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  if (oldLines.length === 0 && newLines.length === 0) {
    return {
      lines: [],
      addedCount: 0,
      removedCount: 0,
      unchangedCount: 0,
      truncated: false,
    };
  }

  // 1. Trim identical prefix and suffix in O(n) to shrink DP work on real edits.
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const oldMidStart = prefixLen;
  const oldMidEnd = oldLines.length - suffixLen;
  const newMidStart = prefixLen;
  const newMidEnd = newLines.length - suffixLen;

  const m = oldMidEnd - oldMidStart;
  const n = newMidEnd - newMidStart;

  const result: LineDiffEntry[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  for (let i = 0; i < prefixLen; i += 1) {
    result.push({
      kind: "equal",
      text: oldLines[i]!,
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    });
    unchangedCount += 1;
  }

  let truncated = false;

  if (m === 0 && n === 0) {
    // Identical files
  } else if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
    }
  } else if (oldLines.length + newLines.length > maxLines || m * n > MAX_LCS_DP_CELLS) {
    // Safe linear-time fallback when line cap or DP cell budget is exceeded.
    truncated = true;
    for (let i = 0; i < m; i += 1) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
    }
    for (let j = 0; j < n; j += 1) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
    }
  } else {
    // Exact bottom-up LCS DP using flat Int32Array
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i -= 1) {
      const oldLine = oldLines[oldMidStart + i]!;
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldLine === newLines[newMidStart + j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      const oldLine = oldLines[oldMidStart + i]!;
      const newLine = newLines[newMidStart + j]!;
      if (oldLine === newLine) {
        result.push({
          kind: "equal",
          text: oldLine,
          oldLineNumber: oldMidStart + i + 1,
          newLineNumber: newMidStart + j + 1,
        });
        unchangedCount += 1;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        result.push({
          kind: "remove",
          text: oldLine,
          oldLineNumber: oldMidStart + i + 1,
          newLineNumber: null,
        });
        removedCount += 1;
        i += 1;
      } else {
        result.push({
          kind: "add",
          text: newLine,
          oldLineNumber: null,
          newLineNumber: newMidStart + j + 1,
        });
        addedCount += 1;
        j += 1;
      }
    }

    while (i < m) {
      result.push({
        kind: "remove",
        text: oldLines[oldMidStart + i]!,
        oldLineNumber: oldMidStart + i + 1,
        newLineNumber: null,
      });
      removedCount += 1;
      i += 1;
    }

    while (j < n) {
      result.push({
        kind: "add",
        text: newLines[newMidStart + j]!,
        oldLineNumber: null,
        newLineNumber: newMidStart + j + 1,
      });
      addedCount += 1;
      j += 1;
    }
  }

  for (let s = 0; s < suffixLen; s += 1) {
    const oldIdx = oldMidEnd + s;
    const newIdx = newMidEnd + s;
    result.push({
      kind: "equal",
      text: oldLines[oldIdx]!,
      oldLineNumber: oldIdx + 1,
      newLineNumber: newIdx + 1,
    });
    unchangedCount += 1;
  }

  return {
    lines: result,
    addedCount,
    removedCount,
    unchangedCount,
    truncated,
  };
}

const REF_KIND_LABELS_DE: Readonly<Record<SnapshotRefKind, string>> = {
  baseline: "Vorlage",
  auto: "Automatisch",
  manual: "Snapshot",
  "exam-frozen": "Klausur-Abgabe",
};

function formatTimestampDe(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Snapshot timeline & zero-dependency line diff modal (`Refs #70`).
 * Displays chronological snapshots, file selector, color-coded `+`/`-` diff view
 * using `--oide-success`/`--oide-danger` tokens (0 `innerHTML`), and guarded
 * two-step restore confirmation.
 */
export function SnapshotHistoryModal({
  open,
  snapshots,
  currentFiles,
  initialFilePath,
  readOnly = false,
  restoring = false,
  theme,
  profileId,
  motionMode,
  onClose,
  onRestore,
}: SnapshotHistoryModalProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedFile, setSelectedFile] = useState(initialFilePath ?? "");
  const [confirmRestore, setConfirmRestore] = useState(false);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFilePathRef = useRef(initialFilePath);
  initialFilePathRef.current = initialFilePath;

  const selectedSnapshot = snapshots[selectedIndex] ?? snapshots[0];

  const availableFiles = useMemo(() => {
    const names = new Set<string>(Object.keys(currentFiles));
    if (selectedSnapshot !== undefined) {
      for (const path of Object.keys(selectedSnapshot.files)) {
        names.add(path);
      }
    }
    return [...names].sort();
  }, [currentFiles, selectedSnapshot]);

  const effectiveFile =
    selectedFile.length > 0 && availableFiles.includes(selectedFile)
      ? selectedFile
      : initialFilePath !== undefined && availableFiles.includes(initialFilePath)
        ? initialFilePath
        : (availableFiles[0] ?? "");

  const diff = useMemo(() => {
    if (selectedSnapshot === undefined || effectiveFile.length === 0) {
      return computeLineDiff("", "");
    }
    const beforeText = selectedSnapshot.files[effectiveFile] ?? "";
    const afterText = currentFiles[effectiveFile] ?? "";
    return computeLineDiff(beforeText, afterText);
  }, [currentFiles, effectiveFile, selectedSnapshot]);

  useEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }
    setSelectedIndex(0);
    setConfirmRestore(false);
    if (initialFilePathRef.current !== undefined) {
      setSelectedFile(initialFilePathRef.current);
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      class="oide-modal-backdrop"
      data-theme={theme}
      data-profile={profileId}
      data-motion={motionMode}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        class="oide-modal oide-history-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oide-history-modal-title"
      >
        <div class="oide-shortcut-header">
          <div class="oide-topbar-group">
            <HistoryIcon size={18} />
            <h2 id="oide-history-modal-title" style={{ margin: 0, fontSize: "1.05rem" }}>
              Verlauf &amp; Vergleich
            </h2>
            {readOnly && (
              <span class="oide-status-pill oide-status-pill--idle">Nur lesend</span>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Verlauf schließen"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        {snapshots.length === 0 ? (
          <div class="oide-empty-state">
            Noch keine Stände vorhanden. Speichere einen Snapshot, um Änderungen später vergleichen
            und wiederherstellen zu können.
          </div>
        ) : (
          <div class="oide-history-layout">
            <div class="oide-history-timeline" role="list" aria-label="Zeitleiste der Stände">
              {snapshots.length > 1 && (
                <label style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Zeitleiste ({selectedIndex + 1} / {snapshots.length})
                  <input
                    type="range"
                    min={0}
                    max={snapshots.length - 1}
                    value={selectedIndex}
                    style={{ width: "100%" }}
                    aria-label="Snapshot auf der Zeitleiste auswählen"
                    onInput={(event) => {
                      const next = Number((event.currentTarget as HTMLInputElement).value);
                      setSelectedIndex(next);
                      setConfirmRestore(false);
                    }}
                  />
                </label>
              )}

              {snapshots.map((snap, index) => {
                const active = index === selectedIndex;
                return (
                  <div key={snap.oid} role="listitem">
                    <button
                      type="button"
                      class="oide-history-entry"
                      aria-current={active ? "true" : undefined}
                      onClick={() => {
                        setSelectedIndex(index);
                        setConfirmRestore(false);
                      }}
                    >
                      <span style={{ fontWeight: 600, fontSize: "13px" }}>
                        {snap.labelDe ?? REF_KIND_LABELS_DE[snap.refKind]}
                      </span>
                      <span style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}>
                        {REF_KIND_LABELS_DE[snap.refKind]} · {formatTimestampDe(snap.createdAt)}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>

            <div class="oide-history-diff-pane">
              <div class="oide-topbar-group" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                {availableFiles.length > 1 ? (
                  <select
                    class="oide-select oide-toolbar-select"
                    aria-label="Datei für den Vergleich auswählen"
                    value={effectiveFile}
                    onChange={(event) =>
                      setSelectedFile((event.currentTarget as HTMLSelectElement).value)
                    }
                  >
                    {availableFiles.map((filePath) => (
                      <option key={filePath} value={filePath}>
                        {filePath}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: "13px", fontWeight: 600 }}>{effectiveFile}</span>
                )}

                <div class="oide-topbar-group">
                  <span class="oide-status-pill oide-status-pill--ok">
                    +{diff.addedCount}
                  </span>
                  <span class="oide-status-pill oide-status-pill--error">
                    -{diff.removedCount}
                  </span>
                </div>
              </div>

              {diff.truncated && (
                <div class="oide-notice">
                  Sehr große Datei: Vereinfachter Zeilenvergleich wird angezeigt.
                </div>
              )}

              <div
                class="oide-history-diff-scroll"
                role="region"
                aria-label="Zeilenvergleich zwischen gewähltem Stand und aktuellem Code"
              >
                {diff.lines.length === 0 ? (
                  <div class="oide-empty-state">Datei ist leer.</div>
                ) : (
                  diff.lines.map((line, index) => {
                    const lineClass =
                      line.kind === "add"
                        ? "oide-diff-line oide-diff-line--add"
                        : line.kind === "remove"
                          ? "oide-diff-line oide-diff-line--remove"
                          : "oide-diff-line";
                    const marker =
                      line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
                    return (
                      <div key={index} class={lineClass}>
                        <span class="oide-diff-ln">{line.oldLineNumber ?? ""}</span>
                        <span class="oide-diff-ln">{line.newLineNumber ?? ""}</span>
                        <span class="oide-diff-marker">{marker}</span>
                        <span>{line.text}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}

        <div class="oide-modal-actions">
          {confirmRestore && selectedSnapshot !== undefined && !readOnly ? (
            <>
              <span style={{ fontSize: "13px", color: "var(--oide-fg-muted)", marginRight: "auto" }}>
                Aktuellen Stand vorher sichern und diesen Stand laden?
              </span>
              <button
                type="button"
                class="oide-btn"
                disabled={restoring}
                onClick={() => setConfirmRestore(false)}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--primary"
                disabled={restoring}
                onClick={() => {
                  setConfirmRestore(false);
                  onRestore(selectedSnapshot.oid);
                }}
              >
                {restoring ? "Wird wiederhergestellt…" : "Jetzt wiederherstellen"}
              </button>
            </>
          ) : (
            <>
              <button type="button" class="oide-btn" onClick={onClose}>
                Schließen
              </button>
              {!readOnly && selectedSnapshot !== undefined && (
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  disabled={restoring}
                  onClick={() => setConfirmRestore(true)}
                >
                  Wiederherstellen
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
