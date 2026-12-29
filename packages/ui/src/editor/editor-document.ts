import { createContext } from "preact";
import type { EditorSelection, StateEffect, Text } from "@codemirror/state";

/** What the editor keeps of a file while another one is shown. */
export interface LeftFile {
  readonly doc: Text;
  readonly selection: EditorSelection;
  readonly scroll: StateEffect<unknown>;
  readonly history: unknown;
}

export type LeftFiles = Map<string, LeftFile>;

export interface EditorDocument {
  /** Stays the same when the file is renamed. */
  readonly fileKey: string;
  /** Files of the open workspace; lives in memory only and ends with the workspace or account. */
  readonly leftFiles: LeftFiles;
}

/** Tells the editors below which file they show, so that undo steps stay in that file. */
export const EditorDocumentContext = createContext<EditorDocument | null>(null);
