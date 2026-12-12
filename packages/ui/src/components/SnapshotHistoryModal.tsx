import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { CloseIcon, HistoryIcon } from "./Icons.js";
import { useDialogFocusTrap } from "./focus-trap.js";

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

export type SnapshotHistoryListState =
  | "idle"
  | "loading"
  | "ready"
  | "error"
  | "forbidden"
  | "frozen";

export type SnapshotFileRestoreMode = "restore" | "copy";

export interface SnapshotHistoryEntry {
  readonly id?: string;
  readonly oid: string;
  readonly createdAt: string;
  readonly refKind: SnapshotRefKind;
  readonly labelDe?: string;
  readonly fileCount?: number;
  readonly changedFilePaths?: readonly string[];
  readonly files: Readonly<Record<string, string>>;
}

export interface SnapshotSummaryItem {
  readonly id: string;
  readonly oid: string;
  readonly createdAt: string;
  readonly refKind: SnapshotRefKind;
  readonly labelDe?: string;
  readonly fileCount?: number;
  readonly changedFilePaths?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
}

export interface SnapshotHistoryModalProps {
  readonly open: boolean;
  readonly snapshots: readonly SnapshotHistoryEntry[];
  readonly summaries?: readonly SnapshotSummaryItem[];
  readonly currentFiles: Readonly<Record<string, string>>;
  readonly workspaceKey?: string;
  readonly initialFilePath?: string;
  readonly readOnly?: boolean;
  readonly restoring?: boolean;
  readonly hasUnsavedChanges?: boolean;
  readonly listState?: SnapshotHistoryListState;
  readonly listError?: string | null;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly creatingSnapshot?: boolean;
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
  readonly onClose: () => void;
  readonly onRestore: (snapshotOid: string) => void;
  readonly onRestoreFile?: (
    snapshotIdOrOid: string,
    filePath: string,
    mode: SnapshotFileRestoreMode,
  ) => void | Promise<void>;
  readonly onLoadSnapshotDetail?: (
    snapshotId: string,
  ) => Promise<Readonly<Record<string, string>>>;
  readonly onLoadMore?: () => void | Promise<void>;
  readonly onRetryList?: () => void;
  readonly onCreateSnapshot?: (label?: string) => void | Promise<void>;
}

/** Maximum combined line budget for exact LCS DP before falling back to linear diff. */
export const MAX_LCS_DIFF_LINES = 2000;
/** Maximum DP cell count (`m * n`) to guarantee bounded memory (< ~2 MB) and < 5 ms runtime. */
const MAX_LCS_DP_CELLS = 400_000;
export const MAX_SNAPSHOT_LABEL_LENGTH = 80;
// eslint-disable-next-line no-control-regex
const SNAPSHOT_LABEL_CONTROL_RE = /[\x00-\x1f\x7f]+/g;

/**
 * Pure helper: sanitizes a user-entered manual snapshot label (strips control chars,
 * collapses whitespace, bounds to 80 chars).
 */
export function sanitizeSnapshotLabelInput(raw: string): string {
  return raw
    .replace(SNAPSHOT_LABEL_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SNAPSHOT_LABEL_LENGTH);
}

/**
 * Pure helper: returns the starting line index of each contiguous changed hunk
 * (`add` or `remove`) in a `LineDiffEntry[]` for "Nächste Änderung" navigation.
 */
export function findDiffHunkStartIndices(
  lines: readonly LineDiffEntry[],
): number[] {
  const indices: number[] = [];
  let inHunk = false;
  for (let i = 0; i < lines.length; i += 1) {
    const isChange = lines[i]!.kind !== "equal";
    if (isChange && !inHunk) {
      indices.push(i);
      inHunk = true;
    } else if (!isChange) {
      inHunk = false;
    }
  }
  return indices;
}

/**
 * Pure helper: computes which file paths differ between `snapshotFiles` and `currentFiles`.
 */
export function findChangedFilesBetween(
  snapshotFiles: Readonly<Record<string, string>>,
  currentFiles: Readonly<Record<string, string>>,
): string[] {
  const allPaths = new Set<string>([
    ...Object.keys(snapshotFiles),
    ...Object.keys(currentFiles),
  ]);
  const changed: string[] = [];
  for (const path of [...allPaths].sort((a, b) => a.localeCompare(b))) {
    if ((snapshotFiles[path] ?? "") !== (currentFiles[path] ?? "")) {
      changed.push(path);
    }
  }
  return changed;
}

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

type ConfirmActionState =
  | null
  | { readonly kind: "full" }
  | { readonly kind: "file_restore"; readonly filePath: string }
  | { readonly kind: "file_copy"; readonly filePath: string };

interface NormalizedSnapshotItem {
  readonly key: string;
  readonly id: string;
  readonly oid: string;
  readonly createdAt: string;
  readonly refKind: SnapshotRefKind;
  readonly labelDe?: string;
  readonly fileCount?: number;
  readonly changedFilePaths?: readonly string[];
  readonly preloadedFiles?: Readonly<Record<string, string>>;
}

/**
 * Snapshot timeline & zero-dependency line diff modal (`Refs #70`, `Refs #125`).
 * Displays chronological snapshot summaries immediately, loads selected snapshot
 * file details on-demand with stale-request guards, supports custom manual labels,
 * changed-file highlights, next-change jump, line-wrap toggle, and guarded
 * single-file restore / copy with unsaved-changes protection (0 `innerHTML`).
 */
export function SnapshotHistoryModal({
  open,
  snapshots,
  summaries,
  currentFiles,
  workspaceKey,
  initialFilePath,
  readOnly = false,
  restoring = false,
  hasUnsavedChanges = false,
  listState = "ready",
  listError = null,
  hasMore = false,
  loadingMore = false,
  creatingSnapshot = false,
  theme,
  profileId,
  motionMode,
  onClose,
  onRestore,
  onRestoreFile,
  onLoadSnapshotDetail,
  onLoadMore,
  onRetryList,
  onCreateSnapshot,
}: SnapshotHistoryModalProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedFile, setSelectedFile] = useState(initialFilePath ?? "");
  const [confirmAction, setConfirmAction] = useState<ConfirmActionState>(null);
  const [wrapLines, setWrapLines] = useState(false);
  const [activeHunkIndex, setActiveHunkIndex] = useState(-1);
  const [newLabel, setNewLabel] = useState("");
  const [detailCache, setDetailCache] = useState<
    Readonly<Record<string, Readonly<Record<string, string>>>>
  >({});
  const [detailLoadingKey, setDetailLoadingKey] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetryTick, setDetailRetryTick] = useState(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const diffScrollRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onLoadDetailRef = useRef(onLoadSnapshotDetail);
  onLoadDetailRef.current = onLoadSnapshotDetail;
  const initialFilePathRef = useRef(initialFilePath);
  initialFilePathRef.current = initialFilePath;
  const requestSeqRef = useRef(0);

  const items: readonly NormalizedSnapshotItem[] = useMemo(() => {
    if (summaries !== undefined) {
      return summaries.map((s) => ({
        key: s.id || s.oid,
        id: s.id,
        oid: s.oid,
        createdAt: s.createdAt,
        refKind: s.refKind,
        ...(s.labelDe !== undefined ? { labelDe: s.labelDe } : {}),
        ...(s.fileCount !== undefined ? { fileCount: s.fileCount } : {}),
        ...(s.changedFilePaths !== undefined
          ? { changedFilePaths: s.changedFilePaths }
          : {}),
        ...(s.files !== undefined ? { preloadedFiles: s.files } : {}),
      }));
    }
    return snapshots.map((s) => ({
      key: s.id ?? s.oid,
      id: s.id ?? s.oid,
      oid: s.oid,
      createdAt: s.createdAt,
      refKind: s.refKind,
      ...(s.labelDe !== undefined ? { labelDe: s.labelDe } : {}),
      ...(s.fileCount !== undefined ? { fileCount: s.fileCount } : {}),
      ...(s.changedFilePaths !== undefined
        ? { changedFilePaths: s.changedFilePaths }
        : {}),
      preloadedFiles: s.files,
    }));
  }, [snapshots, summaries]);

  const selectedSnapshot = items[selectedIndex] ?? items[0];
  const selectedKey = selectedSnapshot?.key ?? null;

  const selectedFiles: Readonly<Record<string, string>> | undefined =
    selectedSnapshot === undefined
      ? undefined
      : (selectedSnapshot.preloadedFiles ?? detailCache[selectedSnapshot.key]);

  const isDetailLoading =
    selectedSnapshot !== undefined &&
    selectedFiles === undefined &&
    detailLoadingKey === selectedSnapshot.key;

  // Reset modal-internal state on open or fast workspace switch to prevent stale data.
  useEffect(() => {
    requestSeqRef.current += 1;
    setSelectedIndex(0);
    setConfirmAction(null);
    setActiveHunkIndex(-1);
    setDetailCache({});
    setDetailLoadingKey(null);
    setDetailError(null);
    setNewLabel("");
    if (open && initialFilePathRef.current !== undefined) {
      setSelectedFile(initialFilePathRef.current);
    }
  }, [open, workspaceKey]);

  // Clamp selectedIndex if items shrink
  useEffect(() => {
    if (items.length > 0 && selectedIndex >= items.length) {
      setSelectedIndex(0);
    }
  }, [items.length, selectedIndex]);

  // Load selected snapshot detail on demand with monotonic stale-response guard.
  useEffect(() => {
    if (!open || selectedSnapshot === undefined) {
      return;
    }
    if (selectedFiles !== undefined) {
      setDetailLoadingKey(null);
      setDetailError(null);
      return;
    }
    const loader = onLoadDetailRef.current;
    if (loader === undefined) {
      return;
    }
    const seq = ++requestSeqRef.current;
    const snapKey = selectedSnapshot.key;
    const snapId = selectedSnapshot.id;
    setDetailLoadingKey(snapKey);
    setDetailError(null);

    void loader(snapId)
      .then((loadedFiles) => {
        if (requestSeqRef.current !== seq) {
          return;
        }
        setDetailCache((prev) => ({ ...prev, [snapKey]: loadedFiles }));
        setDetailLoadingKey(null);
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== seq) {
          return;
        }
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Details dieses Stands konnten nicht geladen werden.";
        setDetailError(message);
        setDetailLoadingKey(null);
      });
  }, [open, selectedKey, selectedFiles, selectedSnapshot, detailRetryTick]);

  const changedFilesInSelected = useMemo(() => {
    if (selectedSnapshot === undefined) {
      return [];
    }
    if (selectedFiles !== undefined) {
      return findChangedFilesBetween(selectedFiles, currentFiles);
    }
    return selectedSnapshot.changedFilePaths
      ? [...selectedSnapshot.changedFilePaths]
      : [];
  }, [currentFiles, selectedFiles, selectedSnapshot]);

  const changedFileSet = useMemo(
    () => new Set<string>(changedFilesInSelected),
    [changedFilesInSelected],
  );

  const availableFiles = useMemo(() => {
    const names = new Set<string>(Object.keys(currentFiles));
    if (selectedFiles !== undefined) {
      for (const path of Object.keys(selectedFiles)) {
        names.add(path);
      }
    } else if (selectedSnapshot?.changedFilePaths !== undefined) {
      for (const path of selectedSnapshot.changedFilePaths) {
        names.add(path);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [currentFiles, selectedFiles, selectedSnapshot]);

  const effectiveFile =
    selectedFile.length > 0 && availableFiles.includes(selectedFile)
      ? selectedFile
      : initialFilePath !== undefined && availableFiles.includes(initialFilePath)
        ? initialFilePath
        : (changedFilesInSelected[0] ?? availableFiles[0] ?? "");

  const diff = useMemo(() => {
    if (
      selectedSnapshot === undefined ||
      selectedFiles === undefined ||
      effectiveFile.length === 0
    ) {
      return computeLineDiff("", "");
    }
    const beforeText = selectedFiles[effectiveFile] ?? "";
    const afterText = currentFiles[effectiveFile] ?? "";
    return computeLineDiff(beforeText, afterText);
  }, [currentFiles, effectiveFile, selectedFiles, selectedSnapshot]);

  const hunkStartIndices = useMemo(
    () => findDiffHunkStartIndices(diff.lines),
    [diff.lines],
  );

  useEffect(() => {
    setActiveHunkIndex(-1);
  }, [selectedKey, effectiveFile]);

  const handleJumpNextChange = () => {
    if (hunkStartIndices.length === 0) {
      return;
    }
    const nextIdx = (activeHunkIndex + 1) % hunkStartIndices.length;
    setActiveHunkIndex(nextIdx);
    const targetLineIndex = hunkStartIndices[nextIdx];
    if (targetLineIndex !== undefined && diffScrollRef.current !== null) {
      const targetEl = diffScrollRef.current.querySelector(
        `[data-diff-line-index="${targetLineIndex}"]`,
      );
      if (targetEl !== null && typeof targetEl.scrollIntoView === "function") {
        targetEl.scrollIntoView({ block: "center" });
      }
    }
  };

  useDialogFocusTrap(open, dialogRef, {
    initialFocusRef: closeBtnRef,
    onEscape: () => onCloseRef.current(),
  });

  if (!open) {
    return null;
  }

  const selectedLabel =
    selectedSnapshot !== undefined
      ? (selectedSnapshot.labelDe ?? REF_KIND_LABELS_DE[selectedSnapshot.refKind])
      : "";
  const fileExistsInSelectedSnapshot =
    selectedFiles !== undefined &&
    effectiveFile.length > 0 &&
    Object.prototype.hasOwnProperty.call(selectedFiles, effectiveFile);
  const selectedFileCount =
    selectedFiles !== undefined
      ? Object.keys(selectedFiles).length
      : (selectedSnapshot?.fileCount ?? availableFiles.length);

  const renderEmptyOrStatusBody = () => {
    if (listState === "loading") {
      return (
        <div class="oide-empty-state" role="status" aria-live="polite">
          Verlauf wird geladen…
        </div>
      );
    }
    if (listState === "forbidden" || listState === "frozen") {
      return (
        <div class="oide-empty-state" role="alert">
          {listError ??
            (listState === "frozen"
              ? "Dieser Stand ist eingefroren und kann nicht verändert werden."
              : "Keine Berechtigung zum Laden des Verlaufs.")}
        </div>
      );
    }
    if (listState === "error") {
      return (
        <div class="oide-empty-state" role="alert">
          <p style={{ margin: "0 0 10px 0" }}>
            {listError ??
              "Verlauf konnte wegen eines Netzwerkfehlers nicht geladen werden."}
          </p>
          {onRetryList !== undefined && (
            <button type="button" class="oide-btn" onClick={onRetryList}>
              Erneut versuchen
            </button>
          )}
        </div>
      );
    }
    return (
      <div class="oide-empty-state">
        Noch keine Stände vorhanden. Speichere einen Snapshot, um Änderungen später vergleichen
        und wiederherstellen zu können.
      </div>
    );
  };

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
        ref={dialogRef}
        tabIndex={-1}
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

        {onCreateSnapshot !== undefined && !readOnly && (
          <form
            class="oide-topbar-group"
            style={{ marginBottom: "8px", flexWrap: "wrap", gap: "6px" }}
            onSubmit={(event) => {
              event.preventDefault();
              if (creatingSnapshot) {
                return;
              }
              const cleaned = sanitizeSnapshotLabelInput(newLabel);
              setNewLabel("");
              void onCreateSnapshot(cleaned.length > 0 ? cleaned : undefined);
            }}
          >
            <input
              type="text"
              class="oide-input"
              maxLength={MAX_SNAPSHOT_LABEL_LENGTH}
              value={newLabel}
              placeholder="Name für neuen Stand (optional)"
              aria-label="Name für neuen manuellen Stand"
              disabled={creatingSnapshot}
              style={{ flex: "1 1 180px", minWidth: "140px" }}
              onInput={(event) =>
                setNewLabel((event.currentTarget as HTMLInputElement).value)
              }
            />
            <button
              type="submit"
              class="oide-btn oide-btn--compact"
              disabled={creatingSnapshot}
            >
              {creatingSnapshot ? "Sichert…" : "Stand sichern"}
            </button>
          </form>
        )}

        {hasUnsavedChanges && !readOnly && (
          <div class="oide-notice" role="status" style={{ marginBottom: "8px" }}>
            Es gibt noch unbestätigte lokale Änderungen. Bitte zuerst speichern, bevor ein Stand
            wiederhergestellt wird.
          </div>
        )}

        {listError !== null && items.length > 0 && (
          <div
            class="oide-notice"
            role="alert"
            style={{
              marginBottom: "8px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
            }}
          >
            <span>{listError}</span>
            {onRetryList !== undefined && (
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={onRetryList}
              >
                Erneut versuchen
              </button>
            )}
          </div>
        )}

        {items.length === 0 ? (
          renderEmptyOrStatusBody()
        ) : (
          <div class="oide-history-layout">
            <div class="oide-history-timeline" role="list" aria-label="Zeitleiste der Stände">
              {items.length > 1 && (
                <label style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Zeitleiste ({selectedIndex + 1} / {items.length})
                  <input
                    type="range"
                    min={0}
                    max={items.length - 1}
                    value={selectedIndex}
                    style={{ width: "100%" }}
                    aria-label="Snapshot auf der Zeitleiste auswählen"
                    onInput={(event) => {
                      const next = Number((event.currentTarget as HTMLInputElement).value);
                      setSelectedIndex(next);
                      setConfirmAction(null);
                    }}
                  />
                </label>
              )}

              {items.map((snap, index) => {
                const active = index === selectedIndex;
                return (
                  <div key={snap.key} role="listitem">
                    <button
                      type="button"
                      class="oide-history-entry"
                      aria-current={active ? "true" : undefined}
                      onClick={() => {
                        setSelectedIndex(index);
                        setConfirmAction(null);
                      }}
                    >
                      <span style={{ fontWeight: 600, fontSize: "13px" }}>
                        {snap.labelDe ?? REF_KIND_LABELS_DE[snap.refKind]}
                      </span>
                      <span style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}>
                        {REF_KIND_LABELS_DE[snap.refKind]} · {formatTimestampDe(snap.createdAt)}
                        {snap.fileCount !== undefined ? ` · ${snap.fileCount} Dat.` : ""}
                      </span>
                    </button>
                  </div>
                );
              })}

              {hasMore && onLoadMore !== undefined && (
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  disabled={loadingMore}
                  onClick={() => void onLoadMore()}
                  style={{ width: "100%", marginTop: "6px" }}
                >
                  {loadingMore ? "Lade ältere Stände…" : "Ältere Stände laden"}
                </button>
              )}
            </div>

            <div class="oide-history-diff-pane">
              <div
                class="oide-topbar-group"
                style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}
              >
                {availableFiles.length > 1 ? (
                  <select
                    class="oide-select oide-toolbar-select"
                    aria-label="Datei für den Vergleich auswählen"
                    value={effectiveFile}
                    onChange={(event) => {
                      setSelectedFile((event.currentTarget as HTMLSelectElement).value);
                      setConfirmAction(null);
                    }}
                  >
                    {availableFiles.map((filePath) => (
                      <option key={filePath} value={filePath}>
                        {changedFileSet.has(filePath) ? `* ${filePath}` : filePath}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: "13px", fontWeight: 600 }}>{effectiveFile}</span>
                )}

                <div class="oide-topbar-group" style={{ flexWrap: "wrap", gap: "6px" }}>
                  <span class="oide-status-pill oide-status-pill--ok">
                    +{diff.addedCount}
                  </span>
                  <span class="oide-status-pill oide-status-pill--error">
                    -{diff.removedCount}
                  </span>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    disabled={hunkStartIndices.length === 0}
                    onClick={handleJumpNextChange}
                  >
                    Nächste Änderung
                  </button>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    aria-pressed={wrapLines}
                    onClick={() => setWrapLines((prev) => !prev)}
                  >
                    Zeilenumbruch
                  </button>
                </div>
              </div>

              {changedFilesInSelected.length > 0 && (
                <div
                  style={{
                    fontSize: "12px",
                    color: "var(--oide-fg-muted)",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "4px",
                    alignItems: "center",
                    margin: "4px 0",
                  }}
                  aria-label="Geänderte Dateien"
                >
                  <span>Geändert:</span>
                  {changedFilesInSelected.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      class="oide-btn oide-btn--ghost oide-btn--compact"
                      aria-pressed={effectiveFile === filePath}
                      onClick={() => {
                        setSelectedFile(filePath);
                        setConfirmAction(null);
                      }}
                    >
                      {filePath}
                    </button>
                  ))}
                </div>
              )}

              {diff.truncated && (
                <div class="oide-notice">
                  Sehr große Datei: Vereinfachter Zeilenvergleich wird angezeigt.
                </div>
              )}

              <div
                ref={diffScrollRef}
                class="oide-history-diff-scroll"
                role="region"
                aria-label="Zeilenvergleich zwischen gewähltem Stand und aktuellem Code"
                style={
                  wrapLines
                    ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }
                    : undefined
                }
              >
                {isDetailLoading ? (
                  <div class="oide-empty-state" role="status" aria-live="polite">
                    Dateiinhalte dieses Stands werden geladen…
                  </div>
                ) : detailError !== null ? (
                  <div class="oide-empty-state" role="alert">
                    <p style={{ margin: "0 0 8px 0" }}>{detailError}</p>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => setDetailRetryTick((t) => t + 1)}
                    >
                      Erneut versuchen
                    </button>
                  </div>
                ) : diff.lines.length === 0 ? (
                  <div class="oide-empty-state">Datei ist leer.</div>
                ) : (
                  diff.lines.map((line, index) => {
                    const isFocusedHunk =
                      activeHunkIndex >= 0 &&
                      hunkStartIndices[activeHunkIndex] === index;
                    const lineClass =
                      line.kind === "add"
                        ? "oide-diff-line oide-diff-line--add"
                        : line.kind === "remove"
                          ? "oide-diff-line oide-diff-line--remove"
                          : "oide-diff-line";
                    const marker =
                      line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
                    return (
                      <div
                        key={index}
                        class={lineClass}
                        data-diff-line-index={index}
                        data-diff-active={isFocusedHunk ? "true" : undefined}
                      >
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

        <div class="oide-modal-actions" style={{ flexWrap: "wrap", gap: "8px" }}>
          {confirmAction !== null && selectedSnapshot !== undefined && !readOnly ? (
            <>
              <span
                style={{
                  fontSize: "13px",
                  color: "var(--oide-fg-muted)",
                  marginRight: "auto",
                }}
              >
                {confirmAction.kind === "full"
                  ? `Gesamter Arbeitsbereich (${selectedFileCount} Dateien) wird auf „${selectedLabel}“ zurückgesetzt. Aktueller Stand wird vorher gesichert.`
                  : confirmAction.kind === "file_restore"
                    ? `Nur Datei „${confirmAction.filePath}“ wird auf „${selectedLabel}“ zurückgesetzt (+${diff.addedCount}/-${diff.removedCount}). Andere Dateien bleiben unverändert.`
                    : `Datei „${confirmAction.filePath}“ aus „${selectedLabel}“ wird als neue Kopie übernommen. Bestehende Dateien bleiben erhalten.`}
              </span>
              <button
                type="button"
                class="oide-btn"
                disabled={restoring}
                onClick={() => setConfirmAction(null)}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--primary"
                disabled={
                  restoring ||
                  (hasUnsavedChanges && confirmAction.kind !== "file_copy")
                }
                onClick={() => {
                  const action = confirmAction;
                  setConfirmAction(null);
                  if (action.kind === "full") {
                    onRestore(selectedSnapshot.oid);
                  } else if (action.kind === "file_restore") {
                    void onRestoreFile?.(
                      selectedSnapshot.id,
                      action.filePath,
                      "restore",
                    );
                  } else {
                    void onRestoreFile?.(
                      selectedSnapshot.id,
                      action.filePath,
                      "copy",
                    );
                  }
                }}
              >
                {restoring
                  ? "Wird ausgeführt…"
                  : confirmAction.kind === "file_copy"
                    ? "Kopie jetzt anlegen"
                    : "Jetzt wiederherstellen"}
              </button>
            </>
          ) : (
            <>
              <button type="button" class="oide-btn" onClick={onClose}>
                Schließen
              </button>
              {!readOnly &&
                selectedSnapshot !== undefined &&
                onRestoreFile !== undefined &&
                fileExistsInSelectedSnapshot && (
                  <>
                    <button
                      type="button"
                      class="oide-btn"
                      disabled={restoring}
                      onClick={() =>
                        setConfirmAction({
                          kind: "file_copy",
                          filePath: effectiveFile,
                        })
                      }
                    >
                      Als Kopie übernehmen
                    </button>
                    <button
                      type="button"
                      class="oide-btn"
                      disabled={restoring || hasUnsavedChanges}
                      onClick={() =>
                        setConfirmAction({
                          kind: "file_restore",
                          filePath: effectiveFile,
                        })
                      }
                    >
                      Nur diese Datei zurückholen
                    </button>
                  </>
                )}
              {!readOnly && selectedSnapshot !== undefined && (
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  disabled={restoring || hasUnsavedChanges}
                  onClick={() => setConfirmAction({ kind: "full" })}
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
