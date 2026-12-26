import {
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  keymap,
  type DecorationSet,
} from "@codemirror/view";

export const setDebugBreakpoints = StateEffect.define<readonly number[]>();
export const setActiveDebugLine = StateEffect.define<number | null>();

function normalizeBreakpointLines(lines: readonly number[]): readonly number[] {
  const unique = new Set<number>();
  for (const raw of lines) {
    if (Number.isFinite(raw)) {
      const lineNo = Math.floor(raw);
      if (lineNo >= 1) {
        unique.add(lineNo);
      }
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

/**
 * Keeps breakpoints on their line of code when lines are inserted or deleted above them. They
 * follow the first visible character of the line, since Enter pressed in front of it leaves the
 * indentation behind. A breakpoint whose whole line is deleted disappears.
 */
function mapBreakpointLines(lines: readonly number[], tr: Transaction): readonly number[] {
  const mapped: number[] = [];
  for (const lineNo of lines) {
    if (lineNo > tr.startState.doc.lines) continue;
    const line = tr.startState.doc.line(lineNo);
    let deleted = false;
    tr.changes.iterChangedRanges((from, to) => {
      deleted ||= from <= line.from && to >= line.to && to - from > line.length;
    });
    const anchor = line.from + Math.max(0, line.text.search(/\S/));
    if (!deleted) mapped.push(tr.newDoc.lineAt(tr.changes.mapPos(anchor, 1)).number);
  }
  return normalizeBreakpointLines(mapped);
}

export const debugBreakpointsField = StateField.define<readonly number[]>({
  create() {
    return [];
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDebugBreakpoints)) {
        return normalizeBreakpointLines(effect.value);
      }
    }
    return tr.docChanged && value.length > 0 ? mapBreakpointLines(value, tr) : value;
  },
});

export const activeDebugLineField = StateField.define<number | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setActiveDebugLine)) {
        if (effect.value === null || !Number.isFinite(effect.value)) {
          return null;
        }
        const lineNo = Math.floor(effect.value);
        return lineNo >= 1 ? lineNo : null;
      }
    }
    return value;
  },
});

const activeDebugLineDecoration = Decoration.line({
  class: "oide-cm6-debug-line",
  attributes: { "data-debug-active-line": "true" },
});

const breakpointLineDecoration = Decoration.line({
  class: "oide-cm6-breakpoint-line",
  attributes: { "data-debug-breakpoint": "true" },
});

export const debugLineDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildDebugLineDecorations(state);
  },
  update(decorations, tr) {
    if (
      tr.docChanged ||
      tr.effects.some(
        (e) => e.is(setActiveDebugLine) || e.is(setDebugBreakpoints),
      )
    ) {
      return buildDebugLineDecorations(tr.state);
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function buildDebugLineDecorations(state: import("@codemirror/state").EditorState): DecorationSet {
  const activeLine = state.field(activeDebugLineField);
  const breakpoints = state.field(debugBreakpointsField);
  const lineCount = state.doc.lines;

  const lineEntries = new Map<number, { active: boolean; bp: boolean }>();
  for (const lineNo of breakpoints) {
    if (lineNo >= 1 && lineNo <= lineCount) {
      lineEntries.set(lineNo, { active: false, bp: true });
    }
  }
  if (activeLine !== null && activeLine >= 1 && activeLine <= lineCount) {
    const existing = lineEntries.get(activeLine);
    lineEntries.set(activeLine, { active: true, bp: existing?.bp ?? false });
  }

  const sortedLines = Array.from(lineEntries.keys()).sort((a, b) => a - b);
  const builder = new RangeSetBuilder<Decoration>();
  for (const lineNo of sortedLines) {
    const entry = lineEntries.get(lineNo)!;
    const line = state.doc.line(lineNo);
    if (entry.bp) {
      builder.add(line.from, line.from, breakpointLineDecoration);
    }
    if (entry.active) {
      builder.add(line.from, line.from, activeDebugLineDecoration);
    }
  }
  return builder.finish();
}

export class DebugGutterMarker extends GutterMarker {
  readonly lineNumber: number;
  readonly hasBreakpoint: boolean;
  readonly isActiveLine: boolean;
  readonly interactive: boolean;

  constructor(
    lineNumber: number,
    hasBreakpoint: boolean,
    isActiveLine: boolean,
    interactive: boolean,
  ) {
    super();
    this.lineNumber = lineNumber;
    this.hasBreakpoint = hasBreakpoint;
    this.isActiveLine = isActiveLine;
    this.interactive = interactive;
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof DebugGutterMarker &&
      other.lineNumber === this.lineNumber &&
      other.hasBreakpoint === this.hasBreakpoint &&
      other.isActiveLine === this.isActiveLine &&
      other.interactive === this.interactive
    );
  }

  override toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = [
      "oide-cm6-debug-marker",
      this.hasBreakpoint ? "oide-cm6-debug-marker--bp" : "",
      this.isActiveLine ? "oide-cm6-debug-marker--active" : "",
    ]
      .filter((c) => c.length > 0)
      .join(" ");

    if (this.interactive) {
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.setAttribute("aria-pressed", this.hasBreakpoint ? "true" : "false");
      el.setAttribute(
        "aria-label",
        this.hasBreakpoint
          ? `Haltepunkt in Zeile ${this.lineNumber} entfernen`
          : `Haltepunkt in Zeile ${this.lineNumber} setzen`,
      );
      el.title = this.hasBreakpoint
        ? `Haltepunkt Zeile ${this.lineNumber} (klicken zum Entfernen)`
        : `Haltepunkt in Zeile ${this.lineNumber} setzen`;
    } else if (this.isActiveLine) {
      el.setAttribute("aria-label", `Aktuelle Debug-Zeile ${this.lineNumber}`);
    }

    if (this.hasBreakpoint && this.isActiveLine) {
      el.textContent = "●▶";
    } else if (this.isActiveLine) {
      el.textContent = "▶";
    } else if (this.hasBreakpoint) {
      el.textContent = "●";
    } else {
      el.textContent = "";
    }
    return el;
  }
}

function createDebugGutterMarkersField(interactive: boolean): StateField<RangeSet<GutterMarker>> {
  return StateField.define<RangeSet<GutterMarker>>({
    create(state) {
      return buildDebugGutterMarkers(state, interactive);
    },
    update(markers, tr) {
      if (
        tr.docChanged ||
        tr.effects.some(
          (e) => e.is(setActiveDebugLine) || e.is(setDebugBreakpoints),
        )
      ) {
        return buildDebugGutterMarkers(tr.state, interactive);
      }
      return markers;
    },
  });
}

export const debugGutterMarkersField = createDebugGutterMarkersField(true);

function buildDebugGutterMarkers(
  state: import("@codemirror/state").EditorState,
  interactive: boolean,
): RangeSet<GutterMarker> {
  const activeLine = state.field(activeDebugLineField);
  const breakpoints = state.field(debugBreakpointsField);
  const lineCount = state.doc.lines;

  const lineEntries = new Map<number, { active: boolean; bp: boolean }>();
  for (const lineNo of breakpoints) {
    if (lineNo >= 1 && lineNo <= lineCount) {
      lineEntries.set(lineNo, { active: false, bp: true });
    }
  }
  if (activeLine !== null && activeLine >= 1 && activeLine <= lineCount) {
    const existing = lineEntries.get(activeLine);
    lineEntries.set(activeLine, { active: true, bp: existing?.bp ?? false });
  }

  const sortedLines = Array.from(lineEntries.keys()).sort((a, b) => a - b);
  const builder = new RangeSetBuilder<GutterMarker>();
  for (const lineNo of sortedLines) {
    const entry = lineEntries.get(lineNo)!;
    const line = state.doc.line(lineNo);
    builder.add(
      line.from,
      line.from,
      new DebugGutterMarker(lineNo, entry.bp, entry.active, interactive),
    );
  }
  return builder.finish();
}

const emptyDebugGutterMarker = new DebugGutterMarker(0, false, false, false);

/**
 * Unlayered CM6 theme for breakpoints & active debug source line.
 * High-specificity `.cm-line.cm-activeLine.oide-cm6-debug-line` guarantees the
 * active debug line always wins over `.cm-activeLine` regardless of StyleModule order.
 */
export const debugEditorTheme: Extension = EditorView.theme({
  ".cm-gutter.oide-cm6-debug-gutter": {
    width: "26px",
    minWidth: "26px",
    cursor: "pointer",
    userSelect: "none",
    touchAction: "manipulation",
  },
  ".cm-gutter.oide-cm6-debug-gutter .cm-gutterElement": {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "0 2px",
  },
  ".cm-gutter.oide-cm6-debug-gutter .cm-gutterElement:hover": {
    backgroundColor: "var(--oide-accent-soft)",
  },
  ".oide-cm6-debug-marker": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "22px",
    height: "20px",
    borderRadius: "4px",
    fontSize: "11px",
    lineHeight: "1",
    fontWeight: "700",
    letterSpacing: "-1px",
  },
  ".oide-cm6-debug-marker--bp": {
    color: "var(--oide-danger)",
  },
  ".oide-cm6-debug-marker--active": {
    color: "var(--oide-accent)",
  },
  ".oide-cm6-debug-marker--bp.oide-cm6-debug-marker--active": {
    color: "var(--oide-danger)",
  },
  ".cm-line.oide-cm6-breakpoint-line": {
    borderLeft: "2px dotted var(--oide-danger)",
  },
  ".cm-line.oide-cm6-debug-line, .cm-line.cm-activeLine.oide-cm6-debug-line": {
    backgroundColor: "var(--oide-accent-soft)",
    borderLeft: "3px solid var(--oide-accent)",
    fontWeight: "500",
  },
});

/**
 * Centers the active debug line by scrolling the editor only. CodeMirror's default would go on
 * to center the line in every surrounding container as well, which shifts the whole page when
 * the line is near the end of the file.
 */
const debugLineScrollHandler: Extension = EditorView.scrollHandler.of((view, range, { y }) => {
  const activeLine = view.state.field(activeDebugLineField);
  if (y !== "center" || activeLine === null || activeLine > view.state.doc.lines) {
    return false;
  }
  if (range.head !== view.state.doc.line(activeLine).from) {
    return false;
  }
  // `coordsAtPos` is not allowed here; CodeMirror has already rendered the line, so measure it.
  const line = view.contentDOM.querySelector(".oide-cm6-debug-line")?.getBoundingClientRect();
  if (line !== undefined) {
    const box = view.scrollDOM.getBoundingClientRect();
    view.scrollDOM.scrollTop += (line.top + line.bottom - box.top - box.bottom) / 2;
    view.scrollDOM.scrollLeft = 0;
  }
  return true;
});

export interface DebugExtensionOptions {
  readonly interactive?: boolean;
  readonly getOnToggleBreakpoint?: () => ((lineNumber: number) => void) | undefined;
  /** Receives the new lines when an edit has moved or deleted breakpoints. */
  readonly getOnBreakpointsMoved?: () => ((lines: readonly number[]) => void) | undefined;
}

/**
 * Toggles a breakpoint on the editor's current primary cursor line.
 * Returns `true` if a toggle handler was invoked.
 */
export function toggleBreakpointAtCursor(
  state: import("@codemirror/state").EditorState,
  onToggleBreakpoint: ((lineNumber: number) => void) | undefined,
): boolean {
  if (onToggleBreakpoint === undefined) {
    return false;
  }
  const lineNo = state.doc.lineAt(state.selection.main.head).number;
  onToggleBreakpoint(lineNo);
  return true;
}

/**
 * Clean-room CodeMirror 6 debugger extension providing:
 * - Touchable, keyboard- and ARIA-accessible breakpoint gutter (`F9` / `Mod-Shift-B` + gutter click/keys)
 * - Active debug source line highlight (color-independent: `▶` arrow + left border + tint)
 * - Strictly non-interactive markers when no `onToggleBreakpoint` handler is supplied
 * - Zero `innerHTML`, zero external CSS edits
 */
export function createDebugExtension(options: DebugExtensionOptions = {}): Extension {
  const interactive =
    options.interactive ?? (options.getOnToggleBreakpoint !== undefined);
  const markersField = interactive
    ? debugGutterMarkersField
    : createDebugGutterMarkersField(false);

  const debugGutter = gutter({
    class: "oide-cm6-debug-gutter",
    markers: (view) => view.state.field(markersField),
    lineMarker(view, line, otherMarkers) {
      if (!interactive || otherMarkers.length > 0) {
        return null;
      }
      const lineNo = view.state.doc.lineAt(line.from).number;
      return new DebugGutterMarker(lineNo, false, false, true);
    },
    initialSpacer: () => emptyDebugGutterMarker,
    domEventHandlers: {
      click(view, line) {
        const handler = options.getOnToggleBreakpoint?.();
        if (!handler) {
          return false;
        }
        const lineNo = view.state.doc.lineAt(line.from).number;
        handler(lineNo);
        return true;
      },
      keydown(view, line, event) {
        const handler = options.getOnToggleBreakpoint?.();
        if (!handler) {
          return false;
        }
        const keyEvent = event as KeyboardEvent;
        if (keyEvent.key === "Enter" || keyEvent.key === " ") {
          keyEvent.preventDefault();
          const lineNo = view.state.doc.lineAt(line.from).number;
          handler(lineNo);
          return true;
        }
        return false;
      },
    },
  });

  const reportMovedBreakpoints = EditorView.updateListener.of((update) => {
    if (!update.docChanged) {
      return;
    }
    const before = update.startState.field(debugBreakpointsField, false);
    const after = update.state.field(debugBreakpointsField, false);
    const setFromOutside = update.transactions.some((tr) =>
      tr.effects.some((e) => e.is(setDebugBreakpoints)),
    );
    if (before === undefined || after === undefined || setFromOutside) {
      return;
    }
    if (before.join() !== after.join()) {
      options.getOnBreakpointsMoved?.()?.(after);
    }
  });

  const debugKeymap = keymap.of([
    {
      key: "F9",
      run(view) {
        return toggleBreakpointAtCursor(view.state, options.getOnToggleBreakpoint?.());
      },
    },
    {
      key: "Mod-Shift-b",
      run(view) {
        return toggleBreakpointAtCursor(view.state, options.getOnToggleBreakpoint?.());
      },
    },
  ]);

  return [
    debugBreakpointsField,
    activeDebugLineField,
    debugLineDecorationsField,
    markersField,
    debugGutter,
    reportMovedBreakpoints,
    debugKeymap,
    debugLineScrollHandler,
    debugEditorTheme,
  ];
}
