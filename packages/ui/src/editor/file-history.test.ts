import { describe, expect, it } from "vitest";
import { history, redo, undo } from "@codemirror/commands";
import { getSyncedVersion, sendableUpdates } from "@codemirror/collab";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  buildCollabExtension,
  buildExternalChange,
  collabCompartment,
  switchFile,
} from "./CodeEditorCm6.js";
import { computeMinimalChange } from "./editor-sync.js";
import { historyCompartment, leaveFile } from "./file-history.js";

/** The parts of an `EditorView` that need no DOM. */
function createView(doc: string) {
  let state = EditorState.create({
    doc,
    extensions: [historyCompartment.of(history()), collabCompartment.of([])],
  });
  const dispatch = (spec: TransactionSpec) => {
    state = state.update(spec).state;
  };
  return {
    get state() {
      return state;
    },
    dispatch: dispatch as EditorView["dispatch"],
    scrollSnapshot: () => EditorView.scrollIntoView(0) as ReturnType<EditorView["scrollSnapshot"]>,
    text: () => state.doc.toString(),
    undo: () => undo({ state, dispatch: (tr) => (state = tr.state) }),
    redo: () => redo({ state, dispatch: (tr) => (state = tr.state) }),
    receive(next: string) {
      const change = computeMinimalChange(state.doc.toString(), next);
      dispatch(buildExternalChange(state, change));
    },
  };
}

describe("undo steps per file", () => {
  it("keeps undo, redo and cursor of a file while another one is shown", () => {
    const view = createView("int a;\nint b;");
    view.dispatch({ changes: { from: 0, to: 7 }, selection: { anchor: 3 }, userEvent: "delete" });
    const a = leaveFile(view);

    switchFile(view, "class B {}", undefined);
    expect(view.state.selection.main.head).toBe(0);
    expect(view.undo()).toBe(false);
    expect(view.text()).toBe("class B {}");
    view.dispatch({ changes: { from: 0, insert: "public " }, userEvent: "input" });
    view.undo();
    const b = leaveFile(view);

    switchFile(view, "int b;", a);
    expect(view.state.selection.main.head).toBe(3);
    view.undo();
    expect(view.text()).toBe("int a;\nint b;");

    switchFile(view, "class B {}", b);
    view.redo();
    expect(view.text()).toBe("public class B {}");
  });

  it("drops the steps of a file whose text has changed in the meantime", () => {
    const view = createView("eins zwei");
    view.dispatch({ changes: { from: 0, to: 5 }, userEvent: "delete" });
    const left = leaveFile(view);
    switchFile(view, "anderes", undefined);
    switchFile(view, "vom Server", left);
    expect(view.undo()).toBe(false);
    expect(view.text()).toBe("vom Server");
  });

  it("does not send the text of the next file to the partner", () => {
    const view = createView("Datei A");
    view.dispatch({
      effects: collabCompartment.reconfigure(
        buildCollabExtension({ startVersion: 3, clientId: "a", role: "driver" }),
      ),
    });
    expect(getSyncedVersion(view.state)).toBe(3);
    switchFile(view, "Datei B", undefined);
    expect(() => sendableUpdates(view.state)).toThrow();
  });
});

describe("changes from outside as undo steps", () => {
  it("takes back a quick fix exactly, then the typing before it", () => {
    const typed = 'String s = "a";\nif (s == "b") s = "c";';
    const fixed = typed.replace(' == "b"', '.equals("b")');
    const view = createView('String s = "a";');
    view.dispatch({
      changes: { from: 15, insert: typed.slice(15) },
      selection: { anchor: typed.length },
      userEvent: "input.type",
    });
    view.receive(fixed);
    expect(view.text()).toBe(fixed);
    // Typed right behind the fix, but a step of its own.
    view.dispatch({ changes: { from: fixed.length, insert: "!" }, userEvent: "input.type" });

    view.undo();
    expect(view.text()).toBe(fixed);
    view.undo();
    expect(view.text()).toBe(typed);
    view.undo();
    expect(view.text()).toBe('String s = "a";');
    view.redo();
    view.redo();
    expect(view.text()).toBe(fixed);
  });

  it.each([
    ["behind text inserted at the cursor", "int x = 3", 9, "int x = 3;", 10],
    ["in its place if the change is elsewhere", "int x = 3\ny", 11, "int x = 3;\ny", 12],
    ["at the start of a replaced part", "abcXYZ", 5, "abcneu", 3],
  ])("puts the cursor %s", (_where, before, caret, after, expected) => {
    const view = createView(before);
    view.dispatch({ selection: EditorSelection.cursor(caret) });
    view.receive(after);
    expect(view.state.selection.main.head).toBe(expected);
  });
});
