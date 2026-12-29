import { history, historyField } from "@codemirror/commands";
import { Compartment } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { LeftFile } from "./editor-document.js";

export const historyCompartment = new Compartment();

/** Replaces all undo steps by those of `left`, or by none. */
export function resetHistory(view: Pick<EditorView, "dispatch">, left?: LeftFile): void {
  // Only a field that is added anew takes a start value.
  view.dispatch({ effects: historyCompartment.reconfigure([]) });
  view.dispatch({
    effects: historyCompartment.reconfigure(
      left === undefined ? history() : [history(), historyField.init(() => left.history)],
    ),
  });
}

export function leaveFile(view: Pick<EditorView, "state" | "scrollSnapshot">): LeftFile {
  return {
    doc: view.state.doc,
    selection: view.state.selection,
    scroll: view.scrollSnapshot(),
    history: view.state.field(historyField),
  };
}

/**
 * Gives a file back its undo steps, cursor and scroll position. If its text has changed in the
 * meantime (server, partner, project search), the steps no longer fit and are dropped.
 */
export function resumeFile(
  view: Pick<EditorView, "state" | "dispatch">,
  left: LeftFile | undefined,
): void {
  if (left === undefined || !left.doc.eq(view.state.doc)) {
    return;
  }
  view.dispatch({ selection: left.selection, effects: left.scroll });
  resetHistory(view, left);
}
