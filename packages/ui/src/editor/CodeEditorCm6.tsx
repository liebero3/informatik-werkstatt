import { useEffect, useRef } from "preact/hooks";
import { Annotation, EditorState, RangeSetBuilder, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, lineNumbers, type DecorationSet } from "@codemirror/view";
import type { DiagnosticItem, ThemeId } from "@oide/contracts";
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

const externalSyncAnnotation = Annotation.define<boolean>();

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
  onEditorReady,
}: CodeEditorCm6Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const parent = containerRef.current;
    if (parent === null) {
      return;
    }

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        onChangeRef.current?.(update.state.doc.toString());
      }
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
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
      view.destroy();
      viewRef.current = null;
    };
  }, [ariaLabel, readOnly]);

  // Synchronize external value changes without recreating the EditorView
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== value) {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: value },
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
