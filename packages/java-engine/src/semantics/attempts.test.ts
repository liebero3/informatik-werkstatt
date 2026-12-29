import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Attempts } from "./attempts.js";

class Notes {
  readonly attempts = new Attempts();
  readonly types = this.attempts.notes<string, number>();
  readonly messages: string[] = [];
  text: string | null = null;
  count = 0;
}

describe("Attempts", () => {
  it("takes back everything that changed and can put it in place again", () => {
    const notes = new Notes();
    notes.types.set("a", 1).set("b", 2);
    notes.messages.push("before");
    const { result, again } = notes.attempts.run(notes, ["count"], () => {
      notes.types.set("a", 10).set("c", 3).delete("b");
      notes.messages.push("inside");
      notes.text = "inside";
      return ++notes.count;
    });
    const before = { types: [["a", 1], ["b", 2]], messages: ["before"], text: null, count: 1 };
    const now = () => ({ types: [...notes.types].sort(), messages: [...notes.messages], text: notes.text, count: notes.count });
    expect(result).toBe(1);
    expect(now()).toEqual(before);
    expect(again(() => [...notes.types].sort())).toEqual([["a", 10], ["c", 3]]);
    expect(now()).toEqual(before);
  });

  it("keeps attempts inside of each other apart, also after an exception", () => {
    const notes = new Notes();
    notes.attempts.run(notes, [], () => {
      notes.types.set("outer", 1);
      expect(() =>
        notes.attempts.run(notes, [], () => {
          notes.types.clear();
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect([...notes.types]).toEqual([["outer", 1]]);
    });
    expect(notes.types.size).toBe(0);
    notes.types.set("after", 1);
    expect(notes.types.size).toBe(1);
  });

  it("covers every map of the analyzer that is not complete before expressions are checked", () => {
    // Whoever adds a map or set has to decide: `this.attempts.notes()`, or complete early enough for this list.
    const source = readFileSync(new URL("./analyzer.ts", import.meta.url), "utf8");
    const analyzer = source.slice(source.indexOf("class SemanticAnalyzer {"));
    const plain = [...analyzer.matchAll(/^ {2}(?:private |readonly )+(\w+)(?:: [^=\n]+)? = new (?:Map|Set)</gm)].map(([, name]) => name);
    expect(plain.sort()).toEqual([
      // Has to outlive an attempt: the same code gets the same numbers again.
      "captureIds",
      "classHeaders",
      "classes",
      // Depends on the classes alone, not on the expressions that ask for it.
      "collectedMethods",
      "damagedFiles",
      "declarations",
      "enclosingClassNames",
      "libraryClassNames",
      "lineIndices",
      "outermostClassNames",
      "ownClassNames",
      "staticImportsByUri",
      "typeParamsByKey",
      "typeParamsInside",
    ]);
  });
});
