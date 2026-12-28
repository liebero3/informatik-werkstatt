import {
  isEditIntersectingLockedRegions,
  parseLockedRegions,
  type LockedRegionRange,
} from "../editor/locked-regions.js";

export interface SearchableProjectFile {
  readonly path: string;
  readonly content: string;
  /** Locked files remain searchable but are strictly skipped during replace. */
  readonly isLocked?: boolean;
  /** Read-only files remain searchable but are strictly skipped during replace. */
  readonly readOnly?: boolean;
}

export type ProjectSearchScope = "current-file" | "project";

export interface ProjectSearchOptions {
  readonly scope?: ProjectSearchScope;
  readonly activeFilePath?: string;
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  readonly maxMatches?: number;
}

export interface ProjectSearchMatch {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly matchText: string;
  readonly previewBefore: string;
  readonly previewMatch: string;
  readonly previewAfter: string;
  /** In a locked or read-only file, or in a locked region of an editable file. */
  readonly isLocked: boolean;
}

export interface ProjectSearchResult {
  readonly query: string;
  readonly matches: readonly ProjectSearchMatch[];
  readonly matchedFileCount: number;
  readonly truncated: boolean;
}

export interface ProjectReplaceAffectedFile {
  readonly path: string;
  readonly matchCount: number;
}

export interface ProjectReplaceSkippedFile {
  readonly path: string;
  readonly matchCount: number;
  readonly reasonDe: string;
}

export interface ProjectReplacePreview {
  readonly totalMatches: number;
  readonly replaceableMatches: number;
  readonly skippedMatches: number;
  readonly affectedFiles: readonly ProjectReplaceAffectedFile[];
  readonly skippedFiles: readonly ProjectReplaceSkippedFile[];
  readonly truncated: boolean;
}

export interface ProjectReplaceUndoResult {
  readonly updatedFiles: readonly SearchableProjectFile[];
  readonly restoredCount: number;
  readonly skippedFiles: readonly ProjectReplaceSkippedFile[];
}

export interface ProjectReplaceUndoEntry {
  readonly path: string;
  readonly previousContent: string;
  readonly nextContent: string;
  readonly replacements: number;
}

export interface ProjectReplaceExecution {
  readonly updatedFiles: readonly SearchableProjectFile[];
  readonly replacedCount: number;
  readonly changedFiles: readonly ProjectReplaceUndoEntry[];
  readonly skippedFiles: readonly ProjectReplaceSkippedFile[];
  readonly undoSnapshot: readonly ProjectReplaceUndoEntry[];
}

const DEFAULT_MAX_MATCHES = 500;
const DEFAULT_MAX_REPLACE_PREVIEW_MATCHES = 5000;
const PREVIEW_BEFORE_CHARS = 36;
const PREVIEW_AFTER_CHARS = 56;

// Marks belong to words too: "ä" can be stored as "a" plus a combining diaeresis.
const WORD_CHAR = /[\p{L}\p{N}\p{M}_$]/u;

function isWholeWord(content: string, start: number, end: number): boolean {
  // Two UTF-16 units contain the whole neighbour, spread splits them into characters.
  const before = [...content.slice(Math.max(0, start - 2), start)].at(-1) ?? "";
  const after = [...content.slice(end, end + 2)][0] ?? "";
  return !WORD_CHAR.test(before) && !WORD_CHAR.test(after);
}

/**
 * Lower case with unchanged offsets. "İ" is the only letter that would get longer, so it stays.
 */
function toLowerCaseSameLength(text: string): string {
  return text
    .split("İ")
    .map((part) => part.toLowerCase())
    .join("İ");
}

function isWholeFileLocked(file: SearchableProjectFile): boolean {
  return file.isLocked === true || file.readOnly === true;
}

function selectTargetFiles(
  files: readonly SearchableProjectFile[],
  options: ProjectSearchOptions,
): readonly SearchableProjectFile[] {
  if (options.scope === "current-file" && options.activeFilePath !== undefined) {
    const active = files.find((f) => f.path === options.activeFilePath);
    return active !== undefined ? [active] : [];
  }
  return files;
}

function buildLineStarts(content: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function findLineIndex(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

function buildPreview(
  content: string,
  lineStart: number,
  lineEnd: number,
  matchStart: number,
  matchEnd: number,
): {
  readonly previewBefore: string;
  readonly previewMatch: string;
  readonly previewAfter: string;
} {
  const rawBefore = content.slice(lineStart, matchStart);
  const rawMatch = content.slice(matchStart, matchEnd);
  const rawAfter = content.slice(matchEnd, lineEnd).replace(/\r$/, "");

  const trimmedBefore = rawBefore.replace(/^\s+/, "");
  const previewBefore =
    trimmedBefore.length > PREVIEW_BEFORE_CHARS
      ? `…${trimmedBefore.slice(trimmedBefore.length - PREVIEW_BEFORE_CHARS)}`
      : trimmedBefore;

  const previewAfter =
    rawAfter.length > PREVIEW_AFTER_CHARS
      ? `${rawAfter.slice(0, PREVIEW_AFTER_CHARS)}…`
      : rawAfter;

  return {
    previewBefore,
    previewMatch: rawMatch,
    previewAfter,
  };
}

/**
 * Pure, linear-time literal search across either the active file or the whole project
 * (including unsaved in-memory RAM buffers). Never uses user-controlled RegExp (#120).
 */
export function searchProjectFiles(
  files: readonly SearchableProjectFile[],
  query: string,
  options: ProjectSearchOptions = {},
): ProjectSearchResult {
  if (query.length === 0) {
    return {
      query,
      matches: [],
      matchedFileCount: 0,
      truncated: false,
    };
  }

  const caseSensitive = options.caseSensitive === true;
  const wholeWord = options.wholeWord === true;
  const maxMatches = Math.max(1, options.maxMatches ?? DEFAULT_MAX_MATCHES);
  const needle = caseSensitive ? query : toLowerCaseSameLength(query);
  const targets = selectTargetFiles(files, options);

  const matches: ProjectSearchMatch[] = [];
  const matchedPaths = new Set<string>();
  let truncated = false;

  for (const file of targets) {
    const content = file.content;
    if (content.length === 0) {
      continue;
    }
    const haystack = caseSensitive ? content : toLowerCaseSameLength(content);
    const isFileLocked = isWholeFileLocked(file);

    let lineStarts: number[] | null = null;
    let lockedRegions: readonly LockedRegionRange[] = [];
    let searchFrom = 0;

    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) {
        break;
      }
      const endOffset = idx + needle.length;
      searchFrom = idx + Math.max(1, needle.length);

      if (wholeWord && !isWholeWord(content, idx, endOffset)) {
        continue;
      }

      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }

      if (lineStarts === null) {
        lineStarts = buildLineStarts(content);
        lockedRegions = parseLockedRegions(content);
      }

      const lineIdx = findLineIndex(lineStarts, idx);
      const lineStart = lineStarts[lineIdx]!;
      const lineEnd =
        lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! - 1 : content.length;
      const line = lineIdx + 1;
      const column = idx - lineStart + 1;
      const preview = buildPreview(content, lineStart, lineEnd, idx, endOffset);

      matchedPaths.add(file.path);
      matches.push({
        id: `${file.path}:${line}:${column}`,
        path: file.path,
        line,
        column,
        startOffset: idx,
        endOffset,
        matchText: content.slice(idx, endOffset),
        previewBefore: preview.previewBefore,
        previewMatch: preview.previewMatch,
        previewAfter: preview.previewAfter,
        isLocked:
          isFileLocked || isEditIntersectingLockedRegions(lockedRegions, idx, endOffset),
      });
    }

    if (truncated) {
      break;
    }
  }

  return {
    query,
    matches,
    matchedFileCount: matchedPaths.size,
    truncated,
  };
}

function getSkipReasonDe(file: SearchableProjectFile): string {
  if (file.isLocked === true) {
    return "Gesperrte Datei";
  }
  return file.readOnly === true ? "Schreibgeschützt" : "Gesperrter Bereich";
}

/**
 * Computes a safe pre-flight replace preview showing exactly which files will change
 * and which locked/read-only files or locked regions will be skipped (#120).
 */
export function previewProjectReplace(
  files: readonly SearchableProjectFile[],
  query: string,
  options: ProjectSearchOptions = {},
): ProjectReplacePreview {
  if (query.length === 0) {
    return {
      totalMatches: 0,
      replaceableMatches: 0,
      skippedMatches: 0,
      affectedFiles: [],
      skippedFiles: [],
      truncated: false,
    };
  }

  const maxMatches = Math.max(1, options.maxMatches ?? DEFAULT_MAX_REPLACE_PREVIEW_MATCHES);
  const searchResult = searchProjectFiles(files, query, {
    ...options,
    maxMatches,
  });

  const fileMap = new Map<string, SearchableProjectFile>();
  for (const file of files) {
    fileMap.set(file.path, file);
  }

  const countsByPath = new Map<string, { editable: number; locked: number }>();
  for (const match of searchResult.matches) {
    const counts = countsByPath.get(match.path) ?? { editable: 0, locked: 0 };
    counts[match.isLocked ? "locked" : "editable"] += 1;
    countsByPath.set(match.path, counts);
  }

  const affectedFiles: ProjectReplaceAffectedFile[] = [];
  const skippedFiles: ProjectReplaceSkippedFile[] = [];
  let replaceableMatches = 0;
  let skippedMatches = 0;

  for (const [path, { editable, locked }] of countsByPath.entries()) {
    const file = fileMap.get(path);
    if (file === undefined) {
      continue;
    }
    if (locked > 0) {
      skippedMatches += locked;
      skippedFiles.push({ path, matchCount: locked, reasonDe: getSkipReasonDe(file) });
    }
    if (editable > 0) {
      replaceableMatches += editable;
      affectedFiles.push({ path, matchCount: editable });
    }
  }

  return {
    totalMatches: searchResult.matches.length,
    replaceableMatches,
    skippedMatches,
    affectedFiles,
    skippedFiles,
    truncated: searchResult.truncated,
  };
}

export interface ProjectReplaceOptions extends ProjectSearchOptions {
  /** Must be `true` to execute replacements (false in read-only, exam, or navigator modes). */
  readonly canReplace: boolean;
}

/**
 * Executes project-wide or single-file literal replacement while strictly skipping
 * locked/read-only files and locked regions and returning a complete one-click undo snapshot (#120).
 */
export function applyProjectReplace(
  files: readonly SearchableProjectFile[],
  query: string,
  replacement: string,
  options: ProjectReplaceOptions,
): ProjectReplaceExecution {
  if (!options.canReplace || query.length === 0) {
    return {
      updatedFiles: files,
      replacedCount: 0,
      changedFiles: [],
      skippedFiles: [],
      undoSnapshot: [],
    };
  }

  const searchResult = searchProjectFiles(files, query, {
    ...options,
    maxMatches: Number.MAX_SAFE_INTEGER,
  });

  const matchesByPath = new Map<string, ProjectSearchMatch[]>();
  for (const match of searchResult.matches) {
    let list = matchesByPath.get(match.path);
    if (list === undefined) {
      list = [];
      matchesByPath.set(match.path, list);
    }
    list.push(match);
  }

  const updatedFiles: SearchableProjectFile[] = [];
  const changedFiles: ProjectReplaceUndoEntry[] = [];
  const skippedFiles: ProjectReplaceSkippedFile[] = [];
  let replacedCount = 0;

  for (const file of files) {
    const allMatches = matchesByPath.get(file.path) ?? [];
    const fileMatches = allMatches.filter((match) => !match.isLocked);
    const lockedCount = allMatches.length - fileMatches.length;
    if (lockedCount > 0) {
      skippedFiles.push({
        path: file.path,
        matchCount: lockedCount,
        reasonDe: getSkipReasonDe(file),
      });
    }

    let nextContent = "";
    let cursor = 0;
    for (const match of fileMatches) {
      nextContent += file.content.slice(cursor, match.startOffset);
      nextContent += replacement;
      cursor = match.endOffset;
    }
    nextContent += file.content.slice(cursor);

    if (nextContent !== file.content) {
      replacedCount += fileMatches.length;
      changedFiles.push({
        path: file.path,
        previousContent: file.content,
        nextContent,
        replacements: fileMatches.length,
      });
      updatedFiles.push({ ...file, content: nextContent });
    } else {
      updatedFiles.push(file);
    }
  }

  return {
    updatedFiles,
    replacedCount,
    changedFiles,
    skippedFiles,
    undoSnapshot: changedFiles,
  };
}

/**
 * Restores files from an `undoSnapshot` produced by `applyProjectReplace` (#120),
 * strictly guarding against `canReplace === false` and skipping files that became
 * locked or read-only or were edited in the meantime, for example by a partner.
 */
export function applyProjectReplaceUndo(
  files: readonly SearchableProjectFile[],
  undoSnapshot: readonly ProjectReplaceUndoEntry[],
  options: { readonly canReplace?: boolean } = {},
): ProjectReplaceUndoResult {
  if (options.canReplace === false || undoSnapshot.length === 0) {
    return {
      updatedFiles: files,
      restoredCount: 0,
      skippedFiles: [],
    };
  }
  const entryByPath = new Map<string, ProjectReplaceUndoEntry>();
  for (const entry of undoSnapshot) {
    entryByPath.set(entry.path, entry);
  }
  const updatedFiles: SearchableProjectFile[] = [];
  const skippedFiles: ProjectReplaceSkippedFile[] = [];
  let restoredCount = 0;

  for (const file of files) {
    const entry = entryByPath.get(file.path);
    if (entry === undefined) {
      updatedFiles.push(file);
      continue;
    }
    const isLocked = isWholeFileLocked(file);
    if (isLocked || file.content !== entry.nextContent) {
      skippedFiles.push({
        path: file.path,
        matchCount: entry.replacements,
        reasonDe: isLocked ? getSkipReasonDe(file) : "Inzwischen geändert",
      });
      updatedFiles.push(file);
      continue;
    }
    restoredCount += 1;
    updatedFiles.push({ ...file, content: entry.previousContent });
  }

  return {
    updatedFiles,
    restoredCount,
    skippedFiles,
  };
}

/**
 * Convenience wrapper around `applyProjectReplaceUndo` returning the updated files array (#120).
 */
export function undoProjectReplace(
  files: readonly SearchableProjectFile[],
  undoSnapshot: readonly ProjectReplaceUndoEntry[],
  options: { readonly canReplace?: boolean } = {},
): readonly SearchableProjectFile[] {
  return applyProjectReplaceUndo(files, undoSnapshot, options).updatedFiles;
}

/**
 * Wraps match index navigation for Next/Previous match stepping.
 */
export function getAdjacentMatchIndex(
  totalMatches: number,
  currentIndex: number,
  direction: "next" | "prev",
): number {
  if (totalMatches <= 0) {
    return -1;
  }
  if (currentIndex < 0 || currentIndex >= totalMatches) {
    return direction === "next" ? 0 : totalMatches - 1;
  }
  return direction === "next"
    ? (currentIndex + 1) % totalMatches
    : (currentIndex - 1 + totalMatches) % totalMatches;
}
