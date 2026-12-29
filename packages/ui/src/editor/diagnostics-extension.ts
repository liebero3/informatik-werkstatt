import {
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  hoverTooltip,
  showTooltip,
  type DecorationSet,
  type Tooltip,
} from "@codemirror/view";
import type { DiagnosticItem, DiagnosticSeverity } from "@oide/contracts";

export type EditorDiagnosticSeverity = DiagnosticSeverity;

export interface EditorDiagnosticQuickFix {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
}

/**
 * Editor-facing diagnostic model for inline squiggles, gutter markers,
 * hover/tap popovers, and jump-to-line navigation.
 */
export interface EditorDiagnostic {
  readonly id: string;
  readonly severity: EditorDiagnosticSeverity;
  readonly code?: string;
  readonly message: string;
  readonly hint?: string;
  /** 1-based start line. */
  readonly line: number;
  /** 1-based start column (defaults to 1). */
  readonly column?: number;
  /** 1-based end line (defaults to `line`). */
  readonly endLine?: number;
  /** 1-based end column. */
  readonly endColumn?: number;
  readonly quickFixes?: readonly EditorDiagnosticQuickFix[];
}

export type EditorDiagnosticInput = EditorDiagnostic | DiagnosticItem;

function isContractDiagnosticItem(item: EditorDiagnosticInput): item is DiagnosticItem {
  return "targetRef" in item && "messageDe" in item;
}

/**
 * Normalizes either a contract `DiagnosticItem` or an `EditorDiagnostic` into an
 * `EditorDiagnostic` with 1-based line/column coordinates. Non-text-range contract
 * diagnostics return `null` (not attachable to a specific line).
 */
export function normalizeEditorDiagnostic(item: EditorDiagnosticInput): EditorDiagnostic | null {
  if (!isContractDiagnosticItem(item)) {
    return item;
  }
  if (item.targetRef.kind !== "text_range") {
    return null;
  }
  const quickFixes: EditorDiagnosticQuickFix[] | undefined = item.quickFixes?.map((q) => ({
    id: q.id,
    title: q.titleDe,
    ...(q.descriptionDe !== undefined ? { description: q.descriptionDe } : {}),
  }));
  return {
    id: item.id,
    severity: item.severity,
    code: item.code,
    message: item.messageDe,
    ...(item.hintDe !== undefined ? { hint: item.hintDe } : {}),
    line: item.targetRef.startLine,
    column: item.targetRef.startCol,
    endLine: item.targetRef.endLine,
    endColumn: item.targetRef.endCol,
    ...(quickFixes !== undefined && quickFixes.length > 0 ? { quickFixes } : {}),
  };
}

export function normalizeEditorDiagnostics(
  items: readonly EditorDiagnosticInput[],
): readonly EditorDiagnostic[] {
  const result: EditorDiagnostic[] = [];
  for (const item of items) {
    const normalized = normalizeEditorDiagnostic(item);
    if (normalized !== null) {
      result.push(normalized);
    }
  }
  return result;
}

export const setEditorDiagnostics = StateEffect.define<readonly EditorDiagnostic[]>();
export const setJumpHighlightLine = StateEffect.define<number | null>();

interface PinnedDiagnosticState {
  readonly pos: number;
  readonly diagnostics: readonly EditorDiagnostic[];
}

const setPinnedDiagnostic = StateEffect.define<PinnedDiagnosticState | null>();

const SEVERITY_RANK: Readonly<Record<EditorDiagnosticSeverity, number>> = {
  error: 3,
  warning: 2,
  info: 1,
  hint: 0,
};

function severityLabelDe(severity: EditorDiagnosticSeverity): string {
  switch (severity) {
    case "error":
      return "Fehler";
    case "warning":
      return "Warnung";
    case "info":
      return "Hinweis";
    case "hint":
      return "Tipp";
  }
}

/**
 * Safely clamps a 1-based `(line, column)` pair to a valid document character offset.
 */
export function clampEditorPosition(doc: Text, line: number, column = 1): number {
  const safeLine = Math.max(1, Math.min(doc.lines, Math.floor(Number.isFinite(line) ? line : 1)));
  const lineInfo = doc.line(safeLine);
  const safeCol = Math.max(1, Math.floor(Number.isFinite(column) ? column : 1));
  return Math.min(lineInfo.to, lineInfo.from + (safeCol - 1));
}

export interface ClampedDiagnosticSpan {
  readonly from: number;
  readonly to: number;
  readonly lineNumber: number;
  readonly isEmptyLine: boolean;
}

/**
 * Resolves an `EditorDiagnostic` into a clamped non-empty character span where possible
 * so zero-width parser errors (e.g. missing `;` at EOL) remain visibly underlined.
 */
export function clampDiagnosticSpan(doc: Text, diag: EditorDiagnostic): ClampedDiagnosticSpan {
  const startLine = Math.max(
    1,
    Math.min(doc.lines, Math.floor(Number.isFinite(diag.line) ? diag.line : 1)),
  );
  const lineInfo = doc.line(startLine);
  let from = clampEditorPosition(doc, startLine, diag.column ?? 1);
  let to = clampEditorPosition(
    doc,
    diag.endLine ?? startLine,
    diag.endColumn ?? (diag.column ?? 1) + 1,
  );

  if (to < from) {
    const tmp = from;
    from = to;
    to = tmp;
  }

  if (from === to) {
    if (lineInfo.from === lineInfo.to) {
      return { from: lineInfo.from, to: lineInfo.to, lineNumber: startLine, isEmptyLine: true };
    }
    if (to < lineInfo.to) {
      to = Math.min(lineInfo.to, from + 1);
    } else if (from > lineInfo.from) {
      from = Math.max(lineInfo.from, to - 1);
    }
  }

  return { from, to, lineNumber: startLine, isEmptyLine: false };
}

export const editorDiagnosticsField = StateField.define<readonly EditorDiagnostic[]>({
  create() {
    return [];
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorDiagnostics)) {
        return effect.value;
      }
    }
    return value;
  },
});

const jumpHighlightLineField = StateField.define<number | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setJumpHighlightLine)) {
        return effect.value;
      }
    }
    if (tr.docChanged) {
      return null;
    }
    return value;
  },
});

const MARK_DECORATIONS: Readonly<Record<EditorDiagnosticSeverity, Decoration>> = {
  error: Decoration.mark({ class: "oide-cm6-diag-error" }),
  warning: Decoration.mark({ class: "oide-cm6-diag-warning" }),
  info: Decoration.mark({ class: "oide-cm6-diag-info" }),
  hint: Decoration.mark({ class: "oide-cm6-diag-info" }),
};

const EMPTY_LINE_DECORATIONS: Readonly<Record<EditorDiagnosticSeverity, Decoration>> = {
  error: Decoration.line({ class: "oide-cm6-diag-line-error" }),
  warning: Decoration.line({ class: "oide-cm6-diag-line-warning" }),
  info: Decoration.line({ class: "oide-cm6-diag-line-info" }),
  hint: Decoration.line({ class: "oide-cm6-diag-line-info" }),
};

const jumpLineDecoration = Decoration.line({ class: "oide-cm6-jump-line" });

function buildDiagnosticDecorations(
  doc: Text,
  diagnostics: readonly EditorDiagnostic[],
  jumpLine: number | null,
): DecorationSet {
  const entries: { from: number; to: number; deco: Decoration }[] = [];

  if (jumpLine !== null && jumpLine >= 1 && jumpLine <= doc.lines) {
    const lineInfo = doc.line(jumpLine);
    entries.push({ from: lineInfo.from, to: lineInfo.from, deco: jumpLineDecoration });
  }

  for (const diag of diagnostics) {
    const span = clampDiagnosticSpan(doc, diag);
    if (span.isEmptyLine || span.from === span.to) {
      const lineInfo = doc.line(span.lineNumber);
      entries.push({
        from: lineInfo.from,
        to: lineInfo.from,
        deco: EMPTY_LINE_DECORATIONS[diag.severity],
      });
    } else {
      entries.push({
        from: span.from,
        to: span.to,
        deco: MARK_DECORATIONS[diag.severity],
      });
    }
  }

  entries.sort((a, b) => a.from - b.from || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  for (const entry of entries) {
    builder.add(entry.from, entry.to, entry.deco);
  }
  return builder.finish();
}

export const diagnosticDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildDiagnosticDecorations(
      state.doc,
      state.field(editorDiagnosticsField),
      state.field(jumpHighlightLineField),
    );
  },
  update(decorations, tr) {
    const hasDiagEffect = tr.effects.some(
      (e) => e.is(setEditorDiagnostics) || e.is(setJumpHighlightLine),
    );
    if (!tr.docChanged && !hasDiagEffect) {
      return decorations;
    }
    return buildDiagnosticDecorations(
      tr.state.doc,
      tr.state.field(editorDiagnosticsField),
      tr.state.field(jumpHighlightLineField),
    );
  },
  provide: (field) => EditorView.decorations.from(field),
});

const SVG_NS = "http://www.w3.org/2000/svg";

function createSeverityIconSvg(severity: EditorDiagnosticSeverity): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");

  if (severity === "error") {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "6");
    circle.setAttribute("cy", "6");
    circle.setAttribute("r", "5");
    circle.setAttribute("fill", "currentColor");
    svg.appendChild(circle);

    const cross = document.createElementNS(SVG_NS, "path");
    cross.setAttribute("d", "M4 4L8 8M8 4L4 8");
    cross.setAttribute("stroke", "var(--oide-fg-inverse)");
    cross.setAttribute("stroke-width", "1.4");
    cross.setAttribute("stroke-linecap", "round");
    svg.appendChild(cross);
  } else if (severity === "warning") {
    const tri = document.createElementNS(SVG_NS, "path");
    tri.setAttribute("d", "M6 1.2L11 10.2H1L6 1.2Z");
    tri.setAttribute("fill", "currentColor");
    svg.appendChild(tri);

    const mark = document.createElementNS(SVG_NS, "path");
    mark.setAttribute("d", "M6 4.5V7.2M6 8.7V9.1");
    mark.setAttribute("stroke", "var(--oide-fg-inverse)");
    mark.setAttribute("stroke-width", "1.3");
    mark.setAttribute("stroke-linecap", "round");
    svg.appendChild(mark);
  } else {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "6");
    circle.setAttribute("cy", "6");
    circle.setAttribute("r", "5");
    circle.setAttribute("fill", "currentColor");
    svg.appendChild(circle);

    const info = document.createElementNS(SVG_NS, "path");
    info.setAttribute("d", "M6 3.5V3.9M6 5.4V8.6");
    info.setAttribute("stroke", "var(--oide-fg-inverse)");
    info.setAttribute("stroke-width", "1.3");
    info.setAttribute("stroke-linecap", "round");
    svg.appendChild(info);
  }

  return svg;
}

class DiagnosticGutterMarker extends GutterMarker {
  readonly severity: EditorDiagnosticSeverity;
  readonly count: number;
  readonly firstMessage: string;

  constructor(severity: EditorDiagnosticSeverity, count: number, firstMessage: string) {
    super();
    this.severity = severity;
    this.count = count;
    this.firstMessage = firstMessage;
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof DiagnosticGutterMarker &&
      other.severity === this.severity &&
      other.count === this.count &&
      other.firstMessage === this.firstMessage
    );
  }

  override toDOM(): HTMLElement {
    const btn = document.createElement("span");
    btn.className = `oide-cm6-gutter-marker oide-cm6-gutter-marker--${this.severity}`;
    const label = `${severityLabelDe(this.severity)}${this.count > 1 ? ` (${this.count})` : ""}: ${this.firstMessage}`;
    btn.setAttribute("role", "img");
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
    btn.appendChild(createSeverityIconSvg(this.severity));
    return btn;
  }
}

/**
 * Pure helper grouping diagnostics by clamped 1-based line number and choosing
 * the highest-severity diagnostic for each line's gutter marker.
 */
export function groupDiagnosticsByLine(
  doc: Text,
  diagnostics: readonly EditorDiagnostic[],
): Map<number, { severity: EditorDiagnosticSeverity; items: EditorDiagnostic[] }> {
  const map = new Map<number, { severity: EditorDiagnosticSeverity; items: EditorDiagnostic[] }>();
  for (const diag of diagnostics) {
    const lineNo = Math.max(
      1,
      Math.min(doc.lines, Math.floor(Number.isFinite(diag.line) ? diag.line : 1)),
    );
    const existing = map.get(lineNo);
    if (existing === undefined) {
      map.set(lineNo, { severity: diag.severity, items: [diag] });
    } else {
      existing.items.push(diag);
      if (SEVERITY_RANK[diag.severity] > SEVERITY_RANK[existing.severity]) {
        existing.severity = diag.severity;
      }
    }
  }
  return map;
}

function buildDiagnosticGutterSet(
  doc: Text,
  diagnostics: readonly EditorDiagnostic[],
): RangeSet<GutterMarker> {
  const grouped = groupDiagnosticsByLine(doc, diagnostics);
  const lineNumbers = [...grouped.keys()].sort((a, b) => a - b);
  const builder = new RangeSetBuilder<GutterMarker>();
  for (const lineNo of lineNumbers) {
    const entry = grouped.get(lineNo);
    if (!entry || entry.items.length === 0) continue;
    const lineInfo = doc.line(lineNo);
    builder.add(
      lineInfo.from,
      lineInfo.from,
      new DiagnosticGutterMarker(
        entry.severity,
        entry.items.length,
        entry.items[0]!.message,
      ),
    );
  }
  return builder.finish();
}

const diagnosticGutterMarkersField = StateField.define<RangeSet<GutterMarker>>({
  create(state) {
    return buildDiagnosticGutterSet(state.doc, state.field(editorDiagnosticsField));
  },
  update(markers, tr) {
    const hasDiagEffect = tr.effects.some((e) => e.is(setEditorDiagnostics));
    if (!tr.docChanged && !hasDiagEffect) {
      return markers;
    }
    return buildDiagnosticGutterSet(tr.state.doc, tr.state.field(editorDiagnosticsField));
  },
});

/**
 * Builds a diagnostic tooltip DOM element strictly via DOM APIs (zero `innerHTML`).
 */
export function buildDiagnosticTooltipDom(
  diagnostics: readonly EditorDiagnostic[],
  options: {
    readonly readOnly: boolean;
    readonly onApplyQuickFix?: (diagnosticId: string, quickFixId: string) => void;
    readonly onClose?: () => void;
  },
): HTMLElement {
  const container = document.createElement("div");
  container.className = "oide-cm6-diag-tooltip";
  container.setAttribute("role", "status");

  for (const diag of diagnostics) {
    const item = document.createElement("div");
    item.className = `oide-cm6-diag-tooltip-item oide-cm6-diag-tooltip-item--${diag.severity}`;

    const header = document.createElement("div");
    header.className = "oide-cm6-diag-tooltip-header";

    const badge = document.createElement("span");
    badge.className = `oide-cm6-diag-tooltip-badge oide-cm6-diag-tooltip-badge--${diag.severity}`;
    badge.textContent =
      diag.code !== undefined
        ? `${severityLabelDe(diag.severity)} [${diag.code}]`
        : severityLabelDe(diag.severity);
    header.appendChild(badge);

    const loc = document.createElement("span");
    loc.className = "oide-cm6-diag-tooltip-loc";
    loc.textContent = `Zeile ${diag.line}${diag.column !== undefined ? `, Spalte ${diag.column}` : ""}`;
    header.appendChild(loc);
    item.appendChild(header);

    const msg = document.createElement("div");
    msg.className = "oide-cm6-diag-tooltip-msg";
    msg.textContent = diag.message;
    item.appendChild(msg);

    if (diag.hint !== undefined && diag.hint.length > 0) {
      const hint = document.createElement("div");
      hint.className = "oide-cm6-diag-tooltip-hint";
      hint.textContent = diag.hint;
      item.appendChild(hint);
    }

    if (
      !options.readOnly &&
      options.onApplyQuickFix !== undefined &&
      diag.quickFixes !== undefined &&
      diag.quickFixes.length > 0
    ) {
      const actions = document.createElement("div");
      actions.className = "oide-cm6-diag-tooltip-actions";
      for (const fix of diag.quickFixes) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "oide-cm6-diag-quickfix-btn";
        btn.textContent = fix.title;
        if (fix.description !== undefined) {
          btn.title = fix.description;
        }
        // The cursor stays in the editor; on tablets this also keeps the keyboard as it is.
        btn.addEventListener("mousedown", (ev) => ev.preventDefault());
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          options.onApplyQuickFix?.(diag.id, fix.id);
          options.onClose?.();
        });
        actions.appendChild(btn);
      }
      item.appendChild(actions);
    }

    container.appendChild(item);
  }

  return container;
}

export const diagnosticsTheme: Extension = EditorView.theme({
  ".oide-cm6-diag-error": {
    textDecoration: "underline wavy var(--oide-danger)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "2px",
  },
  ".oide-cm6-diag-warning": {
    textDecoration: "underline dashed var(--oide-warning)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "2px",
  },
  ".oide-cm6-diag-info": {
    textDecoration: "underline dotted var(--oide-info)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "2px",
  },
  ".oide-cm6-diag-line-error": {
    borderBottom: "2px solid var(--oide-danger)",
  },
  ".oide-cm6-diag-line-warning": {
    borderBottom: "2px dashed var(--oide-warning)",
  },
  ".oide-cm6-diag-line-info": {
    borderBottom: "2px dotted var(--oide-info)",
  },
  ".cm-line.oide-cm6-jump-line, .cm-line.cm-activeLine.oide-cm6-jump-line": {
    backgroundColor: "var(--oide-accent-soft)",
  },
  ".cm-gutter.oide-cm6-diag-gutter": {
    width: "18px",
    minWidth: "18px",
    cursor: "pointer",
  },
  ".oide-cm6-gutter-marker": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "16px",
    height: "100%",
  },
  ".oide-cm6-gutter-marker--error": {
    color: "var(--oide-danger)",
  },
  ".oide-cm6-gutter-marker--warning": {
    color: "var(--oide-warning)",
  },
  ".oide-cm6-gutter-marker--info, .oide-cm6-gutter-marker--hint": {
    color: "var(--oide-info)",
  },
  ".cm-tooltip": {
    border: "1px solid var(--oide-border-strong)",
    backgroundColor: "var(--oide-surface)",
    color: "var(--oide-fg)",
    borderRadius: "var(--oide-radius-sm, 8px)",
    boxShadow: "var(--oide-shadow-md)",
    zIndex: "var(--oide-z-popover, 60)",
    maxWidth: "min(360px, calc(100vw - 24px))",
  },
  ".oide-cm6-diag-tooltip": {
    padding: "8px 10px",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    fontFamily: "var(--oide-font-sans)",
    fontSize: "12.5px",
    lineHeight: "1.45",
  },
  ".oide-cm6-diag-tooltip-item": {
    display: "flex",
    flexDirection: "column",
    gap: "3px",
  },
  ".oide-cm6-diag-tooltip-header": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  ".oide-cm6-diag-tooltip-badge": {
    fontWeight: "600",
    fontSize: "11.5px",
  },
  ".oide-cm6-diag-tooltip-badge--error": {
    color: "var(--oide-danger)",
  },
  ".oide-cm6-diag-tooltip-badge--warning": {
    color: "var(--oide-warning)",
  },
  ".oide-cm6-diag-tooltip-badge--info, .oide-cm6-diag-tooltip-badge--hint": {
    color: "var(--oide-info)",
  },
  ".oide-cm6-diag-tooltip-loc": {
    fontSize: "11px",
    color: "var(--oide-fg-muted)",
  },
  ".oide-cm6-diag-tooltip-msg": {
    color: "var(--oide-fg)",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-diag-tooltip-hint": {
    fontSize: "11.5px",
    color: "var(--oide-fg-muted)",
  },
  ".oide-cm6-diag-tooltip-actions": {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
    marginTop: "4px",
  },
  ".oide-cm6-diag-quickfix-btn": {
    minHeight: "var(--oide-touch-min, 32px)",
    padding: "4px 10px",
    borderRadius: "6px",
    border: "1px solid var(--oide-border-strong)",
    backgroundColor: "var(--oide-surface-raised)",
    color: "var(--oide-fg)",
    cursor: "pointer",
    fontSize: "12px",
    fontWeight: "500",
  },
});

/** Taking the focus on a touch screen would open the keyboard. */
function mayTakeFocus(): boolean {
  return !(
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

export interface DiagnosticsExtensionOptions {
  readonly getOnApplyQuickFix?: () =>
    | ((diagnosticId: string, quickFixId: string) => void)
    | undefined;
}

/**
 * Creates the full clean-room inline diagnostics extension bundle:
 * - StateFields for diagnostics, wavy/dashed/dotted underlines, and gutter markers
 * - Desktop hover tooltip + touch/click pinned popover (iPad-safe)
 * - Unlayered `EditorView.theme(...)` styling across all 4 themes
 */
export function createDiagnosticsExtension(
  options: DiagnosticsExtensionOptions = {},
): Extension {
  /** The popover with the clicked button closes, so the editor takes over the focus. */
  const createTooltipDom = (
    view: EditorView,
    diagnostics: readonly EditorDiagnostic[],
    onClose?: () => void,
  ): HTMLElement => {
    const onApply = options.getOnApplyQuickFix?.();
    return buildDiagnosticTooltipDom(diagnostics, {
      readOnly: view.state.readOnly,
      ...(onApply !== undefined
        ? {
            onApplyQuickFix: (diagnosticId: string, quickFixId: string) => {
              onApply(diagnosticId, quickFixId);
              if (mayTakeFocus()) {
                view.focus();
              }
            },
          }
        : {}),
      ...(onClose !== undefined ? { onClose } : {}),
    });
  };

  const pinnedField = StateField.define<PinnedDiagnosticState | null>({
    create() {
      return null;
    },
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setPinnedDiagnostic)) {
          return effect.value;
        }
        if (effect.is(setEditorDiagnostics)) {
          return null;
        }
      }
      if (tr.docChanged) {
        return null;
      }
      return value;
    },
    provide: (field) =>
      showTooltip.from(field, (pinned): Tooltip | null => {
        if (pinned === null || pinned.diagnostics.length === 0) {
          return null;
        }
        return {
          pos: pinned.pos,
          above: true,
          strictSide: false,
          create(view) {
            return {
              dom: createTooltipDom(view, pinned.diagnostics, () => {
                view.dispatch({ effects: setPinnedDiagnostic.of(null) });
              }),
            };
          },
        };
      }),
  });

  const diagGutter = gutter({
    class: "oide-cm6-diag-gutter",
    markers: (view) => view.state.field(diagnosticGutterMarkersField),
    domEventHandlers: {
      mousedown(_view, _line, event) {
        event.preventDefault();
        return true;
      },
      click(view, line) {
        const lineNo = view.state.doc.lineAt(line.from).number;
        const grouped = groupDiagnosticsByLine(
          view.state.doc,
          view.state.field(editorDiagnosticsField),
        );
        const entry = grouped.get(lineNo);
        if (!entry || entry.items.length === 0) {
          view.dispatch({ effects: setPinnedDiagnostic.of(null) });
          return false;
        }
        const current = view.state.field(pinnedField);
        if (current !== null && current.pos === line.from) {
          view.dispatch({ effects: setPinnedDiagnostic.of(null) });
        } else {
          view.dispatch({
            effects: setPinnedDiagnostic.of({ pos: line.from, diagnostics: entry.items }),
          });
        }
        return true;
      },
    },
  });

  const diagHover = hoverTooltip((view, pos) => {
    const diagnostics = view.state.field(editorDiagnosticsField);
    if (diagnostics.length === 0) {
      return null;
    }
    const matching: EditorDiagnostic[] = [];
    let spanFrom = pos;
    let spanTo = pos;
    for (const diag of diagnostics) {
      const span = clampDiagnosticSpan(view.state.doc, diag);
      if (pos >= span.from && pos <= span.to) {
        matching.push(diag);
        spanFrom = Math.min(spanFrom, span.from);
        spanTo = Math.max(spanTo, span.to);
      }
    }
    if (matching.length === 0) {
      return null;
    }
    return {
      pos: spanFrom,
      end: spanTo,
      above: true,
      create: () => ({ dom: createTooltipDom(view, matching) }),
    };
  });

  const dismissHandlers = EditorView.domEventHandlers({
    keydown(event, view) {
      if (event.key === "Escape" && view.state.field(pinnedField) !== null) {
        view.dispatch({ effects: setPinnedDiagnostic.of(null) });
        return true;
      }
      return false;
    },
  });

  return [
    editorDiagnosticsField,
    jumpHighlightLineField,
    diagnosticDecorationsField,
    diagnosticGutterMarkersField,
    pinnedField,
    diagGutter,
    diagHover,
    dismissHandlers,
    diagnosticsTheme,
  ];
}

/**
 * Safely clamps `(line, column)` to `view.state.doc`, updates selection,
 * scrolls the target line into view, highlights the line, and optionally focuses the editor.
 * Returns the clamped document offset.
 */
export function jumpToEditorPosition(
  view: EditorView,
  line: number,
  column = 1,
  options: {
    readonly endLine?: number;
    readonly endColumn?: number;
    readonly focus?: boolean;
  } = {},
): number {
  const doc = view.state.doc;
  const anchor = clampEditorPosition(doc, line, column);
  const head =
    options.endLine !== undefined || options.endColumn !== undefined
      ? clampEditorPosition(doc, options.endLine ?? line, options.endColumn ?? column)
      : anchor;
  const clampedLine = Math.max(
    1,
    Math.min(doc.lines, Math.floor(Number.isFinite(line) ? line : 1)),
  );

  view.dispatch({
    selection: { anchor, head },
    effects: [
      EditorView.scrollIntoView(anchor, { y: "center" }),
      setJumpHighlightLine.of(clampedLine),
    ],
  });

  if (options.focus ?? mayTakeFocus()) {
    view.focus();
  }

  return anchor;
}
