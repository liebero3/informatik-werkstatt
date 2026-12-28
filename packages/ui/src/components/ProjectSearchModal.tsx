import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  SearchIcon,
} from "./Icons.js";
import { useDialogFocusTrap } from "./focus-trap.js";
import {
  applyProjectReplace,
  applyProjectReplaceUndo,
  getAdjacentMatchIndex,
  previewProjectReplace,
  searchProjectFiles,
  type ProjectReplaceExecution,
  type ProjectReplacePreview,
  type ProjectReplaceUndoEntry,
  type ProjectSearchMatch,
  type ProjectSearchResult,
  type ProjectSearchScope,
  type SearchableProjectFile,
} from "./project-search.js";

export interface ProjectSearchModalProps {
  readonly open: boolean;
  readonly files: readonly SearchableProjectFile[];
  readonly activeFilePath?: string;
  /** Whether replacements are allowed (false in read-only, exam, or pair-navigator mode). */
  readonly canReplace?: boolean;
  readonly replaceDisabledReasonDe?: string;
  readonly initialQuery?: string;
  readonly initialScope?: ProjectSearchScope;
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
  readonly onClose: () => void;
  readonly onJumpToMatch?: (match: ProjectSearchMatch) => void;
  /** Called with updated files and execution metadata whenever a replace or undo is applied. */
  readonly onApplyFiles?: (
    nextFiles: readonly SearchableProjectFile[],
    meta: { readonly kind: "replace" | "undo"; readonly execution?: ProjectReplaceExecution },
  ) => void;
}

/**
 * Accessible project-wide & single-file search and safe replace modal (#120).
 * Searches unsaved in-memory buffers, previews affected files & skipped locked matches,
 * respects `canReplace` (read-only / exam / navigator rules), and supports 1-click undo.
 */
export function ProjectSearchModal({
  open,
  files,
  activeFilePath,
  canReplace = true,
  replaceDisabledReasonDe = "Ersetzen ist im schreibgeschützten Modus oder während einer Klausur deaktiviert.",
  initialQuery = "",
  initialScope = "project",
  theme,
  profileId,
  motionMode,
  onClose,
  onJumpToMatch,
  onApplyFiles,
}: ProjectSearchModalProps) {
  const [query, setQuery] = useState<string>(initialQuery);
  const [replacement, setReplacement] = useState<string>("");
  const [scope, setScope] = useState<ProjectSearchScope>(initialScope);
  const [caseSensitive, setCaseSensitive] = useState<boolean>(false);
  const [wholeWord, setWholeWord] = useState<boolean>(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [lastUndoSnapshot, setLastUndoSnapshot] = useState<readonly ProjectReplaceUndoEntry[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useDialogFocusTrap(open, dialogRef, {
    initialFocusRef: searchInputRef,
    onEscape: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (!open) {
      return;
    }
    if (initialQuery.length > 0) {
      setQuery(initialQuery);
    }
    setActiveMatchIndex(0);
    setStatusMessage(null);
  }, [initialQuery, open]);

  const effectiveScope: ProjectSearchScope =
    scope === "current-file" && activeFilePath === undefined ? "project" : scope;

  const searchResult = useMemo<ProjectSearchResult>(() => {
    if (!open || query.length === 0) {
      return {
        query: "",
        matches: [],
        matchedFileCount: 0,
        truncated: false,
      };
    }
    return searchProjectFiles(files, query, {
      scope: effectiveScope,
      ...(activeFilePath !== undefined ? { activeFilePath } : {}),
      caseSensitive,
      wholeWord,
    });
  }, [activeFilePath, caseSensitive, effectiveScope, files, open, query, wholeWord]);

  const replacePreview = useMemo<ProjectReplacePreview>(() => {
    if (!open || !canReplace || query.length === 0) {
      return {
        totalMatches: 0,
        replaceableMatches: 0,
        skippedMatches: 0,
        affectedFiles: [],
        skippedFiles: [],
        truncated: false,
      };
    }
    return previewProjectReplace(files, query, {
      scope: effectiveScope,
      ...(activeFilePath !== undefined ? { activeFilePath } : {}),
      caseSensitive,
      wholeWord,
    });
  }, [activeFilePath, canReplace, caseSensitive, effectiveScope, files, open, query, wholeWord]);

  useEffect(() => {
    if (searchResult.matches.length === 0) {
      setActiveMatchIndex(-1);
    } else if (activeMatchIndex < 0 || activeMatchIndex >= searchResult.matches.length) {
      setActiveMatchIndex(0);
    }
  }, [activeMatchIndex, searchResult.matches.length]);

  if (!open) {
    return null;
  }

  const jumpToIndex = (nextIdx: number) => {
    if (nextIdx < 0 || nextIdx >= searchResult.matches.length) {
      return;
    }
    setActiveMatchIndex(nextIdx);
    const match = searchResult.matches[nextIdx];
    if (match !== undefined) {
      onJumpToMatch?.(match);
    }
  };

  const stepMatch = (direction: "next" | "prev") => {
    const nextIdx = getAdjacentMatchIndex(searchResult.matches.length, activeMatchIndex, direction);
    if (nextIdx !== -1) {
      jumpToIndex(nextIdx);
    }
  };

  const handleReplaceAll = () => {
    if (!canReplace || onApplyFiles === undefined || query.length === 0) {
      return;
    }
    const execution = applyProjectReplace(files, query, replacement, {
      scope: effectiveScope,
      ...(activeFilePath !== undefined ? { activeFilePath } : {}),
      caseSensitive,
      wholeWord,
      canReplace,
    });
    if (execution.replacedCount === 0) {
      setStatusMessage("Keine änderbaren Treffer zum Ersetzen gefunden.");
      return;
    }
    setLastUndoSnapshot(execution.undoSnapshot);
    const skippedCount = execution.skippedFiles.reduce((sum, f) => sum + f.matchCount, 0);
    const skippedNote = skippedCount > 0 ? ` · ${skippedCount} Treffer übersprungen (gesperrt)` : "";
    setStatusMessage(
      `${execution.replacedCount} Treffer in ${execution.changedFiles.length} Datei(en) ersetzt${skippedNote}.`,
    );
    onApplyFiles(execution.updatedFiles, { kind: "replace", execution });
  };

  const handleUndoReplace = () => {
    if (!canReplace || lastUndoSnapshot.length === 0 || onApplyFiles === undefined) {
      return;
    }
    const undoResult = applyProjectReplaceUndo(files, lastUndoSnapshot, { canReplace });
    setLastUndoSnapshot([]);
    if (undoResult.restoredCount === 0 && undoResult.skippedFiles.length > 0) {
      setStatusMessage(
        `Rückgängig übersprungen: ${undoResult.skippedFiles.map((f) => `${f.path} (${f.reasonDe})`).join(", ")}.`,
      );
      return;
    }
    const skippedNote =
      undoResult.skippedFiles.length > 0
        ? ` · Übersprungen: ${undoResult.skippedFiles.map((f) => `${f.path} (${f.reasonDe})`).join(", ")}`
        : "";
    setStatusMessage(
      `Ersetzen in ${undoResult.restoredCount} Datei(en) rückgängig gemacht${skippedNote}.`,
    );
    if (undoResult.restoredCount > 0) {
      onApplyFiles(undoResult.updatedFiles, { kind: "undo" });
    }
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
        class="oide-modal oide-search-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oide-project-search-title"
      >
        <div class="oide-shortcut-header">
          <h2 id="oide-project-search-title" style={{ margin: 0, fontSize: "1.05rem" }}>
            Suchen &amp; Ersetzen
          </h2>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Suche schließen"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        {/* Scope switcher */}
        <div class="oide-search-controls-row">
          <div class="oide-segmented oide-search-scope" role="group" aria-label="Suchbereich">
            <button
              type="button"
              class="oide-tab"
              aria-selected={effectiveScope === "project"}
              aria-pressed={effectiveScope === "project"}
              onClick={() => setScope("project")}
            >
              Ganzes Projekt ({files.length})
            </button>
            {activeFilePath !== undefined ? (
              <button
                type="button"
                class="oide-tab"
                aria-selected={effectiveScope === "current-file"}
                aria-pressed={effectiveScope === "current-file"}
                onClick={() => setScope("current-file")}
              >
                Aktuelle Datei
              </button>
            ) : null}
          </div>

          <div class="oide-search-toggles">
            <label class="oide-checkbox">
              <input
                type="checkbox"
                checked={caseSensitive}
                onChange={(e) => setCaseSensitive(e.currentTarget.checked)}
              />
              <span>Groß-/Kleinschreibung</span>
            </label>
            <label class="oide-checkbox">
              <input
                type="checkbox"
                checked={wholeWord}
                onChange={(e) => setWholeWord(e.currentTarget.checked)}
              />
              <span>Ganzes Wort</span>
            </label>
          </div>
        </div>

        {/* Search input & prev/next navigation */}
        <div class="oide-search-input-row">
          <div class="oide-search-field">
            <SearchIcon size={15} />
            <input
              ref={searchInputRef}
              type="text"
              class="oide-palette-input"
              aria-label="Suchbegriff"
              placeholder="Text im Code suchen…"
              value={query}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setActiveMatchIndex(0);
                setStatusMessage(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepMatch(e.shiftKey ? "prev" : "next");
                }
              }}
            />
          </div>

          <div class="oide-search-nav-group">
            <span class="oide-search-counter" aria-live="polite">
              {query.length === 0
                ? "0 Treffer"
                : searchResult.matches.length === 0
                  ? "Keine Treffer"
                  : `${activeMatchIndex + 1} / ${searchResult.matches.length}${searchResult.truncated ? "+" : ""}`}
            </span>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--icon"
              aria-label="Vorheriger Treffer"
              title="Vorheriger Treffer (Umschalt+Enter)"
              disabled={searchResult.matches.length === 0}
              onClick={() => stepMatch("prev")}
            >
              <ChevronLeftIcon size={15} />
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--icon"
              aria-label="Nächster Treffer"
              title="Nächster Treffer (Enter)"
              disabled={searchResult.matches.length === 0}
              onClick={() => stepMatch("next")}
            >
              <ChevronRightIcon size={15} />
            </button>
          </div>
        </div>

        {/* Safe replace bar with preview & undo */}
        <div class="oide-search-replace-box">
          {canReplace ? (
            <>
              <div class="oide-search-input-row">
                <input
                  type="text"
                  class="oide-toolbar-input oide-search-replace-input"
                  aria-label="Ersetzen durch"
                  placeholder="Ersetzen durch…"
                  value={replacement}
                  onInput={(e) => setReplacement(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  disabled={
                    query.length === 0 ||
                    replacePreview.replaceableMatches === 0 ||
                    onApplyFiles === undefined
                  }
                  onClick={handleReplaceAll}
                >
                  Alle ersetzen ({replacePreview.replaceableMatches})
                </button>
              </div>

              {query.length > 0 && (
                <div class="oide-search-preview-note">
                  {replacePreview.replaceableMatches > 0 ? (
                    <span>
                      Vorschau: {replacePreview.replaceableMatches} Treffer in{" "}
                      {replacePreview.affectedFiles.length} Datei(en) werden ersetzt.
                    </span>
                  ) : (
                    <span>Keine änderbaren Treffer im gewählten Bereich.</span>
                  )}
                  {replacePreview.skippedFiles.length > 0 && (
                    <span class="oide-search-skipped-note">
                      {" "}
                      Übersprungen:{" "}
                      {replacePreview.skippedFiles
                        .map((f) => `${f.path} (${f.reasonDe}, ${f.matchCount})`)
                        .join(", ")}
                      .
                    </span>
                  )}
                </div>
              )}
            </>
          ) : (
            <div class="oide-notice" role="note">
              {replaceDisabledReasonDe}
            </div>
          )}

          {statusMessage !== null && (
            <div class="oide-search-status-bar" role="status">
              <span>{statusMessage}</span>
              {canReplace && lastUndoSnapshot.length > 0 && onApplyFiles !== undefined && (
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={handleUndoReplace}
                >
                  Rückgängig
                </button>
              )}
            </div>
          )}
        </div>

        {/* Match list */}
        <div class="oide-search-results" role="listbox" aria-label="Suchtreffer">
          {query.length === 0 ? (
            <div class="oide-empty-state">
              Gib einen Suchbegriff ein, um im aktuellen Code oder im gesamten Projekt zu suchen.
            </div>
          ) : searchResult.matches.length === 0 ? (
            <div class="oide-empty-state">Keine Treffer für „{query}“ gefunden.</div>
          ) : (
            searchResult.matches.map((match, idx) => {
              const isSelected = idx === activeMatchIndex;
              return (
                <button
                  key={match.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  class="oide-search-result-item"
                  onClick={() => jumpToIndex(idx)}
                >
                  <div class="oide-search-result-meta">
                    <span class="oide-code">{match.path}</span>
                    <span class="oide-search-result-pos">
                      Zeile {match.line}, Spalte {match.column}
                    </span>
                    {match.isLocked && (
                      <span class="oide-status-pill oide-status-pill--idle">Gesperrt</span>
                    )}
                  </div>
                  <div class="oide-code oide-search-result-preview">
                    <span>{match.previewBefore}</span>
                    <mark class="oide-search-mark">{match.previewMatch}</mark>
                    <span>{match.previewAfter}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
