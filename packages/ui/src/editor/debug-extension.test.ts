import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  activeDebugLineField,
  createDebugExtension,
  debugBreakpointsField,
  debugEditorTheme,
  DebugGutterMarker,
  debugGutterMarkersField,
  debugLineDecorationsField,
  setActiveDebugLine,
  setDebugBreakpoints,
  toggleBreakpointAtCursor,
} from "./debug-extension.js";

describe("CodeEditorCm6 debug-extension (Issue #121)", () => {
  it("tracks normalized breakpoints and active debug line via StateEffects", () => {
    let state = EditorState.create({
      doc: "int a = 1;\nint b = 2;\nint c = a + b;\nSystem.out.println(c);",
      extensions: [createDebugExtension({ interactive: true })],
    });

    expect(state.field(debugBreakpointsField)).toEqual([]);
    expect(state.field(activeDebugLineField)).toBeNull();

    state = state.update({
      effects: [
        setDebugBreakpoints.of([3, 1, 3, -2, Number.NaN]),
        setActiveDebugLine.of(2),
      ],
    }).state;

    expect(state.field(debugBreakpointsField)).toEqual([1, 3]);
    expect(state.field(activeDebugLineField)).toBe(2);

    const decos = state.field(debugLineDecorationsField);
    const classes: string[] = [];
    decos.between(0, state.doc.length, (_from, _to, value) => {
      const cls = (value.spec as { class?: string }).class;
      if (cls) classes.push(cls);
    });
    expect(classes).toContain("oide-cm6-breakpoint-line");
    expect(classes).toContain("oide-cm6-debug-line");

    const gutterMarkers = state.field(debugGutterMarkersField);
    let markerCount = 0;
    gutterMarkers.between(0, state.doc.length, () => {
      markerCount += 1;
    });
    expect(markerCount).toBe(3);

    state = state.update({
      effects: [setActiveDebugLine.of(null), setDebugBreakpoints.of([])],
    }).state;
    expect(state.field(activeDebugLineField)).toBeNull();
    expect(state.field(debugBreakpointsField)).toEqual([]);
  });

  it("ignores out-of-range breakpoint and active debug line numbers safely", () => {
    let state = EditorState.create({
      doc: "x = 1\ny = 2",
      extensions: [createDebugExtension()],
    });
    state = state.update({
      effects: [setDebugBreakpoints.of([99]), setActiveDebugLine.of(42)],
    }).state;

    const decos = state.field(debugLineDecorationsField);
    let count = 0;
    decos.between(0, state.doc.length, () => {
      count += 1;
    });
    expect(count).toBe(0);
  });

  it("defines high-specificity debug line selectors beating .cm-activeLine", () => {
    const state = EditorState.create({
      doc: "x = 1",
      extensions: [debugEditorTheme],
    });
    const css = state
      .facet(EditorView.styleModule)
      .map((m) => m.getRules())
      .join("\n");

    expect(css).toContain(".cm-line.oide-cm6-debug-line");
    expect(css).toContain(".cm-line.cm-activeLine.oide-cm6-debug-line");
    expect(css).toContain(".oide-cm6-debug-gutter");
    expect(css).toContain("var(--oide-accent-soft)");
    expect(css).toContain("var(--oide-accent)");
  });

  it("toggles breakpoint on the active cursor line via keyboard helper and respects interactive flag", () => {
    const toggled: number[] = [];
    const state = EditorState.create({
      doc: "line 1\nline 2\nline 3",
      selection: { anchor: 9 }, // inside line 2
      extensions: [
        createDebugExtension({
          interactive: true,
          getOnToggleBreakpoint: () => (line) => toggled.push(line),
        }),
      ],
    });

    expect(toggleBreakpointAtCursor(state, (line) => toggled.push(line))).toBe(true);
    expect(toggled).toEqual([2]);

    // When no toggle handler is provided, toggleBreakpointAtCursor returns false
    expect(toggleBreakpointAtCursor(state, undefined)).toBe(false);

    // Non-interactive marker must not expose button role/tabindex
    const readOnlyMarker = new DebugGutterMarker(2, false, true, false);
    expect(readOnlyMarker.interactive).toBe(false);

    const interactiveMarker = new DebugGutterMarker(2, false, false, true);
    expect(interactiveMarker.interactive).toBe(true);
  });

  describe("keeps breakpoints on their line of code (#183)", () => {
    const start = (doc: string, lines: readonly number[]): EditorState =>
      EditorState.create({ doc, extensions: [createDebugExtension()] }).update({
        effects: setDebugBreakpoints.of(lines),
      }).state;
    const edit = (state: EditorState, from: number, to: number, insert = ""): readonly number[] =>
      state.update({ changes: { from, to, insert } }).state.field(debugBreakpointsField);

    it("moves them when lines are inserted or deleted above", () => {
      const state = start("eins\nzwei\ndrei\nvier", [1, 3]);
      expect(edit(state, 4, 4, "\nneu")).toEqual([1, 4]);
      expect(edit(state, 5, 10)).toEqual([1, 2]);
      expect(edit(state, 15, 19)).toEqual([1, 3]);
    });

    it("follows the code when Enter is pressed at the start of the line, not at its end", () => {
      const state = start("eins\nzwei\ndrei", [2]);
      expect(edit(state, 5, 5, "\n")).toEqual([3]);
      expect(edit(state, 9, 9, "\n")).toEqual([2]);
      expect(edit(state, 7, 7, "\n")).toEqual([2]);
    });

    it("follows indented code when Enter is pressed in front of it", () => {
      const state = start("eins\n    zwei\n    ", [2, 3]);
      expect(edit(state, 9, 9, "\n    ")).toEqual([3, 4]);
      expect(edit(state, 7, 7, "\n")).toEqual([3, 4]);
      expect(edit(state, 5, 5, "neu\n")).toEqual([3, 4]);
      expect(edit(state, 5, 9)).toEqual([2, 3]);
      expect(edit(state, 5, 13, "    neu")).toEqual([2, 3]);
      expect(edit(state, 11, 11, "\n    ")).toEqual([2, 4]);
    });

    it("stays when the text of the line is replaced and goes when the line is deleted", () => {
      const state = start("eins\nzwei\ndrei", [2, 3]);
      expect(edit(state, 5, 9, "neu")).toEqual([2, 3]);
      expect(edit(state, 5, 10)).toEqual([2]);
      expect(edit(state, 9, 14)).toEqual([2]);
      expect(edit(state, 4, 14)).toEqual([]);
      expect(edit(start("eins\n\ndrei", [2]), 4, 5)).toEqual([]);
    });

    it("takes the given lines when the editor switches to another file", () => {
      const state = start("eins\nzwei\ndrei", [3]);
      const next = state.update({
        changes: { from: 0, to: state.doc.length, insert: "a\nb" },
        effects: setDebugBreakpoints.of([1]),
      }).state;
      expect(next.field(debugBreakpointsField)).toEqual([1]);
    });
  });
});
