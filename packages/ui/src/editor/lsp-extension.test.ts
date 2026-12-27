import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView, showTooltip } from "@codemirror/view";
import { buildLspExtension, lspCompartment, oideEditorTheme } from "./CodeEditorCm6.js";
import {
  buildCompletionInfoDom,
  buildHoverTooltipDom,
  buildSignatureHelpDom,
  createLspCompletionSource,
  createLspExtension,
  hasEnclosingCallParen,
  lspTooltipTheme,
  mapCompletionKindToCm6Type,
  mapEditorCompletionItem,
  setSignatureHelp,
  signatureHelpField,
  type EditorCompletionItem,
  type EditorHoverInfo,
  type EditorLspProvider,
  type EditorSignatureInfo,
} from "./lsp-extension.js";

// ---------------------------------------------------------------------------
// Minimal zero-dep DOM stub for Node Vitest (traps any innerHTML/outerHTML)
// ---------------------------------------------------------------------------

interface FakeTextNode {
  readonly nodeType: 3;
  readonly textContent: string;
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  className = "";
  readonly attributes = new Map<string, string>();
  readonly childNodes: (FakeElement | FakeTextNode)[] = [];
  private _textContent = "";

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    this.childNodes.push(child);
    return child;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n.nodeType === 1);
  }

  get textContent(): string {
    if (this.childNodes.length === 0) {
      return this._textContent;
    }
    return this.childNodes.map((n) => n.textContent).join("");
  }

  set textContent(value: string) {
    this.childNodes.length = 0;
    this._textContent = value;
  }

  set innerHTML(_value: string) {
    throw new Error("Security violation: innerHTML is forbidden in LSP tooltips");
  }

  set outerHTML(_value: string) {
    throw new Error("Security violation: outerHTML is forbidden in LSP tooltips");
  }
}

function createFakeDocument(): Document {
  return {
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createTextNode(text: string): FakeTextNode {
      return { nodeType: 3, textContent: text };
    },
  } as unknown as Document;
}

function makeMockProvider(overrides?: Partial<EditorLspProvider>): EditorLspProvider {
  return {
    complete: vi.fn(async () => []),
    hover: vi.fn(async () => null),
    signatureHelp: vi.fn(async () => null),
    ...overrides,
  };
}

describe("lsp-extension (Phase 4E / Issue #68)", () => {
  const originalDocument = globalThis.document;

  beforeEach(() => {
    (globalThis as { document: Document }).document = createFakeDocument();
  });

  afterEach(() => {
    (globalThis as { document: Document | undefined }).document = originalDocument;
  });

  describe("Completion mapping & source", () => {
    it("maps EditorCompletionKind values to CodeMirror 6 completion types", () => {
      expect(mapCompletionKindToCm6Type("method")).toBe("method");
      expect(mapCompletionKindToCm6Type("field")).toBe("property");
      expect(mapCompletionKindToCm6Type("class")).toBe("class");
      expect(mapCompletionKindToCm6Type("variable")).toBe("variable");
      expect(mapCompletionKindToCm6Type("keyword")).toBe("keyword");
      expect(mapCompletionKindToCm6Type("snippet")).toBe("text");
    });

    it("maps EditorCompletionItem including apply insertText and safe DOM info panel", () => {
      const item: EditorCompletionItem = {
        label: "enqueue",
        kind: "method",
        detail: "void enqueue(String pContent)",
        documentation: "Hängt ein Element an <script>alert(1)</script>.",
        insertText: "enqueue(",
      };
      const cm = mapEditorCompletionItem(item);
      expect(cm.label).toBe("enqueue");
      expect(cm.type).toBe("method");
      expect(cm.detail).toBe("void enqueue(String pContent)");
      expect(cm.apply).toBe("enqueue(");
      expect(typeof cm.info).toBe("function");

      const infoDom = (cm.info as () => HTMLElement)() as unknown as FakeElement;
      expect(infoDom.tagName).toBe("DIV");
      expect(infoDom.className).toBe("oide-cm6-lsp-completion-info");
      expect(infoDom.children).toHaveLength(2);
      expect(infoDom.children[0]!.tagName).toBe("CODE");
      expect(infoDom.children[0]!.textContent).toBe("void enqueue(String pContent)");
      expect(infoDom.children[1]!.textContent).toBe(
        "Hängt ein Element an <script>alert(1)</script>.",
      );
    });

    it("triggers completion after dot and maps provider items via CompletionSource", async () => {
      const provider = makeMockProvider({
        complete: vi.fn(async (): Promise<readonly EditorCompletionItem[]> => [
          {
            label: "front",
            kind: "method",
            detail: "String front()",
            insertText: "front()",
            documentation: "Liefert das vorderste Element.",
          },
          {
            label: "enqueue",
            kind: "method",
            detail: "void enqueue(String pContent)",
            insertText: "enqueue(",
          },
        ]),
      });

      const source = createLspCompletionSource(provider);
      const doc = "q.";
      const state = EditorState.create({ doc });
      const ctx = new CompletionContext(state, doc.length, false);
      const res = await source(ctx);

      expect(provider.complete).toHaveBeenCalledWith("q.", 2, false);
      expect(res).not.toBeNull();
      expect(res!.from).toBe(2);
      expect(res!.options).toHaveLength(2);
      expect(res!.options[0]!.label).toBe("front");
      expect(res!.options[0]!.apply).toBe("front()");
      expect(res!.options[1]!.label).toBe("enqueue");
      expect(res!.options[1]!.apply).toBe("enqueue(");
    });

    it.each([
      { doc: "Übung::", triggers: [".", "::"], isAsked: true },
      { doc: "Übung:", triggers: [".", "::"], isAsked: false },
      { doc: "q.", triggers: [".", "::"], isAsked: true },
      { doc: "std::", triggers: undefined, isAsked: false },
      { doc: "if x:", triggers: undefined, isAsked: false },
    ])("asks for suggestions behind '$doc' only if the language says so", async ({ doc, triggers, isAsked }) => {
      const provider = makeMockProvider(triggers === undefined ? {} : { completionTriggers: triggers });
      const context = new CompletionContext(EditorState.create({ doc }), doc.length, false);
      await createLspCompletionSource(provider)(context);
      expect(provider.complete).toHaveBeenCalledTimes(isAsked ? 1 : 0);
    });

    it("does not query provider on whitespace when not explicit, and skips when disabled", async () => {
      const provider = makeMockProvider();
      const source = createLspCompletionSource(provider);
      const state = EditorState.create({ doc: "int x = 1; " });
      const ctx = new CompletionContext(state, 11, false);
      expect(await source(ctx)).toBeNull();
      expect(provider.complete).not.toHaveBeenCalled();

      const disabledProvider = makeMockProvider({ enabled: false });
      const disabledSource = createLspCompletionSource(disabledProvider);
      const explicitCtx = new CompletionContext(state, 11, true);
      expect(await disabledSource(explicitCtx)).toBeNull();
      expect(disabledProvider.complete).not.toHaveBeenCalled();
    });
  });

  describe("Hover tooltip DOM construction & XSS safety", () => {
    it("renders signature and documentation via pure textContent with zero HTML injection", () => {
      const info: EditorHoverInfo = {
        signature: "Queue<String> q <img src=x onerror=alert(1)>",
        documentation: "NRW-Warteschlange <b>bold</b> & <script>evil()</script>",
        from: 0,
        to: 1,
      };
      const dom = buildHoverTooltipDom(info) as unknown as FakeElement;

      expect(dom.tagName).toBe("DIV");
      expect(dom.className).toBe("oide-cm6-lsp-hover");
      expect(dom.getAttribute("role")).toBe("tooltip");
      // Strictly 2 child elements (code + doc); injected tags stay literal text
      expect(dom.children).toHaveLength(2);
      expect(dom.children[0]!.tagName).toBe("CODE");
      expect(dom.children[0]!.textContent).toBe("Queue<String> q <img src=x onerror=alert(1)>");
      expect(dom.children[0]!.children).toHaveLength(0);
      expect(dom.children[1]!.tagName).toBe("DIV");
      expect(dom.children[1]!.textContent).toBe(
        "NRW-Warteschlange <b>bold</b> & <script>evil()</script>",
      );
      expect(dom.children[1]!.children).toHaveLength(0);
    });

    it("omits documentation element when documentation is absent", () => {
      const dom = buildHoverTooltipDom({
        signature: "int count",
        from: 4,
        to: 9,
      }) as unknown as FakeElement;
      expect(dom.children).toHaveLength(1);
      expect(dom.children[0]!.textContent).toBe("int count");
    });

    it.each([
      ["Übung", 0],
      ["schüler.getGrö", 8],
      ["Übung::öff", 7],
    ])("treats umlauts in `%s` as part of the name", async (doc, from) => {
      const provider = makeMockProvider({
        complete: vi.fn(async (): Promise<readonly EditorCompletionItem[]> => [{ label: "x", kind: "method", detail: "", insertText: "x" }]),
      });
      const context = new CompletionContext(EditorState.create({ doc }), doc.length, false);
      const res = await createLspCompletionSource(provider)(context);
      expect(res?.from).toBe(from);
      expect((res?.validFor as RegExp).test("größe1")).toBe(true);
      expect((res?.validFor as RegExp).test("größe.")).toBe(false);
    });

    it("renders completion info DOM safely without innerHTML", () => {
      const dom = buildCompletionInfoDom({
        label: "test",
        kind: "method",
        detail: "void test(List<String> xs)",
        documentation: "<svg onload=alert(1)>",
      }) as unknown as FakeElement;
      expect(dom.children).toHaveLength(2);
      expect(dom.children[1]!.textContent).toBe("<svg onload=alert(1)>");
      expect(dom.children[1]!.children).toHaveLength(0);
    });
  });

  describe("Signature help DOM highlighting & StateField", () => {
    it("highlights the active parameter inside the signature label safely", () => {
      const sigInfo: EditorSignatureInfo = {
        label: "String substring(int beginIndex, int endIndex)",
        activeParameter: 1,
        parameters: ["int beginIndex", "int endIndex"],
        documentation: "Liefert eine Teilzeichenkette.",
      };

      const dom = buildSignatureHelpDom(sigInfo) as unknown as FakeElement;
      expect(dom.className).toBe("oide-cm6-lsp-sig");
      expect(dom.children).toHaveLength(2);

      const codeEl = dom.children[0]!;
      expect(codeEl.tagName).toBe("CODE");
      expect(codeEl.textContent).toBe("String substring(int beginIndex, int endIndex)");

      const paramSpans = codeEl.children;
      expect(paramSpans).toHaveLength(2);
      expect(paramSpans[0]!.textContent).toBe("int beginIndex");
      expect(paramSpans[0]!.getAttribute("data-active")).toBeNull();
      expect(paramSpans[0]!.className).toBe("oide-cm6-lsp-sig-param");

      expect(paramSpans[1]!.textContent).toBe("int endIndex");
      expect(paramSpans[1]!.getAttribute("data-active")).toBe("true");
      expect(paramSpans[1]!.className).toContain("oide-cm6-lsp-sig-param--active");

      expect(dom.children[1]!.textContent).toBe("Liefert eine Teilzeichenkette.");
    });

    it("detects enclosing call parentheses accurately including string/char arguments and escapes", () => {
      expect(hasEnclosingCallParen("q.enqueue(", 10)).toBe(true);
      expect(hasEnclosingCallParen('s.substring(0, 2)', 15)).toBe(true);
      expect(hasEnclosingCallParen('s.substring(0, 2)', 17)).toBe(false);
      expect(hasEnclosingCallParen("int x = 1;", 10)).toBe(false);
      expect(hasEnclosingCallParen('String s = "foo("; int x = 1;', 28)).toBe(false);

      // Cursor inside string/char arguments of a call
      expect(hasEnclosingCallParen('q.enqueue("")', 'q.enqueue("'.length)).toBe(true);
      expect(hasEnclosingCallParen('q.enqueue("a")', 'q.enqueue("a'.length)).toBe(true);
      expect(hasEnclosingCallParen('foo("a", "b")', 'foo("a", "b'.length)).toBe(true);
      expect(hasEnclosingCallParen('foo("\\\\", )', 'foo("\\\\", '.length)).toBe(true);
      // Opening paren strictly inside a string literal must return false
      expect(hasEnclosingCallParen('String s = "foo(";', 'String s = "foo('.length)).toBe(false);
      // Opening paren inside comments must return false
      expect(hasEnclosingCallParen("// foo(\nint x = 1;", 18)).toBe(false);
      expect(hasEnclosingCallParen("/* foo( */ int x = 1;", 20)).toBe(false);
    });

    it("clears signatureHelpField when EditorState becomes readOnly", () => {
      const provider = makeMockProvider();
      let state = EditorState.create({
        doc: "q.enqueue(\"a\");",
        selection: { anchor: 11 },
        extensions: [createLspExtension(provider), EditorState.readOnly.of(false)],
      });

      state = state.update({
        effects: setSignatureHelp.of({
          pos: 11,
          info: {
            label: "void enqueue(String pContent)",
            activeParameter: 0,
            parameters: ["String pContent"],
          },
        }),
      }).state;
      expect(state.field(signatureHelpField)).not.toBeNull();

      const roState = EditorState.create({
        doc: "q.enqueue(\"a\");",
        selection: { anchor: 11 },
        extensions: [createLspExtension(provider), EditorState.readOnly.of(true)],
      });
      const afterEffect = roState.update({
        effects: setSignatureHelp.of({
          pos: 11,
          info: {
            label: "void enqueue(String pContent)",
            activeParameter: 0,
            parameters: ["String pContent"],
          },
        }),
      }).state;
      expect(afterEffect.field(signatureHelpField)).toBeNull();
    });

    it("updates and clears signatureHelpField via StateEffect and cursor movement", () => {
      const provider = makeMockProvider();
      let state = EditorState.create({
        doc: "q.enqueue(\"a\");",
        selection: { anchor: 11 },
        extensions: [createLspExtension(provider)],
      });

      const sigInfo: EditorSignatureInfo = {
        label: "void enqueue(String pContent)",
        activeParameter: 0,
        parameters: ["String pContent"],
      };

      state = state.update({
        effects: setSignatureHelp.of({ pos: 11, info: sigInfo }),
      }).state;

      expect(state.field(signatureHelpField)).toEqual({ pos: 11, info: sigInfo });
      const tooltips = state.facet(showTooltip).filter((t) => t !== null);
      expect(tooltips).toHaveLength(1);

      // Moving cursor outside `(...)` clears signature help immediately
      state = state.update({
        selection: { anchor: 15 },
      }).state;
      expect(state.field(signatureHelpField)).toBeNull();
    });
  });

  describe("Compartment toggle & theme ordering", () => {
    it("toggles LSP extension on/off cleanly via lspCompartment without recreating state", () => {
      const provider = makeMockProvider({ enabled: true });

      let state = EditorState.create({
        doc: "q.enqueue();",
        extensions: [
          lspTooltipTheme,
          oideEditorTheme,
          lspCompartment.of(buildLspExtension(provider)),
        ],
      });

      // Enabled: signatureHelpField is installed
      expect(state.field(signatureHelpField, false)).toBeNull();

      // Disable via Compartment (e.g. examMode or explorer profile)
      state = state.update({
        effects: lspCompartment.reconfigure(buildLspExtension({ ...provider, enabled: false })),
      }).state;
      expect(state.field(signatureHelpField, false)).toBeUndefined();

      // Disable with undefined provider
      state = state.update({
        effects: lspCompartment.reconfigure(buildLspExtension(undefined)),
      }).state;
      expect(state.field(signatureHelpField, false)).toBeUndefined();

      // Re-enable via Compartment
      state = state.update({
        effects: lspCompartment.reconfigure(buildLspExtension(provider)),
      }).state;
      expect(state.field(signatureHelpField, false)).toBeNull();
    });

    it("defines static lspTooltipTheme using --oide-* CSS tokens before oideEditorTheme", () => {
      const state = EditorState.create({
        doc: "class A {}",
        extensions: [lspTooltipTheme, oideEditorTheme],
      });
      const modules = state.facet(EditorView.styleModule);
      const css = modules.map((m) => m.getRules()).join("\n");

      expect(css).toContain(".cm-tooltip.cm-tooltip-autocomplete");
      expect(css).toContain(".cm-tooltip.cm-tooltip-autocomplete > ul");
      expect(css).toContain(".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]");
      expect(css).toContain("var(--oide-surface)");
      expect(css).toContain("var(--oide-border-strong)");
      expect(css).toContain("var(--oide-accent-soft)");
      expect(css).toContain(".oide-cm6-lsp-hover");
      expect(css).toContain(".oide-cm6-lsp-sig-param--active");
      expect(css).toContain("var(--oide-accent)");
    });
  });
});
