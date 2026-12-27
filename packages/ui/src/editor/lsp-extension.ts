import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  EditorView,
  ViewPlugin,
  hoverTooltip,
  showTooltip,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";

/**
 * Framework-agnostic, structured-cloneable completion item kind.
 */
export type EditorCompletionKind =
  | "method"
  | "field"
  | "class"
  | "variable"
  | "keyword"
  | "snippet"
  | "function"
  | "property"
  | "constant"
  | "type"
  | "text";

/**
 * Framework-agnostic, serializable completion item for `CodeEditorCm6`.
 */
export interface EditorCompletionItem {
  readonly label: string;
  readonly kind: EditorCompletionKind;
  readonly detail?: string;
  readonly documentation?: string;
  readonly insertText?: string;
}

/**
 * Framework-agnostic, serializable hover payload for `CodeEditorCm6`.
 */
export interface EditorHoverInfo {
  readonly signature: string;
  readonly documentation?: string;
  readonly from: number;
  readonly to: number;
}

/**
 * Framework-agnostic, serializable signature help payload for `CodeEditorCm6`.
 */
export interface EditorSignatureInfo {
  readonly label: string;
  readonly activeParameter: number;
  readonly parameters: readonly string[];
  readonly documentation?: string;
}

/**
 * Async LSP adapter contract consumed by `createLspExtension` and `<CodeEditorCm6 lspProvider={...} />`.
 */
export interface EditorLspProvider {
  complete(
    source: string,
    offset: number,
    explicit: boolean,
  ): Promise<readonly EditorCompletionItem[]>;
  hover(source: string, offset: number): Promise<EditorHoverInfo | null>;
  signatureHelp(source: string, offset: number): Promise<EditorSignatureInfo | null>;
  readonly enabled?: boolean;
  /** Text behind which suggestions open while typing, only `.` if missing. Java also has `::`. */
  readonly completionTriggers?: readonly string[];
}

export interface SignatureHelpTooltipState {
  readonly pos: number;
  readonly info: EditorSignatureInfo;
}

export const setSignatureHelp = StateEffect.define<SignatureHelpTooltipState | null>();

const CM6_COMPLETION_TYPE: Readonly<Record<EditorCompletionKind, string>> = {
  method: "method",
  field: "property",
  class: "class",
  variable: "variable",
  keyword: "keyword",
  snippet: "text",
  function: "function",
  property: "property",
  constant: "constant",
  type: "type",
  text: "text",
};

/**
 * Maps an `EditorCompletionKind` to a CodeMirror 6 completion `type` string.
 */
export function mapCompletionKindToCm6Type(kind: EditorCompletionKind): string {
  return CM6_COMPLETION_TYPE[kind] ?? "text";
}

/**
 * Builds the completion documentation panel DOM strictly via DOM APIs (zero `innerHTML`).
 */
export function buildCompletionInfoDom(item: EditorCompletionItem): HTMLElement {
  const container = document.createElement("div");
  container.className = "oide-cm6-lsp-completion-info";

  if (item.detail !== undefined && item.detail.length > 0) {
    const sig = document.createElement("code");
    sig.className = "oide-cm6-lsp-completion-sig";
    sig.textContent = item.detail;
    container.appendChild(sig);
  }

  if (item.documentation !== undefined && item.documentation.length > 0) {
    const doc = document.createElement("div");
    doc.className = "oide-cm6-lsp-completion-doc";
    doc.textContent = item.documentation;
    container.appendChild(doc);
  }

  return container;
}

/**
 * Maps an `EditorCompletionItem` into a CodeMirror 6 `Completion` descriptor.
 */
export function mapEditorCompletionItem(item: EditorCompletionItem): Completion {
  const hasDoc = item.documentation !== undefined && item.documentation.length > 0;
  const completion: Completion = {
    label: item.label,
    type: mapCompletionKindToCm6Type(item.kind),
    ...(item.detail !== undefined && item.detail.length > 0 ? { detail: item.detail } : {}),
    ...(item.insertText !== undefined && item.insertText !== item.label
      ? { apply: item.insertText }
      : {}),
    ...(hasDoc ? { info: () => buildCompletionInfoDom(item) } : {}),
  };
  return completion;
}

/**
 * Builds a hover tooltip DOM element strictly via DOM APIs (zero `innerHTML`).
 */
export function buildHoverTooltipDom(info: EditorHoverInfo): HTMLElement {
  const container = document.createElement("div");
  container.className = "oide-cm6-lsp-hover";
  container.setAttribute("role", "tooltip");

  const sig = document.createElement("code");
  sig.className = "oide-cm6-lsp-hover-sig";
  sig.textContent = info.signature;
  container.appendChild(sig);

  if (info.documentation !== undefined && info.documentation.length > 0) {
    const doc = document.createElement("div");
    doc.className = "oide-cm6-lsp-hover-doc";
    doc.textContent = info.documentation;
    container.appendChild(doc);
  }

  return container;
}

/**
 * Builds a signature-help tooltip DOM element with active-parameter highlighting,
 * strictly via DOM APIs (zero `innerHTML`).
 */
export function buildSignatureHelpDom(info: EditorSignatureInfo): HTMLElement {
  const container = document.createElement("div");
  container.className = "oide-cm6-lsp-sig";
  container.setAttribute("role", "status");

  const labelEl = document.createElement("code");
  labelEl.className = "oide-cm6-lsp-sig-label";

  const openIdx = info.label.indexOf("(");
  const closeIdx = info.label.lastIndexOf(")");

  if (info.parameters.length > 0 && openIdx >= 0 && closeIdx > openIdx) {
    labelEl.appendChild(document.createTextNode(info.label.slice(0, openIdx + 1)));

    for (let i = 0; i < info.parameters.length; i += 1) {
      if (i > 0) {
        labelEl.appendChild(document.createTextNode(", "));
      }
      const paramSpan = document.createElement("span");
      const isActive = i === info.activeParameter;
      paramSpan.className = isActive
        ? "oide-cm6-lsp-sig-param oide-cm6-lsp-sig-param--active"
        : "oide-cm6-lsp-sig-param";
      if (isActive) {
        paramSpan.setAttribute("data-active", "true");
      }
      paramSpan.textContent = info.parameters[i]!;
      labelEl.appendChild(paramSpan);
    }

    labelEl.appendChild(document.createTextNode(info.label.slice(closeIdx)));
  } else {
    labelEl.textContent = info.label;
  }

  container.appendChild(labelEl);

  if (info.documentation !== undefined && info.documentation.length > 0) {
    const doc = document.createElement("div");
    doc.className = "oide-cm6-lsp-sig-doc";
    doc.textContent = info.documentation;
    container.appendChild(doc);
  }

  return container;
}

/**
 * Fast lexical forward scan up to `offset` to check whether the cursor sits inside
 * an open call parenthesis `(...)`. Properly tracks string/char literals (with `\.`
 * escapes) and `//` / `/* *\/` comments so calls containing string arguments
 * (`q.enqueue("a|")`) return `true` while parens inside string literals
 * (`String s = "foo(|";`) return `false`.
 */
export function hasEnclosingCallParen(source: string, offset: number): boolean {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let parenDepth = 0;
  const braceParenStack: number[] = [];
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < clamped; i += 1) {
    const ch = source[i]!;
    const next = i + 1 < clamped ? source[i + 1] : undefined;

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
      }
    } else if (ch === "{") {
      braceParenStack.push(parenDepth);
      parenDepth = 0;
    } else if (ch === "}") {
      parenDepth = braceParenStack.pop() ?? 0;
    } else if (ch === ";" && parenDepth === 0) {
      parenDepth = 0;
    }
  }

  return parenDepth > 0;
}

/**
 * StateField storing the currently active signature-help tooltip state.
 */
export const signatureHelpField = StateField.define<SignatureHelpTooltipState | null>({
  create() {
    return null;
  },
  update(value, tr) {
    if (tr.state.readOnly) {
      return null;
    }
    for (const effect of tr.effects) {
      if (effect.is(setSignatureHelp)) {
        return effect.value;
      }
    }
    if ((tr.docChanged || tr.selection !== null) && value !== null) {
      const head = tr.state.selection.main.head;
      if (!hasEnclosingCallParen(tr.state.doc.toString(), head)) {
        return null;
      }
      return { pos: head, info: value.info };
    }
    return value;
  },
  provide: (field) =>
    showTooltip.from(field, (sig): Tooltip | null => {
      if (sig === null) {
        return null;
      }
      return {
        pos: sig.pos,
        above: true,
        strictSide: false,
        create() {
          return { dom: buildSignatureHelpDom(sig.info) };
        },
      };
    }),
});

/**
 * Static module-level CM6 theme for autocomplete, hover, and signature-help tooltips
 * bound to `--oide-*` CSS variables. Must be placed BEFORE `oideEditorTheme` in the
 * editor's extension array (respecting CM6's reverse `StyleModule` mount order).
 */
export const lspTooltipTheme: Extension = EditorView.theme({
  ".cm-tooltip": {
    zIndex: "var(--oide-z-popover, 60)",
    maxWidth: "min(360px, calc(100vw - 24px))",
  },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    border: "1px solid var(--oide-border-strong)",
    backgroundColor: "var(--oide-surface)",
    color: "var(--oide-fg)",
    borderRadius: "var(--oide-radius-sm, 8px)",
    boxShadow: "var(--oide-shadow-md)",
    overflow: "hidden",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--oide-font-mono)",
    fontSize: "12.5px",
    maxHeight: "240px",
    padding: "4px 0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    minHeight: "var(--oide-touch-min, 32px)",
    padding: "4px 10px",
    display: "flex",
    alignItems: "center",
    gap: "8px",
    color: "var(--oide-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--oide-accent-soft)",
    color: "var(--oide-fg)",
  },
  ".cm-completionLabel": {
    fontWeight: "500",
  },
  ".cm-completionDetail": {
    marginLeft: "auto",
    fontSize: "11.5px",
    color: "var(--oide-fg-muted)",
    fontStyle: "normal",
  },
  ".cm-completionMatchedText": {
    color: "var(--oide-accent)",
    textDecoration: "none",
    fontWeight: "600",
  },
  ".cm-tooltip.cm-completionInfo": {
    border: "1px solid var(--oide-border-strong)",
    backgroundColor: "var(--oide-surface)",
    color: "var(--oide-fg)",
    borderRadius: "var(--oide-radius-sm, 8px)",
    boxShadow: "var(--oide-shadow-md)",
    padding: "8px 10px",
    maxWidth: "min(340px, calc(100vw - 24px))",
  },
  ".oide-cm6-lsp-completion-info": {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    fontFamily: "var(--oide-font-sans)",
    fontSize: "12.5px",
    lineHeight: "1.45",
  },
  ".oide-cm6-lsp-completion-sig": {
    fontFamily: "var(--oide-font-mono)",
    fontSize: "12px",
    color: "var(--oide-fg)",
    backgroundColor: "var(--oide-surface-raised)",
    padding: "2px 6px",
    borderRadius: "4px",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-lsp-completion-doc": {
    color: "var(--oide-fg-muted)",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-lsp-hover": {
    padding: "8px 10px",
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    fontFamily: "var(--oide-font-sans)",
    fontSize: "12.5px",
    lineHeight: "1.45",
    maxWidth: "min(360px, calc(100vw - 24px))",
  },
  ".oide-cm6-lsp-hover-sig": {
    fontFamily: "var(--oide-font-mono)",
    fontSize: "12px",
    fontWeight: "600",
    color: "var(--oide-fg)",
    backgroundColor: "var(--oide-surface-raised)",
    padding: "3px 6px",
    borderRadius: "4px",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-lsp-hover-doc": {
    color: "var(--oide-fg-muted)",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-lsp-sig": {
    padding: "6px 10px",
    display: "flex",
    flexDirection: "column",
    gap: "3px",
    fontFamily: "var(--oide-font-sans)",
    fontSize: "12.5px",
    lineHeight: "1.4",
    maxWidth: "min(360px, calc(100vw - 24px))",
  },
  ".oide-cm6-lsp-sig-label": {
    fontFamily: "var(--oide-font-mono)",
    fontSize: "12px",
    color: "var(--oide-fg)",
    overflowWrap: "anywhere",
  },
  ".oide-cm6-lsp-sig-param": {
    color: "var(--oide-fg-muted)",
  },
  ".oide-cm6-lsp-sig-param--active": {
    color: "var(--oide-accent)",
    fontWeight: "700",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  },
  ".oide-cm6-lsp-sig-doc": {
    fontSize: "11.5px",
    color: "var(--oide-fg-muted)",
    overflowWrap: "anywhere",
  },
});

/**
 * Creates a CodeMirror 6 `CompletionSource` backed by an `EditorLspProvider`.
 */
export function createLspCompletionSource(
  provider: EditorLspProvider,
): (context: CompletionContext) => Promise<CompletionResult | null> {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    if (provider.enabled === false) {
      return null;
    }
    const word = context.matchBefore(/[\p{L}_$][\p{L}\p{N}_$]*/u);
    const beforePos = word !== null ? word.from : context.pos;
    const isBehindTrigger = (provider.completionTriggers ?? ["."]).some(
      (trigger) => context.state.doc.sliceString(Math.max(0, beforePos - trigger.length), beforePos) === trigger,
    );

    if (!context.explicit && word === null && !isBehindTrigger) {
      return null;
    }

    const source = context.state.doc.toString();
    let items: readonly EditorCompletionItem[];
    try {
      items = await provider.complete(source, context.pos, context.explicit);
    } catch {
      return null;
    }

    if (context.aborted || items.length === 0) {
      return null;
    }

    return {
      from: word !== null ? word.from : context.pos,
      options: items.map(mapEditorCompletionItem),
      validFor: /^[\p{L}\p{N}_$]*$/u,
    };
  };
}

/**
 * Creates the clean-room CodeMirror 6 LSP extension bundle:
 * - Autocompletion (`@codemirror/autocomplete`) with dot-trigger & `Ctrl-Space`
 * - Hover tooltips (`hoverTooltip`) with pure DOM rendering
 * - Signature help (`showTooltip` StateField + async ViewPlugin) when cursor is inside `foo(...)`
 *
 * Returns an empty extension when `provider.enabled === false`.
 */
export function createLspExtension(provider: EditorLspProvider): Extension {
  if (provider.enabled === false) {
    return [];
  }

  const completionSource = createLspCompletionSource(provider);

  const lspHover = hoverTooltip(
    async (view, pos): Promise<Tooltip | null> => {
      if (provider.enabled === false) {
        return null;
      }
      const source = view.state.doc.toString();
      let info: EditorHoverInfo | null;
      try {
        info = await provider.hover(source, pos);
      } catch {
        return null;
      }
      if (info === null || view.state.doc.toString() !== source) {
        return null;
      }
      const docLen = view.state.doc.length;
      const from = Math.max(0, Math.min(info.from, docLen));
      const to = Math.max(from, Math.min(info.to, docLen));
      return {
        pos: from,
        end: to,
        above: true,
        create() {
          return { dom: buildHoverTooltipDom(info) };
        },
      };
    },
    { hoverTime: 300 },
  );

  const signaturePlugin = ViewPlugin.fromClass(
    class SignatureHelpController {
      private requestSeq = 0;
      private destroyed = false;
      private timer: ReturnType<typeof setTimeout> | null = null;
      private readonly view: EditorView;

      constructor(view: EditorView) {
        this.view = view;
      }

      update(update: ViewUpdate): void {
        const dismissedByEffect = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(setSignatureHelp) && e.value === null),
        );
        if (dismissedByEffect) {
          this.cancelPending();
          if (!update.docChanged && !update.selectionSet && !update.focusChanged) {
            return;
          }
        }

        if (!update.docChanged && !update.selectionSet && !update.focusChanged) {
          return;
        }

        this.cancelPending();

        if (provider.enabled === false || update.state.readOnly || !update.view.hasFocus) {
          this.scheduleClearIfVisible();
          return;
        }

        const head = update.state.selection.main.head;
        const source = update.state.doc.toString();
        if (!hasEnclosingCallParen(source, head)) {
          this.scheduleClearIfVisible();
          return;
        }

        const seq = ++this.requestSeq;
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.fetchSignature(seq, source, head);
        }, 40);
      }

      private cancelPending(): void {
        this.requestSeq += 1;
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
      }

      private scheduleClearIfVisible(): void {
        if (this.view.state.field(signatureHelpField, false) == null) {
          return;
        }
        queueMicrotask(() => {
          if (!this.destroyed && this.view.state.field(signatureHelpField, false) != null) {
            this.view.dispatch({ effects: setSignatureHelp.of(null) });
          }
        });
      }

      private async fetchSignature(seq: number, source: string, offset: number): Promise<void> {
        let info: EditorSignatureInfo | null;
        try {
          info = await provider.signatureHelp(source, offset);
        } catch {
          return;
        }
        if (
          this.destroyed ||
          seq !== this.requestSeq ||
          provider.enabled === false ||
          this.view.state.readOnly ||
          !this.view.hasFocus ||
          this.view.state.doc.toString() !== source ||
          this.view.state.selection.main.head !== offset
        ) {
          return;
        }
        this.view.dispatch({
          effects: setSignatureHelp.of(info !== null ? { pos: offset, info } : null),
        });
      }

      destroy(): void {
        this.destroyed = true;
        this.cancelPending();
      }
    },
  );

  const dismissSignatureHandlers = EditorView.domEventHandlers({
    keydown(event, view) {
      if (event.key === "Escape" && view.state.field(signatureHelpField, false) !== null) {
        view.dispatch({ effects: setSignatureHelp.of(null) });
        return true;
      }
      return false;
    },
    blur(_event, view) {
      if (view.state.field(signatureHelpField, false) !== null) {
        view.dispatch({ effects: setSignatureHelp.of(null) });
      }
      return false;
    },
  });

  return [
    autocompletion({
      override: [completionSource],
      activateOnTyping: true,
      closeOnBlur: true,
      defaultKeymap: true,
      interactionDelay: 75,
    }),
    lspHover,
    signatureHelpField,
    signaturePlugin,
    dismissSignatureHandlers,
  ];
}
