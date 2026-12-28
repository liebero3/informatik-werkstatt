import { describe, expect, it } from "vitest";
import type { CollabChangeSetJson } from "./realtime.js";
import { MAX_TEXT_CHANGES, diffTextChanges } from "./text-changes.js";

function apply(text: string, changes: CollabChangeSetJson): string {
  let position = 0;
  let result = "";
  for (const part of changes) {
    if (typeof part === "number") {
      result += text.slice(position, position + part);
      position += part;
    } else {
      const [deleted, ...lines] = part as [number, ...string[]];
      position += deleted;
      result += lines.join("\n");
    }
  }
  expect(position).toBe(text.length);
  return result;
}

const lines = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index)).join("\n");

describe("diffTextChanges", () => {
  it("finds single typed characters in neighbouring lines", () => {
    expect(diffTextChanges("eins\nzwei\ndrei", "eins!\nzwei!\ndrei!")).toEqual([
      4, [0, "!"], 5, [0, "!"], 5, [0, "!"],
    ]);
  });

  it("leaves unchanged lines alone", () => {
    expect(diffTextChanges("a\nb\nc\n", "a\nc\nd\n")).toEqual([2, [2], 2, [0, "d", ""]]);
  });

  it("does not cut an emoji in half", () => {
    expect(diffTextChanges("a😀b", "a😁b")).toEqual([1, [2, "😁"], 1]);
  });

  it.each([
    ["", ""],
    ["", "neu\n"],
    ["alt\n", ""],
    ["gleich", "gleich"],
    ["a\n\n\nb", "\na\nb\n"],
    ["ohne Ende", "ohne Ende\n"],
    [lines(3000, (i) => `alt ${i}`), lines(3000, (i) => `neu ${i}`)],
    [lines(400, (i) => `zeile ${i}`), lines(400, (i) => (i % 2 === 0 ? `zeile ${i}` : `reihe ${i}`))],
    [lines(100, (i) => `wert ${i}`), lines(100, (i) => `-wert- ${i} -`)],
  ])("leads from one text to the other (case %#)", (before, after) => {
    const changes = diffTextChanges(before, after);
    expect(apply(before, changes)).toBe(after);
    expect(changes.filter((part) => typeof part !== "number").length).toBeLessThanOrEqual(
      MAX_TEXT_CHANGES,
    );
  });
});
