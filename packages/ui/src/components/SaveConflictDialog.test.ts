import { expect, it } from "vitest";
import { markDifferentLines } from "./SaveConflictDialog.js";

it("marks in each version the lines the other one does not have", () => {
  const { own, other } = markDifferentLines("a\nmine\nb", "a\nb\ntheirs");
  const show = (lines: typeof own) =>
    lines.map((line) => (line.isOnlyHere ? `*${line.text}` : line.text));
  expect(show(own)).toEqual(["a", "*mine", "b"]);
  expect(show(other)).toEqual(["a", "b", "*theirs"]);
});
