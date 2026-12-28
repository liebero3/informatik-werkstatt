import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, indentLess, indentMore, redo, undo } from "@codemirror/commands";
import { bracketMatching, ensureSyntaxTree, matchBrackets } from "@codemirror/language";
import {
  buildFontSizeExtension,
  buildTabSizeExtension,
  computeEditorTooltipSpace,
  createEditorTooltipsExtension,
  darkThemeCompartment,
  debugCompartment,
  externalSyncAnnotation,
  fontSizeCompartment,
  isDarkTheme,
  languageCompartment,
  lockedRegionsField,
  lockedRegionsGuard,
  oideEditorTheme,
  readOnlyCompartment,
  setTabEscapeArmed,
  smartQuotesFilter,
  createTabEscapeKeymap,
  tabEscapeArmedField,
  tabSizeCompartment,
  wordWrapCompartment,
} from "./CodeEditorCm6.js";
import { getLanguageExtension } from "./language-extensions.js";
import {
  activeDebugLineField,
  createDebugExtension,
  debugBreakpointsField,
  setActiveDebugLine,
  setDebugBreakpoints,
} from "./debug-extension.js";

function runCommandOnState(
  state: EditorState,
  command: (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean,
): { state: EditorState; handled: boolean } {
  let nextState = state;
  const handled = command({
    state,
    dispatch(tr) {
      nextState = tr.state;
    },
  });
  return { state: nextState, handled };
}

describe("CodeEditorCm6 theme & dark-mode gutter (Issue #43)", () => {
  it("maps all 4 ThemeId values accurately in isDarkTheme", () => {
    expect(isDarkTheme("light")).toBe(false);
    expect(isDarkTheme("hc-light")).toBe(false);
    expect(isDarkTheme("dark")).toBe(true);
    expect(isDarkTheme("hc-dark")).toBe(true);
  });

  it("reconfigures EditorView.darkTheme dynamically via darkThemeCompartment without recreating state", () => {
    let state = EditorState.create({
      doc: "int x = 1;",
      extensions: [
        oideEditorTheme,
        darkThemeCompartment.of(EditorView.darkTheme.of(isDarkTheme("light"))),
      ],
    });
    expect(state.facet(EditorView.darkTheme)).toBe(false);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("dark")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(true);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("hc-light")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(false);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("hc-dark")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(true);
  });

  it("defines a static oideEditorTheme referencing all core OIDE CSS tokens", () => {
    const state = EditorState.create({
      doc: "SELECT 1;",
      extensions: [oideEditorTheme],
    });
    const styleModules = state.facet(EditorView.styleModule);
    const css = styleModules.map((m) => m.getRules()).join("\n");

    expect(css).toContain("var(--oide-editor-gutter");
    expect(css).toContain("var(--oide-editor-bg)");
    expect(css).toContain("var(--oide-border)");
    expect(css).toContain("var(--oide-font-mono)");
    expect(css).toContain("var(--oide-fg)");
    expect(css).toContain("var(--oide-accent-soft)");
    expect(css).toContain(".cm-gutters");
    expect(css).toContain(".cm-activeLine");
    expect(css).toContain(".cm-activeLineGutter");
    expect(css).toContain(".cm-focused .cm-matchingBracket");
    expect(css).toContain(".cm-editor.cm-focused .cm-matchingBracket");
    expect(css).toContain(".cm-focused .cm-nonmatchingBracket");
    expect(css).toContain(".cm-editor.cm-focused .cm-nonmatchingBracket");
    expect(css).toContain(".cm-cursor");
  });
});

describe("CodeEditorCm6 editing ergonomics & compartments (Issues #45, #46)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports undo and redo while excluding externalSyncAnnotation transactions from history", () => {
    let state = EditorState.create({
      doc: "int a = 1;",
      extensions: [history(), lockedRegionsField, lockedRegionsGuard],
    });

    // External sync should NOT enter undo history
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: "int a = 2;" },
      annotations: [
        externalSyncAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
    }).state;
    expect(state.doc.toString()).toBe("int a = 2;");

    const undoExternal = runCommandOnState(state, undo);
    expect(undoExternal.handled).toBe(false);
    expect(undoExternal.state.doc.toString()).toBe("int a = 2;");

    // User edit enters history and can be undone and redone
    state = state.update({
      changes: { from: 8, to: 9, insert: "3" },
      userEvent: "input",
    }).state;
    expect(state.doc.toString()).toBe("int a = 3;");

    const undone = runCommandOnState(state, undo);
    expect(undone.handled).toBe(true);
    expect(undone.state.doc.toString()).toBe("int a = 2;");

    const redone = runCommandOnState(undone.state, redo);
    expect(redone.handled).toBe(true);
    expect(redone.state.doc.toString()).toBe("int a = 3;");
  });

  it("indents and outdents lines with indentMore / indentLess respecting tabSize", () => {
    let state = EditorState.create({
      doc: "x = 1\ny = 2",
      selection: { anchor: 0, head: 11 },
      extensions: [tabSizeCompartment.of(buildTabSizeExtension(4))],
    });

    const indented = runCommandOnState(state, indentMore);
    expect(indented.handled).toBe(true);
    expect(indented.state.doc.toString()).toBe("    x = 1\n    y = 2");

    const outdented = runCommandOnState(indented.state, indentLess);
    expect(outdented.handled).toBe(true);
    expect(outdented.state.doc.toString()).toBe("x = 1\ny = 2");
  });

  it("blocks edits and indentation inside locked regions while allowing editable lines", () => {
    const doc = [
      "// @oide:locked-start",
      "public class Main {",
      "// @oide:locked-end",
      "int x = 1;",
    ].join("\n");

    const state = EditorState.create({
      doc,
      extensions: [
        lockedRegionsField,
        lockedRegionsGuard,
        tabSizeCompartment.of(buildTabSizeExtension(4)),
      ],
    });

    // Attempting to edit line 2 (inside locked region) is blocked
    const line2 = state.doc.line(2);
    const blockedState = state.update({
      changes: { from: line2.from, to: line2.from, insert: "X" },
      userEvent: "input",
    }).state;
    expect(blockedState.doc.toString()).toBe(doc);

    // Editing line 4 (outside locked region) succeeds
    const line4 = state.doc.line(4);
    const allowedState = state.update({
      changes: { from: line4.from, to: line4.from, insert: "    " },
      userEvent: "input",
    }).state;
    expect(allowedState.doc.line(4).text).toBe("    int x = 1;");
  });

  it("normalizes German smart quotes while preserving userEvent for history", () => {
    let state = EditorState.create({
      doc: "",
      extensions: [history(), smartQuotesFilter],
    });

    state = state.update({
      changes: { from: 0, to: 0, insert: "„Hallo“" },
      userEvent: "input",
    }).state;
    expect(state.doc.toString()).toBe('"Hallo"');

    const undone = runCommandOnState(state, undo);
    expect(undone.handled).toBe(true);
    expect(undone.state.doc.toString()).toBe("");
  });

  it("matches bracket pairs in Java code", () => {
    // CodeMirror stops its initial parse after 20 ms of wall-clock time. A tree that ends inside the
    // block has no closing brace yet, so interrupt the parse after every possible number of steps.
    let clockReads = 0;
    let readsUntilTimeout = 0;
    vi.spyOn(Date, "now").mockImplementation(() =>
      clockReads++ < readsUntilTimeout ? 0 : clockReads * 1000,
    );

    for (readsUntilTimeout = 0; readsUntilTimeout <= 30; readsUntilTimeout++) {
      clockReads = 0;
      const initial = EditorState.create({
        doc: "void run() { int a = (1 + 2); }",
        extensions: [getLanguageExtension("java"), bracketMatching()],
      });
      ensureSyntaxTree(initial, initial.doc.length, Number.POSITIVE_INFINITY);
      // matchBrackets reads the tree stored in the state; an empty transaction adopts the full parse.
      const match = matchBrackets(initial.update({}).state, 11, 1);
      expect(match?.matched).toBe(true);
      expect(match?.start.from).toBe(11);
      expect(match?.end?.from).toBe(30);
    }
  });

  it("tracks WCAG 2.1.2 tab-escape arming and resets on edit or selection change", () => {
    let state = EditorState.create({
      doc: "hello",
      extensions: [tabEscapeArmedField],
    });
    expect(state.field(tabEscapeArmedField)).toBe(false);

    state = state.update({ effects: setTabEscapeArmed.of(true) }).state;
    expect(state.field(tabEscapeArmedField)).toBe(true);

    // Background updates (diagnostics, settings) say nothing about the keyboard user
    state = state.update({ effects: setActiveDebugLine.of(null) }).state;
    expect(state.field(tabEscapeArmedField)).toBe(true);

    // Selection change disarms tab-escape
    state = state.update({ selection: { anchor: 2 } }).state;
    expect(state.field(tabEscapeArmedField)).toBe(false);
  });

  it("marks the content element while Tab leaves the editor (read by the iPad app)", () => {
    const marked = (state: EditorState) =>
      state
        .facet(EditorView.contentAttributes)
        .some((attrs) => typeof attrs !== "function" && "data-tab-leaves-editor" in attrs);
    let state = EditorState.create({ doc: "hello", extensions: [createTabEscapeKeymap()] });
    expect(marked(state)).toBe(false);
    state = state.update({ effects: setTabEscapeArmed.of(true) }).state;
    expect(marked(state)).toBe(true);
    state = state.update({ changes: { from: 0, insert: "a" } }).state;
    expect(marked(state)).toBe(false);
  });

  it("reconfigures language, readOnly, fontSize, wordWrap, and tabSize via Compartments", () => {
    let state = EditorState.create({
      doc: "SELECT 1;",
      extensions: [
        languageCompartment.of(getLanguageExtension("sql")),
        readOnlyCompartment.of(EditorState.readOnly.of(false)),
        fontSizeCompartment.of(buildFontSizeExtension(undefined)),
        wordWrapCompartment.of([]),
        tabSizeCompartment.of(buildTabSizeExtension(2)),
      ],
    });

    expect(state.readOnly).toBe(false);
    expect(state.tabSize).toBe(2);

    const initialStyleModulesCount = state.facet(EditorView.styleModule).length;

    state = state.update({
      effects: [
        languageCompartment.reconfigure(getLanguageExtension("python")),
        readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
        fontSizeCompartment.reconfigure(buildFontSizeExtension(16)),
        wordWrapCompartment.reconfigure(EditorView.lineWrapping),
        tabSizeCompartment.reconfigure(buildTabSizeExtension(4)),
      ],
    }).state;

    expect(state.readOnly).toBe(true);
    expect(state.tabSize).toBe(4);

    // fontSizePx overrides --oide-code-size via editorAttributes with zero new StyleModules
    const editorAttrs = state.facet(EditorView.editorAttributes);
    const styles = editorAttrs
      .map((a) => (typeof a === "function" ? undefined : a.style))
      .filter((s): s is string => typeof s === "string");
    expect(styles).toContain("--oide-code-size: 16px");

    const afterFirstFontChange = state.facet(EditorView.styleModule).length;
    state = state.update({
      effects: fontSizeCompartment.reconfigure(buildFontSizeExtension(20)),
    }).state;
    expect(state.facet(EditorView.styleModule).length).toBe(afterFirstFontChange);
    expect(state.facet(EditorView.styleModule).length).toBeGreaterThanOrEqual(
      initialStyleModulesCount,
    );
    const updatedStyles = state
      .facet(EditorView.editorAttributes)
      .map((a) => (typeof a === "function" ? undefined : a.style))
      .filter((s): s is string => typeof s === "string");
    expect(updatedStyles).toContain("--oide-code-size: 20px");
  });

  it("reconfigures debugCompartment and updates breakpoints & activeDebugLine cleanly", () => {
    let state = EditorState.create({
      doc: "int a = 1;\nint b = 2;\nint c = a + b;",
      extensions: [debugCompartment.of([]), oideEditorTheme],
    });

    state = state.update({
      effects: debugCompartment.reconfigure(createDebugExtension()),
    }).state;

    state = state.update({
      effects: [setDebugBreakpoints.of([2]), setActiveDebugLine.of(3)],
    }).state;

    expect(state.field(debugBreakpointsField)).toEqual([2]);
    expect(state.field(activeDebugLineField)).toBe(3);
  });
});

describe("CodeEditorCm6 tooltip space & portal extension", () => {
  it("clamps a normal editor rect to the visible viewport with 8px margin", () => {
    const space = computeEditorTooltipSpace(
      { top: 96, left: 0, right: 720, bottom: 860 },
      1440,
      900,
    );
    expect(space).toEqual({ top: 96, left: 8, right: 720, bottom: 860 });
  });

  it("clamps all four edges when the editor rect extends past the viewport", () => {
    const space = computeEditorTooltipSpace(
      { top: -20, left: -12, right: 1500, bottom: 960 },
      1440,
      900,
    );
    expect(space).toEqual({ top: 8, left: 8, right: 1432, bottom: 892 });
  });

  it("falls back to safe viewport bounds when the editor rect is too small or invalid", () => {
    const narrow = computeEditorTooltipSpace(
      { top: 100, left: 10, right: 150, bottom: 500 },
      390,
      844,
    );
    expect(narrow).toEqual({ top: 8, left: 8, right: 382, bottom: 836 });

    const short = computeEditorTooltipSpace(
      { top: 100, left: 10, right: 380, bottom: 190 },
      390,
      844,
    );
    expect(short).toEqual({ top: 8, left: 8, right: 382, bottom: 836 });

    const invalid = computeEditorTooltipSpace(
      { top: Number.NaN, left: 0, right: 500, bottom: 500 },
      1440,
      900,
    );
    expect(invalid).toEqual({ top: 8, left: 8, right: 1432, bottom: 892 });

    const tinyViewport = computeEditorTooltipSpace(
      { top: 0, left: 0, right: 10, bottom: 10 },
      12,
      12,
    );
    expect(tinyViewport).toEqual({ top: 8, left: 8, right: 16, bottom: 16 });
  });

  it("mounts createEditorTooltipsExtension cleanly into an EditorState", () => {
    const state = EditorState.create({
      doc: 'System.out.println("Hi");',
      extensions: [createEditorTooltipsExtension(), oideEditorTheme],
    });
    expect(state.doc.toString()).toContain("System.out.println");
    const css = state
      .facet(EditorView.styleModule)
      .map((m) => m.getRules())
      .join("\n");
    expect(css).toContain("outline: none");
  });
});
