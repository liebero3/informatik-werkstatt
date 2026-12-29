import { useContext, useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
} from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  indentUnit,
} from "@codemirror/language";
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  tooltips,
  type DecorationSet,
  type Rect,
} from "@codemirror/view";
import type { ThemeId } from "@oide/contracts";
import {
  createDebugExtension,
  setActiveDebugLine,
  setDebugBreakpoints,
} from "./debug-extension.js";
import {
  createDiagnosticsExtension,
  jumpToEditorPosition,
  normalizeEditorDiagnostics,
  setEditorDiagnostics,
  type EditorDiagnosticInput,
} from "./diagnostics-extension.js";
import { EditorDocumentContext, type LeftFile, type LeftFiles } from "./editor-document.js";
import {
  clearPendingEmits,
  computeMinimalChange,
  decideExternalSync,
  hasUserDocChange,
  recordLocalEmit,
  type MinimalTextChange,
} from "./editor-sync.js";
import { historyCompartment, leaveFile, resetHistory, resumeFile } from "./file-history.js";
import {
  getDefaultTabSize,
  getLanguageExtension,
  resolveEditorLanguage,
  type EditorLanguage,
} from "./language-extensions.js";
import {
  isEditIntersectingLockedRegions,
  parseLockedRegions,
  type LockedRegionRange,
} from "./locked-regions.js";
import {
  collabEditorTheme,
  createCollabExtension,
  remoteCollabAnnotation,
  type EditorCollabConfig,
} from "./collab-extension.js";
import {
  createLspExtension,
  lspTooltipTheme,
  type EditorLspProvider,
} from "./lsp-extension.js";
import { normalizeSmartQuotes } from "./smart-quotes.js";

export interface CodeEditorCm6Props {
  readonly value: string;
  readonly theme: ThemeId;
  readonly language?: EditorLanguage;
  readonly filePath?: string;
  /** Tells files apart that share one `EditorDocumentContext`; defaults to its key, then to `filePath`. */
  readonly fileKey?: string;
  readonly readOnly?: boolean;
  readonly diagnostics?: readonly EditorDiagnosticInput[];
  /** Optional async LSP provider for autocomplete, hover tooltips, and signature help (backed by CM6 Compartment). */
  readonly lspProvider?: EditorLspProvider;
  /** Optional realtime pair-programming collaboration config (backed by CM6 Compartment). */
  readonly collab?: EditorCollabConfig;
  /** Optional set of 1-based line numbers with active debugger breakpoints. */
  readonly breakpoints?: ReadonlySet<number>;
  /** Invoked when the user clicks/taps or activates a breakpoint gutter line. */
  readonly onToggleBreakpoint?: (lineNumber: number) => void;
  /**
   * Invoked with all breakpoint lines when an edit has moved or deleted some. Without `filePath`
   * the breakpoints belong to the shown file and end when another one is shown.
   */
  readonly onBreakpointsMoved?: (lines: readonly number[]) => void;
  /** Optional 1-based line number currently paused in the debugger. */
  readonly activeDebugLine?: number | null;
  readonly extraExtensions?: readonly Extension[];
  readonly ariaLabel?: string;
  /** Optional explicit font size in px (backed by CM6 Compartment for user settings). */
  readonly fontSizePx?: number;
  /** Optional soft line wrapping (backed by CM6 Compartment for user settings). */
  readonly wordWrap?: boolean;
  /** Optional tab/indent width in spaces (backed by CM6 Compartment; defaults by language). */
  readonly tabSize?: number;
  readonly onChange?: (nextValue: string) => void;
  /** Invoked when the user presses `Ctrl+Enter` / `Cmd+Enter` inside the editor. */
  readonly onRunShortcut?: () => void;
  /** Invoked when the user clicks a quick-fix button inside an inline diagnostic popover. */
  readonly onApplyQuickFix?: (diagnosticId: string, quickFixId: string) => void;
  /** Exposes imperative editor helpers (used by `<CodeSymbolBar>`, console jump, and iPad bridge). */
  readonly onEditorReady?: (api: CodeEditorApi) => void;
}

export interface CodeEditorApi {
  readonly insertText: (text: string) => void;
  readonly focus: () => void;
  readonly getLockedRegions: () => readonly LockedRegionRange[];
  readonly jumpToPosition: (
    line: number,
    column?: number,
    options?: {
      readonly endLine?: number;
      readonly endColumn?: number;
      readonly focus?: boolean;
    },
  ) => number;
}

const lockedLineDecoration = Decoration.line({ class: "oide-cm6-locked-line" });

export const lockedRegionsField = StateField.define<readonly LockedRegionRange[]>({
  create(state) {
    return parseLockedRegions(state.doc.toString());
  },
  update(value, tr) {
    return tr.docChanged ? parseLockedRegions(tr.newDoc.toString()) : value;
  },
});

const lockedLineDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildLockedDecorations(state);
  },
  update(decorations, tr) {
    return tr.docChanged ? buildLockedDecorations(tr.state) : decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function buildLockedDecorations(state: EditorState): DecorationSet {
  const ranges = state.field(lockedRegionsField);
  const builder = new RangeSetBuilder<Decoration>();
  for (const range of ranges) {
    const startLine = Math.max(1, range.startLine);
    const endLine = Math.min(state.doc.lines, range.endLine);
    for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
      const line = state.doc.line(lineNo);
      builder.add(line.from, line.from, lockedLineDecoration);
    }
  }
  return builder.finish();
}

export const externalSyncAnnotation = Annotation.define<boolean>();

export const darkThemeCompartment = new Compartment();
export const languageCompartment = new Compartment();
export const readOnlyCompartment = new Compartment();
export const fontSizeCompartment = new Compartment();
export const wordWrapCompartment = new Compartment();
export const tabSizeCompartment = new Compartment();
export const lspCompartment = new Compartment();
export const collabCompartment = new Compartment();
export const debugCompartment = new Compartment();

export function buildLspExtension(lspProvider?: EditorLspProvider): Extension {
  if (lspProvider === undefined || lspProvider.enabled === false) {
    return [];
  }
  return createLspExtension(lspProvider);
}

export function buildCollabExtension(collab?: EditorCollabConfig): Extension {
  if (collab === undefined || collab.enabled === false) {
    return [];
  }
  return createCollabExtension(collab);
}

export interface CollabSyncViewLike {
  readonly state: EditorState;
  dispatch: EditorView["dispatch"];
}

function offsetAtSameLineAndColumn(currentDoc: Text, nextDoc: Text, offset: number): number {
  const line = currentDoc.lineAt(offset);
  const nextLine = nextDoc.line(Math.min(line.number, nextDoc.lines));
  return nextLine.from + Math.min(offset - line.from, nextLine.length);
}

/**
 * Synchronizes an authoritative document value and reconfigures `collabCompartment`
 * without ever emitting the external document replacement diff as a local collab update.
 *
 * Order of operations:
 * 1. Detach any previous `@codemirror/collab` compartment (`[]`) so its singleton
 *    `StateField` is freshly re-created on mount and does not record the doc replacement.
 * 2. Change the document to `targetValue` (marked `externalSyncAnnotation` and
 *    excluded from undo history) and clear `pendingEmits` if the text differs.
 * 3. Mount the new `@codemirror/collab` compartment initialized at `startVersion`
 *    directly on top of `targetValue` so `sendableUpdates(view.state)` is `[]`.
 */
export function syncAndReconfigureCollab(
  view: CollabSyncViewLike,
  targetValue: string,
  pendingEmits: string[],
  nextCollab: EditorCollabConfig | undefined,
  breakpoints: Iterable<number> = [],
): void {
  view.dispatch({
    effects: collabCompartment.reconfigure([]),
  });

  const mountsSession = nextCollab !== undefined && nextCollab.enabled !== false;
  const currentDoc = view.state.doc.toString();
  // Compare with the normalized text, because the editor turns "\r\n" into "\n".
  const nextDoc = view.state.toText(targetValue);
  if (currentDoc !== nextDoc.toString()) {
    clearPendingEmits(pendingEmits);
    // Resync: change only what differs. Replacing the whole text would move the
    // caret to the start of the file, and whatever is typed next would land there.
    const change = computeMinimalChange(currentDoc, nextDoc.toString());
    const caret = view.state.selection.main.head;
    view.dispatch({
      changes: change,
      // A caret inside the changed part cannot be mapped: keep its line and column.
      ...(caret > change.from && caret < change.to
        ? {
            selection: {
              anchor: offsetAtSameLineAndColumn(view.state.doc, nextDoc, caret),
            },
          }
        : {}),
      annotations: [
        externalSyncAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
      // Replacing the whole text would otherwise count as deleting every breakpoint.
      effects: setDebugBreakpoints.of([...breakpoints]),
    });
    // The new text may hold the partner's edits, which undo must not touch.
    resetHistory(view);
  }

  if (mountsSession) {
    view.dispatch({
      effects: collabCompartment.reconfigure(buildCollabExtension(nextCollab)),
    });
  }
}

/**
 * Shows another file with its own undo steps, cursor and scroll position (`left`), or from the
 * start with nothing to undo. Ends a pair session first: its editor extension belongs to one file.
 */
export function switchFile(
  view: CollabSyncViewLike,
  value: string,
  left: LeftFile | undefined,
  effects: readonly StateEffect<unknown>[] = [],
): void {
  view.dispatch({ effects: collabCompartment.reconfigure([]) });
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: value },
    selection: { anchor: 0 },
    annotations: [externalSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
    effects: [...effects, EditorView.scrollIntoView(0)],
  });
  resetHistory(view);
  resumeFile(view, left);
}

function lockedText(state: EditorState): string {
  const regions = state.field(lockedRegionsField, false) ?? [];
  return regions.map(({ from, to }) => state.sliceDoc(from, to)).join("\n");
}

/**
 * A change of the shown file from outside the editor, e.g. a quick fix or a loaded example. It is
 * one undo step: if undo skipped it, earlier steps would cut into text they do not know.
 */
export function applyExternalChange(view: CollabSyncViewLike, change: MinimalTextChange): void {
  const { state } = view;
  const changes = state.changes(change);
  view.dispatch({
    changes,
    // Text inserted at the cursor belongs in front of it, like a semicolon added by a quick fix.
    selection: state.selection.map(changes, change.from === change.to ? 1 : -1),
    annotations: [externalSyncAnnotation.of(true), isolateHistory.of("full")],
  });
  // Undo is not stopped by `lockedRegionsGuard`.
  if (lockedText(view.state) !== lockedText(state)) {
    resetHistory(view);
  }
}

export interface EditorTooltipRect {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

const TOOLTIP_VIEWPORT_MARGIN_PX = 8;
const TOOLTIP_MIN_EDITOR_WIDTH_PX = 180;
const TOOLTIP_MIN_EDITOR_HEIGHT_PX = 120;

/**
 * Computes the clamped bounding rectangle inside the visible editor area for
 * CodeMirror 6 tooltips so popovers (signature help, hover, autocomplete,
 * diagnostics) flip below top lines instead of clipping under the file tab bar
 * and never squish against the right edge. Falls back to safe viewport bounds
 * when the editor rect is invalid or too small (e.g. tiny mobile viewports).
 */
export function computeEditorTooltipSpace(
  editorRect: EditorTooltipRect,
  viewportWidth: number,
  viewportHeight: number,
): Rect {
  const safeViewportWidth = Number.isFinite(viewportWidth) ? viewportWidth : 0;
  const safeViewportHeight = Number.isFinite(viewportHeight) ? viewportHeight : 0;
  const fallback: Rect = {
    top: TOOLTIP_VIEWPORT_MARGIN_PX,
    left: TOOLTIP_VIEWPORT_MARGIN_PX,
    right: Math.max(
      TOOLTIP_VIEWPORT_MARGIN_PX * 2,
      safeViewportWidth - TOOLTIP_VIEWPORT_MARGIN_PX,
    ),
    bottom: Math.max(
      TOOLTIP_VIEWPORT_MARGIN_PX * 2,
      safeViewportHeight - TOOLTIP_VIEWPORT_MARGIN_PX,
    ),
  };

  if (
    !Number.isFinite(editorRect.top) ||
    !Number.isFinite(editorRect.left) ||
    !Number.isFinite(editorRect.right) ||
    !Number.isFinite(editorRect.bottom)
  ) {
    return fallback;
  }

  const top = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, editorRect.top);
  const left = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, editorRect.left);
  const right = Math.min(safeViewportWidth - TOOLTIP_VIEWPORT_MARGIN_PX, editorRect.right);
  const bottom = Math.min(safeViewportHeight - TOOLTIP_VIEWPORT_MARGIN_PX, editorRect.bottom);

  if (
    right - left < TOOLTIP_MIN_EDITOR_WIDTH_PX ||
    bottom - top < TOOLTIP_MIN_EDITOR_HEIGHT_PX
  ) {
    return fallback;
  }

  return { top, left, right, bottom };
}

/**
 * Mounts CM6 tooltips directly under `document.body` (outside `.oide-shell`'s
 * transform and `.oide-workspace-editor-slot`'s `overflow: hidden`) while
 * constraining placement to the visible editor rectangle.
 */
export function createEditorTooltipsExtension(): Extension {
  return tooltips({
    ...(typeof document !== "undefined" && document.body !== null
      ? { parent: document.body }
      : {}),
    tooltipSpace: (view) =>
      computeEditorTooltipSpace(
        view.dom.getBoundingClientRect(),
        typeof window !== "undefined" ? window.innerWidth : 0,
        typeof window !== "undefined" ? window.innerHeight : 0,
      ),
  });
}

/**
 * Tells CM6 that `<CodeSymbolBar>` floats over the bottom of the editor while the virtual
 * keyboard is open, so the line being typed scrolls to a position above the bar.
 */
const symbolBarCoverage: Extension = EditorView.coveredMargins.of((view) => {
  const bar = view.dom.ownerDocument.querySelector(".oide-symbol-bar");
  return bar === null ? null : { bottom: bar.getBoundingClientRect().top, elt: bar };
});

export function isDarkTheme(theme: ThemeId): boolean {
  return theme === "dark" || theme === "hc-dark";
}

export function buildFontSizeExtension(fontSizePx?: number): Extension {
  if (fontSizePx === undefined || !Number.isFinite(fontSizePx) || fontSizePx <= 0) {
    return [];
  }
  const clamped = Math.max(10, Math.min(32, Math.round(fontSizePx)));
  return EditorView.editorAttributes.of({
    style: `--oide-code-size: ${clamped}px`,
  });
}

export function buildTabSizeExtension(tabSize: number): Extension {
  const clamped = Math.max(1, Math.min(8, Math.floor(tabSize)));
  return [EditorState.tabSize.of(clamped), indentUnit.of(" ".repeat(clamped))];
}

/**
 * WCAG 2.1.2 keyboard accessibility: `Esc` arms tab-escape so the immediately
 * following `Tab` or `Shift-Tab` releases focus from the editor instead of indenting.
 */
export const setTabEscapeArmed = StateEffect.define<boolean>();

export const tabEscapeArmedField = StateField.define<boolean>({
  create() {
    return false;
  },
  update(armed, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setTabEscapeArmed)) {
        return effect.value;
      }
    }
    if (tr.docChanged || tr.selection !== undefined) {
      return false;
    }
    return armed;
  },
});

export function createTabEscapeKeymap(): Extension {
  return [
    tabEscapeArmedField,
    // The iPad app reads this mark: it claims Tab only while Tab indents.
    EditorView.contentAttributes.compute([tabEscapeArmedField], (state): Record<string, string> =>
      state.field(tabEscapeArmedField) ? { "data-tab-leaves-editor": "" } : {},
    ),
    keymap.of([
      {
        key: "Escape",
        run(view) {
          if (view.state.field(tabEscapeArmedField)) {
            return false;
          }
          view.dispatch({ effects: setTabEscapeArmed.of(true) });
          return true;
        },
      },
      {
        key: "Tab",
        run(view) {
          if (view.state.field(tabEscapeArmedField)) {
            view.dispatch({ effects: setTabEscapeArmed.of(false) });
            return false;
          }
          return indentWithTab.run ? indentWithTab.run(view) : false;
        },
        shift(view) {
          if (view.state.field(tabEscapeArmedField)) {
            view.dispatch({ effects: setTabEscapeArmed.of(false) });
            return false;
          }
          return indentWithTab.shift ? indentWithTab.shift(view) : false;
        },
      },
    ]),
    EditorView.domEventHandlers({
      blur(_event, view) {
        if (view.state.field(tabEscapeArmedField)) {
          view.dispatch({ effects: setTabEscapeArmed.of(false) });
        }
        return false;
      },
    }),
  ];
}

/**
 * Static module-level CodeMirror 6 theme bound to `--oide-*` CSS custom properties.
 * Mounted unlayered by StyleModule after CM6's `baseTheme` so light, dark, hc-light,
 * and hc-dark render crisp gutters, carets, selections, active lines, and bracket
 * matches without leaking `<style>` tags on re-renders.
 */
export const oideEditorTheme: Extension = EditorView.theme({
  // Only the editor itself: the tooltip container under `document.body` carries the theme class
  // too and would add an empty screen below the workbench.
  "&.cm-editor": {
    height: "100%",
  },
  "&": {
    maxWidth: "100%",
    fontSize: "var(--oide-code-size)",
    fontVariantLigatures: "none",
    backgroundColor: "var(--oide-editor-bg)",
    color: "var(--oide-fg)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--oide-font-mono)",
    overflow: "auto",
    maxWidth: "100%",
    WebkitOverflowScrolling: "touch",
  },
  ".cm-content": {
    padding: "10px 0",
    caretColor: "var(--oide-fg)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--oide-editor-gutter, var(--oide-surface-raised))",
    color: "var(--oide-fg-muted)",
    border: "none",
    paddingLeft: "4px",
    "&.cm-gutters-before": {
      borderRight: "1px solid var(--oide-border)",
    },
  },
  ".cm-activeLine": {
    backgroundColor: "var(--oide-editor-active-line, var(--oide-surface-raised))",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--oide-editor-active-gutter, var(--oide-surface-raised))",
    color: "var(--oide-fg)",
  },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket, &.cm-editor.cm-focused .cm-matchingBracket":
    {
      backgroundColor: "var(--oide-editor-bracket-match, var(--oide-accent-soft))",
      outline: "1px solid var(--oide-editor-bracket-match-border, var(--oide-accent))",
      borderRadius: "2px",
    },
  ".cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket, &.cm-editor.cm-focused .cm-nonmatchingBracket":
    {
      backgroundColor: "var(--oide-editor-bracket-mismatch, var(--oide-danger-soft))",
      outline: "1px solid var(--oide-editor-bracket-mismatch-border, var(--oide-danger))",
      borderRadius: "2px",
    },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--oide-fg)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--oide-accent-soft)",
    },
  ".cm-selectionMatch": {
    backgroundColor: "var(--oide-accent-soft)",
  },
  ".oide-cm6-locked-line": {
    backgroundColor: "var(--oide-editor-locked-bg)",
    borderLeft: "3px solid var(--oide-editor-locked-border)",
  },
});

export const lockedRegionsGuard = EditorState.transactionFilter.of((tr) => {
  if (
    !tr.docChanged ||
    tr.annotation(externalSyncAnnotation) === true ||
    tr.annotation(remoteCollabAnnotation) === true ||
    tr.annotation(Transaction.remote) === true
  ) {
    return tr;
  }
  const locked = tr.startState.field(lockedRegionsField);
  if (locked.length === 0) {
    return tr;
  }
  let blocked = false;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (isEditIntersectingLockedRegions(locked, fromA, toA)) {
      blocked = true;
    }
  });
  return blocked ? [] : tr;
});

export const smartQuotesFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input")) {
    return tr;
  }
  const normalizedChanges: { from: number; to: number; insert: string }[] = [];
  let changed = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const raw = inserted.toString();
    const clean = normalizeSmartQuotes(raw);
    if (clean !== raw) {
      changed = true;
    }
    normalizedChanges.push({ from: fromA, to: toA, insert: clean });
  });
  if (!changed) {
    return tr;
  }
  const userEvent = tr.annotation(Transaction.userEvent);
  return {
    changes: normalizedChanges,
    selection: tr.selection,
    effects: tr.effects,
    ...(userEvent !== undefined ? { userEvent } : {}),
    scrollIntoView: tr.scrollIntoView,
  };
});

/**
 * Clean-room CodeMirror 6 base editor with:
 * - Syntax highlighting for Java, Python, SQL, HTML, CSS, and JavaScript
 * - Undo/redo history, Tab/Shift-Tab indentation with `Esc -> Tab` WCAG 2.1.2 escape,
 *   auto-indentation, bracket matching, auto-closing brackets, active-line highlighting
 * - Inline diagnostics (wavy/dashed/dotted underlines, gutter markers, hover/tap popovers)
 * - Locked regions guard (`@oide:locked-start` / `@lock-start`) + visual highlighting
 * - iPad German/typographic smart-quote normalization
 * - Theme token synchronization via `data-theme`
 * - Zero `innerHTML`
 */
export function CodeEditorCm6({
  value,
  theme,
  language,
  filePath,
  fileKey,
  readOnly = false,
  diagnostics = [],
  lspProvider,
  collab,
  breakpoints,
  onToggleBreakpoint,
  onBreakpointsMoved,
  activeDebugLine = null,
  extraExtensions = [],
  ariaLabel = "Code-Editor",
  fontSizePx,
  wordWrap = false,
  tabSize,
  onChange,
  onRunShortcut,
  onApplyQuickFix,
  onEditorReady,
}: CodeEditorCm6Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onRunShortcutRef = useRef(onRunShortcut);
  onRunShortcutRef.current = onRunShortcut;
  const onApplyQuickFixRef = useRef(onApplyQuickFix);
  onApplyQuickFixRef.current = onApplyQuickFix;
  const onToggleBreakpointRef = useRef(onToggleBreakpoint);
  onToggleBreakpointRef.current = onToggleBreakpoint;
  const onBreakpointsMovedRef = useRef(onBreakpointsMoved);
  onBreakpointsMovedRef.current = onBreakpointsMoved;
  const breakpointsRef = useRef(breakpoints);
  breakpointsRef.current = breakpoints;
  const activeDebugLineRef = useRef(activeDebugLine);
  activeDebugLineRef.current = activeDebugLine;
  const hasBreakpointToggle = onToggleBreakpoint !== undefined;
  const hasBreakpointToggleRef = useRef(hasBreakpointToggle);
  hasBreakpointToggleRef.current = hasBreakpointToggle;
  const debugEnabled =
    hasBreakpointToggle ||
    (breakpoints !== undefined && breakpoints.size > 0) ||
    activeDebugLine !== null;
  const debugEnabledRef = useRef(debugEnabled);
  debugEnabledRef.current = debugEnabled;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const fontSizeRef = useRef(fontSizePx);
  fontSizeRef.current = fontSizePx;
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  const lspProviderRef = useRef(lspProvider);
  lspProviderRef.current = lspProvider;
  const collabRef = useRef(collab);
  collabRef.current = collab;
  const valueRef = useRef(value);
  valueRef.current = value;
  const editorDocument = useContext(EditorDocumentContext);
  const ownLeftFiles = useMemo<LeftFiles>(() => new Map(), []);
  const file = {
    key: fileKey ?? editorDocument?.fileKey ?? filePath ?? "",
    leftFiles: editorDocument?.leftFiles ?? ownLeftFiles,
  };
  /** File whose text the editor holds. */
  const shownFileRef = useRef(file);
  const didMountCollabEffectRef = useRef(false);
  const pendingEmitsRef = useRef<string[]>([]);

  const resolvedLanguage = useMemo(
    () =>
      resolveEditorLanguage({
        ...(language !== undefined ? { language } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
      }),
    [filePath, language],
  );
  const resolvedLanguageRef = useRef(resolvedLanguage);
  resolvedLanguageRef.current = resolvedLanguage;

  const effectiveTabSize = tabSize ?? getDefaultTabSize(resolvedLanguage);
  const effectiveTabSizeRef = useRef(effectiveTabSize);
  effectiveTabSizeRef.current = effectiveTabSize;

  const normalizedDiagnostics = useMemo(
    () => normalizeEditorDiagnostics(diagnostics),
    [diagnostics],
  );
  const normalizedDiagnosticsRef = useRef(normalizedDiagnostics);
  normalizedDiagnosticsRef.current = normalizedDiagnostics;

  // A layout effect, because its cleanup runs while the editor is still in the page. Later the
  // scroll position would be lost.
  useLayoutEffect(() => {
    const parent = containerRef.current;
    if (parent === null) {
      return;
    }

    clearPendingEmits(pendingEmitsRef.current);

    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged) {
        return;
      }
      if (!hasUserDocChange(update.transactions, externalSyncAnnotation)) {
        return;
      }
      const handler = onChangeRef.current;
      if (!handler) {
        return;
      }
      const nextDoc = update.state.doc.toString();
      recordLocalEmit(pendingEmitsRef.current, nextDoc);
      handler(nextDoc);
    });

    const runShortcutKeymap = Prec.highest(
      keymap.of([
        {
          key: "Mod-Enter",
          run: () => {
            if (!onRunShortcutRef.current) {
              return false;
            }
            onRunShortcutRef.current();
            return true;
          },
        },
      ]),
    );

    const state = EditorState.create({
      doc: value,
      extensions: [
        debugCompartment.of(
          debugEnabledRef.current
            ? createDebugExtension({
                interactive: hasBreakpointToggleRef.current,
                getOnToggleBreakpoint: () => onToggleBreakpointRef.current,
                getOnBreakpointsMoved: () => onBreakpointsMovedRef.current,
              })
            : [],
        ),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        historyCompartment.of(history()),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        createEditorTooltipsExtension(),
        symbolBarCoverage,
        createDiagnosticsExtension({
          getOnApplyQuickFix: () => onApplyQuickFixRef.current,
        }),
        lspTooltipTheme,
        collabEditorTheme,
        oideEditorTheme,
        darkThemeCompartment.of(EditorView.darkTheme.of(isDarkTheme(themeRef.current))),
        languageCompartment.of(getLanguageExtension(resolvedLanguageRef.current)),
        tabSizeCompartment.of(buildTabSizeExtension(effectiveTabSizeRef.current)),
        fontSizeCompartment.of(buildFontSizeExtension(fontSizeRef.current)),
        wordWrapCompartment.of(wordWrapRef.current ? EditorView.lineWrapping : []),
        readOnlyCompartment.of(
          EditorState.readOnly.of(
            readOnlyRef.current || collabRef.current?.role === "navigator",
          ),
        ),
        lspCompartment.of(buildLspExtension(lspProviderRef.current)),
        collabCompartment.of(
          buildCollabExtension(
            collabRef.current !== undefined
              ? {
                  ...collabRef.current,
                  getRole: () => collabRef.current?.role ?? "navigator",
                }
              : undefined,
          ),
        ),
        runShortcutKeymap,
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        createTabEscapeKeymap(),
        lockedRegionsField,
        lockedLineDecorationsField,
        lockedRegionsGuard,
        smartQuotesFilter,
        EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        updateListener,
        ...extraExtensions,
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;
    shownFileRef.current = file;
    resumeFile(view, file.leftFiles.get(file.key));

    if (normalizedDiagnosticsRef.current.length > 0) {
      view.dispatch({
        effects: setEditorDiagnostics.of(normalizedDiagnosticsRef.current),
      });
    }
    if (debugEnabledRef.current) {
      const initialBps = breakpointsRef.current ? Array.from(breakpointsRef.current) : [];
      view.dispatch({
        effects: [
          setDebugBreakpoints.of(initialBps),
          setActiveDebugLine.of(activeDebugLineRef.current),
        ],
      });
    }

    onEditorReady?.({
      insertText: (text: string) => {
        if (view.state.readOnly) {
          return;
        }
        const clean = normalizeSmartQuotes(text);
        const sel = view.state.selection.main;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: clean },
          selection: { anchor: sel.from + clean.length },
          scrollIntoView: true,
          userEvent: "input",
        });
        view.focus();
      },
      focus: () => view.focus(),
      getLockedRegions: () => view.state.field(lockedRegionsField),
      jumpToPosition: (line, column, options) =>
        jumpToEditorPosition(view, line, column, options),
    });

    return () => {
      clearPendingEmits(pendingEmitsRef.current);
      shownFileRef.current.leftFiles.set(shownFileRef.current.key, leaveFile(view));
      view.destroy();
      viewRef.current = null;
    };
  }, [ariaLabel]);

  // Before the browser paints and before all effects below, so that neither a key press nor one of
  // them meets the text of the previous file.
  useLayoutEffect(() => {
    const view = viewRef.current;
    const shown = shownFileRef.current;
    if (view === null || (shown.key === file.key && shown.leftFiles === file.leftFiles)) {
      return;
    }
    shownFileRef.current = file;
    shown.leftFiles.set(shown.key, leaveFile(view));
    clearPendingEmits(pendingEmitsRef.current);
    const debugLine = activeDebugLineRef.current;
    const keepsBreakpoints = filePath !== undefined;
    if (!keepsBreakpoints && (breakpointsRef.current?.size ?? 0) > 0) {
      onBreakpointsMovedRef.current?.([]);
    }
    switchFile(view, valueRef.current, file.leftFiles.get(file.key), [
      setDebugBreakpoints.of(keepsBreakpoints ? [...(breakpointsRef.current ?? [])] : []),
      setActiveDebugLine.of(debugLine),
    ]);
    // The debugger may have switched files to show where it is.
    if (debugLine !== null && debugLine >= 1 && debugLine <= view.state.doc.lines) {
      view.dispatch({
        effects: EditorView.scrollIntoView(view.state.doc.line(debugLine).from, { y: "center" }),
      });
    }
  }, [file.key, file.leftFiles]);

  // Reconfigure CM6's darkTheme facet without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme(theme)),
      ),
    });
  }, [theme]);

  // Reconfigure language highlighting & parser without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: languageCompartment.reconfigure(getLanguageExtension(resolvedLanguage)),
    });
  }, [resolvedLanguage]);

  // Reconfigure readOnly without destroying undo history
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(
        EditorState.readOnly.of(readOnly || collab?.role === "navigator"),
      ),
    });
  }, [readOnly, collab?.role]);

  // Reconfigure fontSizePx, wordWrap, and tabSize without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: fontSizeCompartment.reconfigure(buildFontSizeExtension(fontSizePx)),
    });
  }, [fontSizePx]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: wordWrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: tabSizeCompartment.reconfigure(buildTabSizeExtension(effectiveTabSize)),
    });
  }, [effectiveTabSize]);

  // Reconfigure LSP autocomplete/hover/signature-help without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: lspCompartment.reconfigure(buildLspExtension(lspProvider)),
    });
  }, [lspProvider, lspProvider?.enabled]);

  // Reconfigure realtime collaboration compartment ONLY when session identity changes
  // (never on React re-renders or driver/navigator role switches, which are handled by readOnlyCompartment).
  // Atomically syncs the authoritative document value BEFORE mounting @codemirror/collab so
  // external doc replacements (join, 409/SSE resync, multi-file tab switch) are never pushed as local edits.
  const collabEnabled = collab?.enabled;
  const collabSessionKey = collab?.sessionKey;
  const collabStartVersion = collab?.startVersion;
  const collabClientId = collab?.clientId;
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    if (!didMountCollabEffectRef.current) {
      didMountCollabEffectRef.current = true;
      return;
    }
    const currentCollab = collabRef.current;
    syncAndReconfigureCollab(
      view,
      valueRef.current,
      pendingEmitsRef.current,
      currentCollab !== undefined
        ? {
            ...currentCollab,
            getRole: () => collabRef.current?.role ?? "navigator",
          }
        : undefined,
      breakpointsRef.current,
    );
  }, [collabEnabled, collabSessionKey, collabStartVersion, collabClientId]);

  // Update inline diagnostics without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    view.dispatch({
      effects: setEditorDiagnostics.of(normalizedDiagnostics),
    });
  }, [normalizedDiagnostics]);

  // Reconfigure debug gutter extension only when debug features toggle on/off
  const didMountDebugEffectRef = useRef(false);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    if (!didMountDebugEffectRef.current) {
      didMountDebugEffectRef.current = true;
      return;
    }
    view.dispatch({
      effects: debugCompartment.reconfigure(
        debugEnabled
          ? createDebugExtension({
              interactive: hasBreakpointToggle,
              getOnToggleBreakpoint: () => onToggleBreakpointRef.current,
              getOnBreakpointsMoved: () => onBreakpointsMovedRef.current,
            })
          : [],
      ),
    });
    if (debugEnabled) {
      const bpList = breakpointsRef.current ? Array.from(breakpointsRef.current) : [];
      view.dispatch({
        effects: [
          setDebugBreakpoints.of(bpList),
          setActiveDebugLine.of(activeDebugLineRef.current),
        ],
      });
    }
  }, [debugEnabled, hasBreakpointToggle]);

  // Synchronize debugger breakpoints without recreating the EditorView
  const breakpointsKey = useMemo(() => {
    if (breakpoints === undefined || breakpoints.size === 0) {
      return "";
    }
    return Array.from(breakpoints)
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b)
      .join(",");
  }, [breakpoints]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null || !debugEnabled) {
      return;
    }
    const bpList = breakpoints !== undefined ? Array.from(breakpoints) : [];
    view.dispatch({
      effects: setDebugBreakpoints.of(bpList),
    });
  }, [breakpointsKey, debugEnabled]);

  // Synchronize active debugger line and scroll into view without stealing focus
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || !debugEnabled) {
      return;
    }
    const effects: import("@codemirror/state").StateEffect<unknown>[] = [
      setActiveDebugLine.of(activeDebugLine),
    ];
    if (
      activeDebugLine !== null &&
      Number.isFinite(activeDebugLine) &&
      activeDebugLine >= 1 &&
      activeDebugLine <= view.state.doc.lines
    ) {
      const line = view.state.doc.line(Math.floor(activeDebugLine));
      effects.push(EditorView.scrollIntoView(line.from, { y: "center" }));
    }
    view.dispatch({ effects });
  }, [activeDebugLine, debugEnabled]);

  // Synchronize external value changes without overwriting newer local input
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    // Compare with the normalized text, because the editor turns "\r\n" into "\n".
    const decision = decideExternalSync(
      pendingEmitsRef.current,
      view.state.doc.toString(),
      view.state.toText(value).toString(),
    );
    if (decision.action === "apply") {
      applyExternalChange(view, decision);
    }
  }, [value]);

  const errorCount = normalizedDiagnostics.filter((d) => d.severity === "error").length;

  return (
    <div
      ref={containerRef}
      class="oide-cm6-host"
      data-theme={theme}
      data-language={resolvedLanguage}
      data-diagnostic-errors={errorCount}
    />
  );
}
