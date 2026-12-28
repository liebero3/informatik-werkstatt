import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { externalSyncAnnotation } from "./CodeEditorCm6.js";
import { createSizeLimit } from "./size-limit.js";

function open(doc: string) {
  const onRefused = vi.fn();
  const state = EditorState.create({ doc, extensions: [createSizeLimit(10, onRefused)] });
  return { state, onRefused };
}

describe("createSizeLimit", () => {
  it("refuses an edit above the limit and keeps the text", () => {
    const { state, onRefused } = open("12345678");
    expect(state.update({ changes: { from: 8, insert: "90" } }).state.doc.toString()).toBe("1234567890");
    expect(onRefused).not.toHaveBeenCalled();
    expect(state.update({ changes: { from: 8, insert: "90A" } }).state.doc.toString()).toBe("12345678");
    expect(onRefused).toHaveBeenCalledOnce();
  });

  it("counts UTF-8 bytes", () => {
    const { state, onRefused } = open("ääää");
    expect(state.update({ changes: { from: 4, insert: "ää" } }).state.doc.toString()).toBe("ääää");
    expect(onRefused).toHaveBeenCalledOnce();
  });

  it("counts bytes even if the number of characters stays the same", () => {
    const atLimit = open("a".repeat(10));
    const replaceAll = (insert: string) => ({ changes: { from: 0, to: 10, insert } });
    expect(atLimit.state.update(replaceAll("€".repeat(10))).state.doc.toString()).toBe("a".repeat(10));
    expect(atLimit.onRefused).toHaveBeenCalledOnce();
    const tooLarge = open("a".repeat(20));
    expect(tooLarge.state.update(replaceAll("€".repeat(9))).state.doc.toString()).toBe("a".repeat(20));
    expect(tooLarge.onRefused).toHaveBeenCalledOnce();
  });

  it("allows shortening a text that is too large and loading one from outside", () => {
    const { state, onRefused } = open("x".repeat(20));
    expect(state.update({ changes: { from: 0, to: 1 } }).state.doc.length).toBe(19);
    const loaded = state.update({
      changes: { from: 0, insert: "y" },
      annotations: externalSyncAnnotation.of(true),
    });
    expect(loaded.state.doc.length).toBe(21);
    expect(onRefused).not.toHaveBeenCalled();
  });
});
