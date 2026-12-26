import { describe, expect, it } from "vitest";
import {
  countSteps,
  EMPTY_HISTORY,
  endStep,
  MAX_UNDO_STEPS,
  recordStep,
  travel,
  type BlockHistory,
} from "./history.js";

const write = (...contents: readonly string[]): BlockHistory =>
  contents
    .slice(1)
    .reduce((history, next, index) => recordStep(history, contents[index]!, next), EMPTY_HISTORY);

describe("block history", () => {
  it("goes back and forward step by step", () => {
    const history = write("a", "b", "c");
    const once = travel(history, "c", "undo")!;
    expect(once.present).toBe("b");
    const twice = travel(once, "b", "undo")!;
    expect(twice.present).toBe("a");
    expect(travel(twice, "a", "undo")).toBeNull();
    expect(travel(twice, "a", "redo")!.present).toBe("b");
    expect(travel(history, "c", "redo")).toBeNull();
  });

  it("forgets what was undone as soon as something new is done", () => {
    const undone = travel(write("a", "b", "c"), "c", "undo")!;
    const next = recordStep(undone, "b", "x");
    expect(countSteps(next, "x", "redo")).toBe(0);
    expect(travel(next, "x", "undo")!.present).toBe("b");
  });

  it("keeps the last 50 steps", () => {
    const contents = Array.from({ length: MAX_UNDO_STEPS + 11 }, (_, index) => `v${index}`);
    let history = write(...contents);
    let source = contents.at(-1)!;
    expect(countSteps(history, source, "undo")).toBe(50);
    for (let step = 0; step < MAX_UNDO_STEPS; step += 1) {
      history = travel(history, source, "undo") as BlockHistory;
      source = history.present!;
    }
    expect(source).toBe("v10");
    expect(travel(history, source, "undo")).toBeNull();
    expect(countSteps(history, source, "redo")).toBe(50);
  });

  it("never offers to undo what somebody else wrote", () => {
    const own = write("a", "b");
    expect(travel(own, "partner", "undo")).toBeNull();
    expect(countSteps(own, "partner", "undo")).toBe(0);
    // An own edit on top can be undone, but not the partner's text below it.
    const after = recordStep(own, "partner", "partner+own");
    expect(travel(after, "partner+own", "undo")!.present).toBe("partner");
    expect(countSteps(after, "partner+own", "undo")).toBe(1);
  });

  it("counts typing in one field as one step until the field is left", () => {
    const typed = recordStep(recordStep(write("a", "b"), "b", "b1", "field"), "b1", "b12", "field");
    expect(travel(typed, "b12", "undo")!.present).toBe("b");
    const again = recordStep(endStep(typed), "b12", "b123", "field");
    expect(travel(again, "b123", "undo")!.present).toBe("b12");
    const other = recordStep(typed, "b12", "b12x", "other field");
    expect(travel(other, "b12x", "undo")!.present).toBe("b12");
  });

  it("leaves no empty step if typing ends where it began", () => {
    const back = recordStep(recordStep(write("a", "b"), "b", "b1", "field"), "b1", "b", "field");
    expect(travel(back, "b", "undo")!.present).toBe("a");
    const more = recordStep(back, "b", "b2", "field");
    expect(travel(more, "b2", "undo")!.present).toBe("b");
  });

  it("leaves no empty step either if the file was written in another layout", () => {
    const before = '{"steps":80}';
    const changed = recordStep(EMPTY_HISTORY, before, '{\n  "steps": 5\n}\n', "go");
    const restored = '{\n  "steps": 80\n}\n';
    const back = recordStep(changed, changed.present!, restored, "go");
    expect(countSteps(back, restored, "undo")).toBe(0);
    const shorter = recordStep(EMPTY_HISTORY, '{"a":"x y"}', '{"a":"x"}', "say");
    const similar = recordStep(shorter, '{"a":"x"}', '{"a":"xy"}', "say");
    expect(countSteps(similar, similar.present!, "undo")).toBe(1); // spaces inside a text count
  });

  it("keeps what can be redone if typing ends where it began", () => {
    const undone = travel(write("a", "b", "c"), "c", "undo")!;
    const typed = recordStep(recordStep(undone, "b", "b1", "field"), "b1", "b12", "field");
    expect(countSteps(typed, "b12", "redo")).toBe(0);
    const back = recordStep(typed, "b12", "b", "field");
    expect(travel(back, "b", "redo")!.present).toBe("c");
    // Another way to the same program: those steps belong to a program nobody sees any more
    const foreign = recordStep(recordStep(undone, "x", "x1", "field"), "x1", "x", "field");
    expect(countSteps(foreign, "x", "redo")).toBe(0);
  });
});
