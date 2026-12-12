import { useEffect, useRef } from "preact/hooks";
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import type { DiagnosticItem, ThemeId } from "@oide/contracts";
import {
  clearPendingEmits,
  decideExternalSync,
  hasUserDocChange,
  recordLocalEmit,
} from "./editor-sync.js";
import {
  isEditIntersectingLockedRegions,
  parseLockedRegions,
  type LockedRegionRange,
} from "./locked-regions.js";
import { normalizeSmartQuotes } from "./smart-quotes.js";

export interface CodeEditorCm6Props {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly diagnostics?: readonly DiagnosticItem[];
  readonly extraExtensions?: readonly Extension[];
  readonly ariaLabel?: string;
  readonly onChange?: (nextValue: string) => void;
  /** Invoked when the user presses `Ctrl+Enter` / `Cmd+Enter` inside the editor. */
  readonly onRunShortcut?: () => void;
  /** Exposes an imperative text-insert helper (used by `<CodeSymbolBar>` and native iPad bridge). */
  readonly onEditorReady?: (api: CodeEditorApi) => void;
}

export interface CodeEditorApi {
  readonly insertText: (text: string) => void;
  readonly focus: () => void;
  readonly getLockedRegions: () => readonly LockedRegionRange[];
}

const lockedLineDecoration = Decoration.line({ class: "oide-cm6-locked-line" });

const lockedRegionsField = StateField.define<readonly LockedRegionRange[]>({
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

export function isDarkTheme(theme: ThemeId): boolean {
  return theme === "dark" || theme === "hc-dark";
}

/**
 * Static module-level CodeMirror 6 theme bound to `--oide-*` CSS custom properties.
 * Mounted unlayered by StyleModule after CM6's `baseTheme` so light, dark, hc-light,
 * and hc-dark render crisp gutters, carets, selections, and typography without leaking
 * `<style>` tags on re-renders.
 */
export const oideEditorTheme: Extension = EditorView.theme({
  "&": {
    height: "100%",
    maxWidth: "100%",
    fontSize: "var(--oide-code-size)",
    fontVariantLigatures: "none",
    backgroundColor: "var(--oide-editor-bg)",
    color: "var(--oide-fg)",
  },
  "&.cm-focused": {
    outline: "2px solid var(--oide-focus-ring)",
    outlineOffset: "-2px",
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
  ".cm-activeLineGutter": {
    backgroundColor: "var(--oide-surface-raised)",
    color: "var(--oide-fg)",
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

const lockedRegionsGuard = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(externalSyncAnnotation) === true) {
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

const smartQuotesFilter = EditorState.transactionFilter.of((tr) => {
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
  return {
    changes: normalizedChanges,
    selection: tr.selection,
    scrollIntoView: tr.scrollIntoView,
  };
});

/**
 * Clean-room CodeMirror 6 base editor with:
 * - Locked regions guard (`@oide:locked-start` / `@lock-start`) + visual highlighting
 * - iPad German/typographic smart-quote normalization
 * - Theme token synchronization via `data-theme`
 * - Zero `innerHTML`
 */
export function CodeEditorCm6({
  value,
  theme,
  readOnly = false,
  diagnostics = [],
  extraExtensions = [],
  ariaLabel = "Code-Editor",
  onChange,
  onRunShortcut,
  onEditorReady,
}: CodeEditorCm6Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onRunShortcutRef = useRef(onRunShortcut);
  onRunShortcutRef.current = onRunShortcut;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const pendingEmitsRef = useRef<string[]>([]);

  useEffect(() => {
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
        lineNumbers(),
        oideEditorTheme,
        darkThemeCompartment.of(EditorView.darkTheme.of(isDarkTheme(themeRef.current))),
        runShortcutKeymap,
        lockedRegionsField,
        lockedLineDecorationsField,
        lockedRegionsGuard,
        smartQuotesFilter,
        EditorState.readOnly.of(readOnly),
        EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        updateListener,
        ...extraExtensions,
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;

    onEditorReady?.({
      insertText: (text: string) => {
        const clean = normalizeSmartQuotes(text);
        const sel = view.state.selection.main;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: clean },
          selection: { anchor: sel.from + clean.length },
          userEvent: "input",
        });
        view.focus();
      },
      focus: () => view.focus(),
      getLockedRegions: () => view.state.field(lockedRegionsField),
    });

    return () => {
      clearPendingEmits(pendingEmitsRef.current);
      view.destroy();
      viewRef.current = null;
    };
  }, [ariaLabel, readOnly]);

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

  // Synchronize external value changes without overwriting newer local input
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    const currentDoc = view.state.doc.toString();
    const decision = decideExternalSync(pendingEmitsRef.current, currentDoc, value);
    if (decision.action === "apply") {
      view.dispatch({
        changes: { from: decision.from, to: decision.to, insert: decision.insert },
        annotations: externalSyncAnnotation.of(true),
      });
    }
  }, [value]);

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;

  return (
    <div
      ref={containerRef}
      class="oide-cm6-host"
      data-theme={theme}
      data-diagnostic-errors={errorCount}
    />
  );
}
