import { describe, expect, it } from "vitest";
import { parseYamlSubset } from "./yaml-parser.js";

function yaml(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

describe("parseYamlSubset block scalars (YAML 1.2, chapter 8.1)", () => {
  it("keeps headings, code comments, blank lines and '---' inside a literal block", () => {
    const source = yaml(
      "body: |",
      "  # Beispiel",
      "  def f(x):",
      "      # Kommentar",
      "      return x # hier",
      "",
      "  Absatz 2",
      "  ---",
      "  Ende",
      "# real comment",
      "next: 1 # real comment",
    );
    expect(parseYamlSubset(source)).toEqual({
      body: "# Beispiel\ndef f(x):\n    # Kommentar\n    return x # hier\n\nAbsatz 2\n---\nEnde\n",
      next: 1,
    });
  });

  it.each([
    ["|", "a\n\nb\n"],
    ["|-", "a\n\nb"],
    ["|+", "a\n\nb\n\n\n"],
    [">", "a\nb\n"],
    [">-", "a\nb"],
    [">+", "a\nb\n\n\n"],
    ["|- # comment", "a\n\nb"],
  ])("applies the chomping of '%s'", (header, expected) => {
    const source = yaml(`text: ${header}`, "  a", "", "  b", "", "", "end: true");
    expect(parseYamlSubset(source)).toEqual({ text: expected, end: true });
  });

  it("folds lines, but keeps paragraphs and more-indented lines", () => {
    const source = yaml(
      "text: >",
      "  Erster Satz,",
      "  zweite Zeile.",
      "",
      "  Neuer Absatz:",
      "    code 1",
      "    code 2",
      "  Schluss.",
    );
    expect(parseYamlSubset(source)).toEqual({
      text: "Erster Satz, zweite Zeile.\nNeuer Absatz:\n  code 1\n  code 2\nSchluss.\n",
    });
  });

  it("supports an indentation indicator for text that starts indented", () => {
    expect(parseYamlSubset(yaml("text: |2-", "    eingerückt", "  normal"))).toEqual({
      text: "  eingerückt\nnormal",
    });
  });

  it("reads block scalars in sequences and in sequence mappings", () => {
    const source = yaml(
      "hints:",
      "  - level: 1",
      "    body: |-",
      "      # Tipp",
      "",
      "      - Punkt: eins",
      "    title: T",
      "  - body: |-",
      "      zwei",
      "    level: 2",
      "notes:",
      "- |-",
      "  # frei",
      "- kurz",
    );
    expect(parseYamlSubset(source)).toEqual({
      hints: [
        { level: 1, body: "# Tipp\n\n- Punkt: eins", title: "T" },
        { body: "zwei", level: 2 },
      ],
      notes: ["# frei", "kurz"],
    });
  });

  it("handles an empty block scalar and Windows line endings", () => {
    expect(parseYamlSubset("a: |\nb: 1\n")).toEqual({ a: "", b: 1 });
    expect(parseYamlSubset("a: |\r\n  x\r\n\r\n  y\r\nb: 1\r\n")).toEqual({ a: "x\n\ny\n", b: 1 });
  });
});

describe("parseYamlSubset structure errors", () => {
  it.each([
    [yaml("title: A", "slug: x", "title: B"), "Duplicate mapping key 'title' at line 3"],
    [yaml("- a: 1", "  a: 2"), "Duplicate mapping key 'a' at line 2"],
    [yaml("x: 1", "m: { a: 1, a: 2 }"), "Duplicate mapping key 'a' at line 2"],
    [yaml("  a: 1", "b: 2"), "Unexpected content at line 2"],
    [yaml("a: |", "    x", "  y"), "Unexpected indentation in mapping at line 3"],
  ])("rejects %j", (source, message) => {
    expect(() => parseYamlSubset(source)).toThrow(message);
  });

  it("allows the same key in different mappings", () => {
    expect(parseYamlSubset(yaml("- a: 1", "- a: 2"))).toEqual([{ a: 1 }, { a: 2 }]);
  });
});
