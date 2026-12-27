import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_REPORT_DELAY_MS,
  trackEditorChanges,
  type EditorChangeTracker,
} from "./editor-changes.js";

class FakeEditor extends EventTarget {
  codeSnapshot: { lang: string; text: string } | null = null;

  _debounceTimer: ReturnType<typeof setTimeout> | null = null;

  /** Like the real editor: pseudocode is only visible through the diagram, after parsing. */
  typePseudocode(): void {
    this._debounceTimer = setTimeout(() => this._syncPseudocodeToTree(), 600);
    this.dispatchEvent(new Event("input"));
  }

  _syncPseudocodeToTree(): void {
    clearTimeout(this._debounceTimer ?? undefined);
    this._debounceTimer = null;
    this.dispatchEvent(new Event("change"));
  }

  setCode(text: string): void {
    this.codeSnapshot = { lang: "java", text };
  }

  /** Like the real editor: loading replaces the code and fires `change`. */
  load(text: string): void {
    this.setCode(text);
    this.dispatchEvent(new Event("change"));
  }
}

describe("trackEditorChanges", () => {
  let editor: FakeEditor;
  let tracker: EditorChangeTracker;
  const onEdit = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onEdit.mockReset();
    editor = new FakeEditor();
    tracker = trackEditorChanges(editor as unknown as Parameters<typeof trackEditorChanges>[0], onEdit);
    tracker.applyFromHost(() => editor.load("int x = 1;"));
  });

  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
  });

  it("does not report loading a document or looking around in it", () => {
    for (const type of ["click", "keyup", "focusout"]) {
      editor.dispatchEvent(new Event(type));
    }
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS * 2);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("reports a change event after loading as an edit", () => {
    editor.dispatchEvent(new Event("change"));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("reports code with a syntax error once, although the editor stays silent", () => {
    editor.setCode("int x = ");
    editor.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS - 1);
    expect(onEdit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    editor.dispatchEvent(new Event("keyup"));
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("reports readable code only once, with the editor's own change event", () => {
    editor.setCode("int x = 2;");
    editor.dispatchEvent(new Event("input"));
    editor.dispatchEvent(new Event("change"));
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("reports pending code when focus leaves or the host updates the editor", () => {
    editor.setCode("int x = ");
    editor.dispatchEvent(new Event("focusout"));
    expect(onEdit).toHaveBeenCalledTimes(1);

    editor.setCode("int x = (");
    tracker.applyFromHost(() => undefined);
    expect(onEdit).toHaveBeenCalledTimes(2);
  });

  it("reports unparsed pseudocode as soon as focus leaves, and only once", () => {
    editor.typePseudocode();
    expect(onEdit).not.toHaveBeenCalled();
    editor.dispatchEvent(new Event("focusout"));
    expect(onEdit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS);
    expect(onEdit).toHaveBeenCalledTimes(1);

    editor.typePseudocode();
    tracker.applyFromHost(() => undefined);
    expect(onEdit).toHaveBeenCalledTimes(2);
  });

  it("stays silent after dispose", () => {
    editor.setCode("int x = ");
    editor.dispatchEvent(new Event("input"));
    tracker.dispose();
    vi.advanceTimersByTime(CODE_REPORT_DELAY_MS);
    editor.dispatchEvent(new Event("change"));
    expect(onEdit).not.toHaveBeenCalled();
  });
});
