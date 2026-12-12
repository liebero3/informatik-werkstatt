import { describe, expect, it } from "vitest";
import {
  isEditIntersectingLockedRegions,
  parseLockedRegions,
} from "./locked-regions.js";
import { normalizeSmartQuotes } from "./smart-quotes.js";

describe("parseLockedRegions & isEditIntersectingLockedRegions", () => {
  it("parses //, #, --, and <!-- --> comment prefixes plus @lock-start alias", () => {
    const javaDoc = [
      "// @oide:locked-start",
      "public class Main {",
      "// @oide:locked-end",
      "  int x = 1;",
    ].join("\n");
    const javaRanges = parseLockedRegions(javaDoc);
    expect(javaRanges).toHaveLength(1);
    expect(javaRanges[0]?.startLine).toBe(1);
    expect(javaRanges[0]?.endLine).toBe(3);

    const pyDoc = ["# @lock-start", "def f(x):", "# @lock-end", "    return x"].join("\n");
    const pyRanges = parseLockedRegions(pyDoc);
    expect(pyRanges).toHaveLength(1);
    expect(pyRanges[0]?.startLine).toBe(1);
    expect(pyRanges[0]?.endLine).toBe(3);

    const sqlDoc = ["-- @oide:locked-start", "SELECT 1;", "-- @oide:locked-end"].join("\n");
    expect(parseLockedRegions(sqlDoc)).toHaveLength(1);

    const htmlDoc = [
      "<!-- @oide:locked-start -->",
      "<h1>Titel</h1>",
      "<!-- @oide:locked-end -->",
      "<p>Frei</p>",
    ].join("\n");
    const htmlRanges = parseLockedRegions(htmlDoc);
    expect(htmlRanges).toHaveLength(1);
    expect(htmlRanges[0]?.startLine).toBe(1);
    expect(htmlRanges[0]?.endLine).toBe(3);
  });

  it("locks through EOF if a start marker is unclosed (fail-closed)", () => {
    const doc = ["int free = 0;", "// @oide:locked-start", "int locked = 1;"].join("\n");
    const ranges = parseLockedRegions(doc);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]?.startLine).toBe(2);
    expect(ranges[0]?.endLine).toBe(3);
  });

  it("blocks edits intersecting locked regions while allowing editable regions", () => {
    const doc = [
      "// @oide:locked-start",
      "public class Main {",
      "// @oide:locked-end",
      "  int editable = 42;",
    ].join("\n");
    const ranges = parseLockedRegions(doc);
    const editableOffset = doc.indexOf("42");

    expect(isEditIntersectingLockedRegions(ranges, 0, 0)).toBe(true);
    expect(isEditIntersectingLockedRegions(ranges, 25, 30)).toBe(true);
    expect(isEditIntersectingLockedRegions(ranges, 10, editableOffset)).toBe(true);
    expect(
      isEditIntersectingLockedRegions(ranges, editableOffset, editableOffset + 2),
    ).toBe(false);
  });
});

describe("normalizeSmartQuotes", () => {
  it("normalizes German and typographic quotes to ASCII without altering valid ASCII", () => {
    expect(normalizeSmartQuotes('String s = „Hallo Welt“;')).toBe(
      'String s = "Hallo Welt";',
    );
    expect(normalizeSmartQuotes("char c = ‚a‘; char d = ’b’;")).toBe(
      "char c = 'a'; char d = 'b';",
    );
    expect(normalizeSmartQuotes('«guillemets» and “curly”')).toBe(
      '"guillemets" and "curly"',
    );

    const ascii = 'const msg = "already \'valid\' ASCII";';
    expect(normalizeSmartQuotes(ascii)).toBe(ascii);
  });
});
