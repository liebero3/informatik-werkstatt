import { EditorState, type Extension, type Text } from "@codemirror/state";
import { externalSyncAnnotation } from "./CodeEditorCm6.js";

const utf8Encoder = new TextEncoder();

function byteLength(doc: Text): number {
  return utf8Encoder.encode(doc.toString()).byteLength;
}

/**
 * Refuses an edit that makes the text larger than `maxBytes` (UTF-8) before it reaches the
 * document, so text and undo steps stay as they were. A text that is already too large can still
 * be shortened.
 */
export function createSizeLimit(maxBytes: number, onRefused: () => void): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (
      !tr.docChanged ||
      tr.annotation(externalSyncAnnotation) === true ||
      // A UTF-16 unit takes at most three bytes.
      tr.newDoc.length * 3 <= maxBytes ||
      byteLength(tr.newDoc) <= Math.max(maxBytes, byteLength(tr.startState.doc))
    ) {
      return tr;
    }
    onRefused();
    return [];
  });
}
