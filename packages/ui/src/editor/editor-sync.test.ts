import { describe, expect, it } from "vitest";
import { Annotation, EditorState } from "@codemirror/state";
import {
  MAX_PENDING_EMITS,
  clearPendingEmits,
  computeMinimalChange,
  decideExternalSync,
  hasUserDocChange,
  recordLocalEmit,
} from "./editor-sync.js";

const externalSync = Annotation.define<boolean>();

describe("editor-sync (Issue #40 regression suite)", () => {
  it("ignores externalSyncAnnotation transactions in hasUserDocChange while detecting user edits", () => {
    const state0 = EditorState.create({ doc: "int x = 1;" });

    const externalTr = state0.update({
      changes: { from: 0, to: state0.doc.length, insert: "int y = 2;" },
      annotations: externalSync.of(true),
    });
    expect(hasUserDocChange([externalTr], externalSync)).toBe(false);

    const userTr = externalTr.state.update({
      changes: { from: externalTr.state.doc.length, insert: "\n" },
    });
    expect(hasUserDocChange([userTr], externalSync)).toBe(true);

    // Mixed update containing both an external sync and a user edit must still notify
    expect(hasUserDocChange([externalTr, userTr], externalSync)).toBe(true);
  });

  it("handles rapid sequential keystrokes ('int z = 7') with delayed prop echoes without loops or cursor jumps", () => {
    const initial = "public class Main {\n  public static void main(String[] args) {\n    \n  }\n}";
    const insertPos = initial.indexOf("    \n") + 4;

    let state = EditorState.create({
      doc: initial,
      selection: { anchor: insertPos },
    });

    const pendingEmits: string[] = [];
    const emittedToParent: string[] = [];
    let externalDispatches = 0;

    // Helper simulating CodeEditorCm6's updateListener
    const typeChar = (ch: string) => {
      const pos = state.selection.main.head;
      const tr = state.update({
        changes: { from: pos, to: pos, insert: ch },
        selection: { anchor: pos + ch.length },
        userEvent: "input",
      });
      state = tr.state;
      if (tr.docChanged && hasUserDocChange([tr], externalSync)) {
        const nextDoc = state.doc.toString();
        recordLocalEmit(pendingEmits, nextDoc);
        emittedToParent.push(nextDoc);
      }
    };

    // Helper simulating CodeEditorCm6's useEffect([value])
    const receiveProp = (incomingValue: string) => {
      const decision = decideExternalSync(pendingEmits, state.doc.toString(), incomingValue);
      if (decision.action === "apply") {
        externalDispatches += 1;
        const tr = state.update({
          changes: { from: decision.from, to: decision.to, insert: decision.insert },
          annotations: externalSync.of(true),
        });
        state = tr.state;
        // Must NOT trigger another onChange emit!
        expect(hasUserDocChange([tr], externalSync)).toBe(false);
      }
    };

    // Type "int z = 7" rapidly with ZERO pauses and interleaved delayed echoes
    const phrase = "int z = 7";
    for (let i = 0; i < phrase.length; i += 1) {
      typeChar(phrase[i]!);
      // Simulate Preact flushing a stale prop from 2 keystrokes ago mid-typing
      if (i >= 2) {
        receiveProp(emittedToParent[i - 2]!);
      }
    }

    // Flush remaining delayed echoes (including batched/skipped intermediate states)
    receiveProp(emittedToParent[emittedToParent.length - 1]!);

    expect(externalDispatches).toBe(0);
    expect(pendingEmits).toHaveLength(0);
    expect(state.doc.toString()).toContain("    int z = 7\n");
    expect(state.selection.main.head).toBe(insertPos + phrase.length);
  });

  it("applies genuine external updates (example switch / QuickFix) via minimal diff and clears queue", () => {
    const queue: string[] = [];
    recordLocalEmit(queue, "int a = 1;");
    recordLocalEmit(queue, "int a = 12;");

    const decision = decideExternalSync(queue, "int a = 12;", "int a = 99;");
    expect(decision.action).toBe("apply");
    if (decision.action === "apply") {
      expect(decision.from).toBe(8);
      expect(decision.to).toBe(10);
      expect(decision.insert).toBe("99");
    }
    expect(queue).toHaveLength(0);
  });

  it("does not swallow a later external reset after a batched type-then-backspace cycle ('' -> 'a' -> 'ab' -> 'a')", () => {
    const queue: string[] = [];
    // User rapidly types "a", "b", then Backspace back to "a"
    recordLocalEmit(queue, "a");
    recordLocalEmit(queue, "ab");
    recordLocalEmit(queue, "a");

    // Preact batches and delivers only the final prop "a" while currentDoc is already "a"
    const echoDecision = decideExternalSync(queue, "a", "a");
    expect(echoDecision).toEqual({ action: "noop" });
    expect(queue).toHaveLength(0);

    // Later, a genuine external reset sets the value to "ab" — must apply, not be swallowed!
    const externalReset = decideExternalSync(queue, "a", "ab");
    expect(externalReset).toEqual({ action: "apply", from: 1, to: 1, insert: "b" });
    expect(queue).toHaveLength(0);
  });

  it("trims through lastIndexOf when a stale echo matches a repeated earlier edit", () => {
    const queue: string[] = [];
    recordLocalEmit(queue, "a");
    recordLocalEmit(queue, "ab");
    recordLocalEmit(queue, "a");
    recordLocalEmit(queue, "ac");

    // Current editor is at "ac"; delayed echo "a" arrives and must trim through index 2
    const decision = decideExternalSync(queue, "ac", "a");
    expect(decision).toEqual({ action: "noop" });
    expect(queue).toEqual(["ac"]);
  });

  it("bounds pending emit queue to MAX_PENDING_EMITS and resets cleanly via clearPendingEmits", () => {
    const queue: string[] = [];
    for (let i = 0; i < MAX_PENDING_EMITS + 40; i += 1) {
      recordLocalEmit(queue, `v${i}`);
    }
    expect(queue).toHaveLength(MAX_PENDING_EMITS);
    expect(queue[0]).toBe("v40");
    expect(queue[queue.length - 1]).toBe(`v${MAX_PENDING_EMITS + 39}`);

    clearPendingEmits(queue);
    expect(queue).toHaveLength(0);
  });

  it("computes minimal prefix/suffix changes accurately for insertions, deletions, and full replacements", () => {
    expect(computeMinimalChange("abc", "abXc")).toEqual({ from: 2, to: 2, insert: "X" });
    expect(computeMinimalChange("abXc", "abc")).toEqual({ from: 2, to: 3, insert: "" });
    expect(computeMinimalChange("hello", "world")).toEqual({ from: 0, to: 5, insert: "world" });
    expect(computeMinimalChange("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
  });
});
