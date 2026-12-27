import { describe, expect, it } from "vitest";
import { countHints, describePlace, isTickedAtFirst } from "./ai-hint-helpers.js";

describe("AI hint texts", () => {
  it("names the place of a hint", () => {
    const place = { filePath: "Main.java", startLine: 3, endLine: 3, stale: false };
    expect(describePlace(place)).toBe("Main.java, Zeile 3");
    expect(describePlace({ ...place, endLine: 5 })).toBe("Main.java, Zeilen 3 bis 5");
    expect(describePlace({ ...place, startLine: null, endLine: null })).toBe("Main.java");
    expect(describePlace({ ...place, filePath: null })).toBe("Ganze Abgabe");
    expect([countHints(1), countHints(2)]).toEqual(["1 Hinweis", "2 Hinweise"]);
  });

  it("does not tick hints on changed code or notes for the teacher", () => {
    expect(isTickedAtFirst({ stale: false, teacherOnly: false })).toBe(true);
    expect(isTickedAtFirst({ stale: null, teacherOnly: false })).toBe(true);
    expect(isTickedAtFirst({ stale: true, teacherOnly: false })).toBe(false);
    expect(isTickedAtFirst({ stale: false, teacherOnly: true })).toBe(false);
  });
});
