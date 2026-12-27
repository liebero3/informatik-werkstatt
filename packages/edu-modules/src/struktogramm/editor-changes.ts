import type { StruktolabEditorElement } from "struktolab/editor";

/**
 * Delay before unparsable code is reported. Longer than the 600 ms after which
 * `<struktolab-editor>` parses typed code itself, so readable code arrives once,
 * together with its new diagram.
 */
export const CODE_REPORT_DELAY_MS = 700;

/** Composed DOM events after which the code pane may hold different text. */
const CODE_ACTIVITY_EVENTS = ["input", "keyup", "paste", "cut", "drop", "click"] as const;

export type TrackedEditor = Pick<
  StruktolabEditorElement,
  | "addEventListener"
  | "removeEventListener"
  | "codeSnapshot"
  | "_debounceTimer"
  | "_syncPseudocodeToTree"
>;

export interface EditorChangeTracker {
  /** Runs a programmatic update whose `change` events are not edits. */
  readonly applyFromHost: (update: () => void) => void;
  readonly dispose: () => void;
}

/**
 * Calls `onEdit` for edits made by the person at the editor, and only for those.
 *
 * The editor fires `change` for programmatic loads as well, and stays silent
 * while typed Java/Python/JavaScript code has a syntax error. The first must not
 * be saved, the second must be.
 */
export function trackEditorChanges(
  editor: TrackedEditor,
  onEdit: () => void,
): EditorChangeTracker {
  let applying = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readCode = (): string | null => editor.codeSnapshot?.text ?? null;
  let reportedCode = readCode();

  const report = (): void => {
    clearTimeout(timer);
    reportedCode = readCode();
    onEdit();
  };
  const reportUnsavedCode = (): void => {
    if (readCode() !== reportedCode) {
      report();
    }
  };

  /**
   * Reports typed input that the editor has not parsed yet. The editor does this
   * itself, but only 10 ms after losing focus, when a quick click may already have
   * replaced it. `struktolab` has no public method for this.
   */
  const flush = (): void => {
    if (editor._debounceTimer != null) {
      editor._syncPseudocodeToTree?.();
    }
    reportUnsavedCode();
  };

  const handleChange = (): void => {
    if (!applying) {
      report();
    }
  };
  const handleCodeActivity = (): void => {
    clearTimeout(timer);
    timer = setTimeout(reportUnsavedCode, CODE_REPORT_DELAY_MS);
  };

  editor.addEventListener("change", handleChange);
  editor.addEventListener("focusout", flush);
  for (const type of CODE_ACTIVITY_EVENTS) {
    editor.addEventListener(type, handleCodeActivity);
  }

  return {
    applyFromHost: (update) => {
      flush();
      applying = true;
      try {
        update();
      } finally {
        applying = false;
        reportedCode = readCode();
      }
    },
    dispose: () => {
      clearTimeout(timer);
      editor.removeEventListener("change", handleChange);
      editor.removeEventListener("focusout", flush);
      for (const type of CODE_ACTIVITY_EVENTS) {
        editor.removeEventListener(type, handleCodeActivity);
      }
    },
  };
}
