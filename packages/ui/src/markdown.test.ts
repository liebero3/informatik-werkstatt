import { describe, expect, it } from "vitest";
import {
  inlineMarkdownToText,
  markdownToText,
  parseInlineMarkdown,
  parseSafeMarkdown,
  sanitizeLinkUrl,
  type MarkdownBlockNode,
} from "./markdown.js";

const text = (value: string) => ({ type: "text", value });

function parse(...lines: string[]): MarkdownBlockNode[] {
  return parseSafeMarkdown(lines.join("\n"));
}

describe("SafeMarkdown parser & XSS protection", () => {
  it("parses headings, paragraphs, inline styles, lists, and fenced code blocks", () => {
    const md = [
      "# Titel",
      "## Untertitel",
      "### Abschnitt",
      "",
      "Ein **fetter** und *kursiver* Text mit `code()` und [Link](https://example.org/docs).",
      "",
      "- Punkt 1",
      "- Punkt 2",
      "",
      "1. Schritt eins",
      "2. Schritt zwei",
      "",
      "```java",
      "System.out.println(42);",
      "```",
    ].join("\n");

    const blocks = parseSafeMarkdown(md);
    expect(blocks[0]).toEqual({
      type: "heading",
      level: 1,
      children: [{ type: "text", value: "Titel" }],
    });
    expect(blocks[1]).toEqual({
      type: "heading",
      level: 2,
      children: [{ type: "text", value: "Untertitel" }],
    });
    expect(blocks[2]).toEqual({
      type: "heading",
      level: 3,
      children: [{ type: "text", value: "Abschnitt" }],
    });
    expect(blocks[3]?.type).toBe("paragraph");
    expect(blocks[4]).toEqual({
      type: "list",
      ordered: false,
      items: [
        [{ type: "text", value: "Punkt 1" }],
        [{ type: "text", value: "Punkt 2" }],
      ],
    });
    expect(blocks[5]).toEqual({
      type: "list",
      ordered: true,
      items: [
        [{ type: "text", value: "Schritt eins" }],
        [{ type: "text", value: "Schritt zwei" }],
      ],
    });
    expect(blocks[6]).toEqual({
      type: "code_block",
      language: "java",
      code: "System.out.println(42);",
    });
  });

  it("strictly allows only https:, http:, and mailto: URLs", () => {
    expect(sanitizeLinkUrl("https://luisen-gym.de/info")).toBe("https://luisen-gym.de/info");
    expect(sanitizeLinkUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    expect(sanitizeLinkUrl("mailto:lehrkraft@example.org")).toBe("mailto:lehrkraft@example.org");

    expect(sanitizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("JAVASCRIPT:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeLinkUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeLinkUrl("java\nscript:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("   ")).toBeNull();
  });

  it("neutralizes dangerous links and never passes through raw HTML tags", () => {
    const xss =
      'Test <script>alert("xss")</script> [click](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=)';
    const nodes = parseInlineMarkdown(xss);

    // No link nodes may be emitted for disallowed schemes
    expect(nodes.some((n) => n.type === "link")).toBe(false);

    // Raw HTML remains strictly a literal text node (escaped by Preact on render)
    const combinedText = nodes
      .map((n) => (n.type === "text" ? n.value : ""))
      .join("");
    expect(combinedText).toContain('<script>alert("xss")</script>');
    expect(combinedText).toContain("click");
    expect(combinedText).toContain("data");
  });
});

describe("Markdown lists", () => {
  it("keeps the written numbers across unindented code blocks and paragraphs", () => {
    const blocks = parse("1. Eins", "```python", "x = 1", "```", "2. Zwei", "", "Hinweis", "", "3. Drei");
    expect(blocks).toEqual([
      { type: "list", ordered: true, items: [[text("Eins")]] },
      { type: "code_block", language: "python", code: "x = 1" },
      { type: "list", ordered: true, start: 2, items: [[text("Zwei")]] },
      { type: "paragraph", children: [text("Hinweis")] },
      { type: "list", ordered: true, start: 3, items: [[text("Drei")]] },
    ]);
  });

  it("continues one list over blank lines, wrapped lines, sub-lists and indented code", () => {
    const blocks = parse(
      "1. Eins geht",
      "   hier weiter",
      "",
      "2. Zwei",
      "   - a",
      "   - b",
      "",
      "3. Drei",
      "",
      "   ```python",
      "   for i in range(3):",
      "",
      "       print(i)",
      "   ```",
      "",
      "   Danach",
      "4. Vier",
    );
    expect(blocks).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          [text("Eins geht hier weiter")],
          [text("Zwei"), { type: "list", ordered: false, items: [[text("a")], [text("b")]] }],
          [
            text("Drei"),
            { type: "code_block", language: "python", code: "for i in range(3):\n\n    print(i)" },
            { type: "paragraph", children: [text("Danach")] },
          ],
          [text("Vier")],
        ],
      },
    ]);
  });

  it("nests numbered sub-lists without counting them in the outer list", () => {
    expect(parse("1. a", "   1. x", "   2. y", "2. b")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          [text("a"), { type: "list", ordered: true, items: [[text("x")], [text("y")]] }],
          [text("b")],
        ],
      },
    ]);
  });

  it("starts a new list for restarted or skipped numbers, but accepts repeated ones", () => {
    const starts = (...lines: string[]) =>
      parse(...lines).map((b) => (b.type === "list" ? [b.start ?? 1, b.items.length] : null));
    expect(starts("1. a", "2. b", "", "1. c", "2. d")).toEqual([[1, 2], [1, 2]]);
    expect(starts("1. a", "2. b", "4. d")).toEqual([[1, 2], [4, 1]]);
    expect(starts("1. a", "", "1. b", "", "1. c")).toEqual([[1, 3]]);
  });

  it("puts lettered sub-tasks on their own lines", () => {
    const paragraph = (value: string) => ({ type: "paragraph", children: [text(value)] });
    expect(parse("2. Zwei", "   a) erster", "   Teil", "   b) zweiter", "3. Drei")).toEqual([
      {
        type: "list",
        ordered: true,
        start: 2,
        items: [[text("Zwei"), paragraph("a) erster Teil"), paragraph("b) zweiter")], [text("Drei")]],
      },
    ]);
    expect(parse("Text", "a) eins", "b) zwei", "1) drei", "2) vier")).toEqual(
      ["Text", "a) eins", "b) zwei", "1) drei", "2) vier"].map(paragraph),
    );
  });

  it("leaves unindented text after a list outside of it", () => {
    expect(parse("- a", "- b", "Text").map((b) => b.type)).toEqual(["list", "paragraph"]);
  });

  it("keeps the items after a code block that starts a sub-list item", () => {
    const code = (value: string) => ({ type: "code_block", language: "python", code: value });
    const bullet = (block: object) => ({ type: "list", ordered: false, items: [[block]] });
    const expectSubList = (subList: object, ...lines: string[]) => {
      expect(parse("1. Eins", ...lines, "2. Zwei", "3. Drei")).toEqual([
        { type: "list", ordered: true, items: [[text("Eins"), subList], [text("Zwei")], [text("Drei")]] },
      ]);
    };
    expectSubList(bullet(code("x = 1")), "   - ```python", "     x = 1", "     ```");
    expectSubList(bullet(code("if x:\n    y()")), "   - ```python", "if x:", "    y()", "   ```");
    expectSubList(
      { type: "list", ordered: true, items: [[bullet(code("x = 1"))]] },
      "   1. - ```python",
      "x = 1",
      "   ```",
    );
  });

  it("reads quotes and sub-lists that start on the marker line", () => {
    const quote = { type: "quote", children: [{ type: "paragraph", children: [text("Zitat weiter")] }] };
    const subList = { type: "list", ordered: false, items: [[text("A")], [text("B")]] };
    expect(parse("1. > Zitat", "   > weiter", "2. - A", "   - B", "3. Drei")).toEqual([
      { type: "list", ordered: true, items: [[quote], [subList], [text("Drei")]] },
    ]);
    expect(() => parse("- ".repeat(50_000))).not.toThrow();
  });

  it("keeps wrapped lines and code inside a sub-list that starts on the marker line", () => {
    const code = { type: "code_block", language: "python", code: "x = 1" };
    expect(parse("1. - A", "     weiter", "     ```python", "     x = 1", "     ```", "   - B", "2. Zwei")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          [{ type: "list", ordered: false, items: [[text("A weiter"), code], [text("B")]] }],
          [text("Zwei")],
        ],
      },
    ]);
  });

  it("ends a code block only at its own kind of fence", () => {
    expect(parse("```python", "~~~x", "```", "1. Eins", "   ~~~", "   ```", "   ~~~", "2. Zwei")).toEqual([
      { type: "code_block", language: "python", code: "~~~x" },
      {
        type: "list",
        ordered: true,
        items: [[text("Eins"), { type: "code_block", language: "", code: "```" }], [text("Zwei")]],
      },
    ]);
  });

  it("ends a code block only at a line that consists of the fence", () => {
    const list = { type: "list", ordered: true, items: [[text("Danach")]] };
    expect(parse("~~~text", "~~~ Abschnitt ~~~", "Hallo", "~~~", "1. Danach")).toEqual([
      { type: "code_block", language: "text", code: "~~~ Abschnitt ~~~\nHallo" },
      list,
    ]);
    expect(parse("```", "```x```", "```", "1. Danach")).toEqual([
      { type: "code_block", language: "", code: "```x```" },
      list,
    ]);
    expect(parse("1. ```", "   ```x```", "   `````", "2. Zwei")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [[{ type: "code_block", language: "", code: "```x```" }], [text("Zwei")]],
      },
    ]);
  });

  it("shows horizontal rules between other blocks", () => {
    for (const rule of ["---", "- - -", "* * *", "***", "___", " ----"]) {
      expect(parse("1. Eins", rule, "2. Zwei", "", "Text", rule, "Ende").map((b) => b.type)).toEqual([
        "list", "rule", "list", "paragraph", "rule", "paragraph",
      ]);
    }
    for (const rule of ["- - -", "* * *", "---"]) {
      const types = ["list", "rule", "list"];
      expect(parse("- a", "", rule, "", "- b").map((b) => b.type)).toEqual(types);
      expect(parse("- a", rule, "- b").map((b) => b.type)).toEqual(types);
      expect(parse("> - a", `> ${rule}`, "> - b")).toMatchObject([{ children: types.map((type) => ({ type })) }]);
      expect(parse("1. Eins", "   - a", `   ${rule}`, "   - b", "2. Zwei")).toMatchObject([
        { items: [[text("Eins"), ...types.map((type) => ({ type }))], [text("Zwei")]] },
      ]);
    }
    expect(parse("- -5", "** fett").map((b) => b.type)).toEqual(["list", "paragraph"]);
  });

  it("accepts a tilde in the title of a code block", () => {
    const danach = { type: "list", ordered: true, items: [[text("Danach")]] };
    expect(parse("```bash ~/run.sh", "x", "```", "1. Danach")).toEqual([
      { type: "code_block", language: "bash", code: "x" },
      danach,
    ]);
    expect(parse("~~~md `x`", "x", "~~~", "1. Danach")).toEqual([{ type: "code_block", language: "md", code: "x" }, danach]);
    expect(parse("1. ```bash ~/run.sh", "x", "   ```", "2. Danach")).toHaveLength(1);
  });

  it("accepts a file name, a space or more than three characters at the opening fence", () => {
    const code = (language: string, value: string) => ({ type: "code_block", language, code: value });
    const list = { type: "list", ordered: true, items: [[text("Eins")]] };
    expect(parse('```python title="a.py"', "# x", "```", "1. Eins")).toEqual([code("python", "# x"), list]);
    expect(parse("``` c++", "x", "```", "1. Eins")).toEqual([code("c++", "x"), list]);
    expect(parse("````", "```", "x", "```", "````", "1. Eins")).toEqual([code("", "```\nx\n```"), list]);
    expect(parse("1. ```java Main.java", "   x", "   ```", "2. Zwei")).toEqual([
      { type: "list", ordered: true, items: [[code("java", "x")], [text("Zwei")]] },
    ]);
    expect(parse("```x``` ist Code", "1. Eins")[1]).toEqual(list);
  });

  it("reads the lines after less indented code like the lines before it", () => {
    const code = (value: string) => ({ type: "code_block", language: "python", code: value });
    expect(parse("1. Eins", "   ```python", "def f():", "    return 1", "   ```", "   ### Teil", "   - a", "2. Zwei")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [
          [
            text("Eins"),
            code("def f():\n    return 1"),
            { type: "heading", level: 3, children: [text("Teil")] },
            { type: "list", ordered: false, items: [[text("a")]] },
          ],
          [text("Zwei")],
        ],
      },
    ]);
    expect(parse("1. - ```python", "x = 1", "   ```", "   - B", "2. Zwei")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [[{ type: "list", ordered: false, items: [[code("x = 1")], [text("B")]] }], [text("Zwei")]],
      },
    ]);
    expect(parse("1. ```python", "   if x:", "       y()", "```", "   ### Teil")).toEqual([
      {
        type: "list",
        ordered: true,
        items: [[code("if x:\n    y()"), { type: "heading", level: 3, children: [text("Teil")] }]],
      },
    ]);
  });

  it("keeps code intact when it is indented less than its list item", () => {
    const [list, ...rest] = parse("1. a", "   ```", "if x:", "    y()", "   ```", "2. b");
    expect(rest).toEqual([]);
    expect(list).toMatchObject({
      items: [[text("a"), { type: "code_block", code: "if x:\n    y()" }], [text("b")]],
    });
  });
});

describe("Markdown quotes", () => {
  it("parses quotes with nested blocks", () => {
    expect(parse("Text", "> **Hinweis:** eins", "> zwei", ">", "> - a")).toEqual([
      { type: "paragraph", children: [text("Text")] },
      {
        type: "quote",
        children: [
          {
            type: "paragraph",
            children: [{ type: "bold", children: [text("Hinweis:")] }, text(" eins zwei")],
          },
          { type: "list", ordered: false, items: [[text("a")]] },
        ],
      },
    ]);
  });

  it("does not swallow comparison operators or Python prompts", () => {
    expect(parse("Wenn x", ">= 50 ist")).toEqual([
      { type: "paragraph", children: [text("Wenn x >= 50 ist")] },
    ]);
    expect(parse(">>> print(1)")).toEqual([{ type: "paragraph", children: [text(">>> print(1)")] }]);
    expect(parse("> Zitat", ">> tief")).toMatchObject([
      { type: "quote", children: [{ type: "paragraph" }, { type: "quote", children: [{ children: [text("tief")] }] }] },
    ]);
  });

  it("survives extreme nesting", () => {
    expect(() => parse("> ".repeat(50_000))).not.toThrow();
  });

  it("adds no empty paragraph below deeply nested blocks", () => {
    for (const marker of ["- ", "1. ", "> "]) {
      for (let depth = 14; depth < 20; depth += 1) {
        for (const source of [marker.repeat(depth) + "Text", marker.repeat(depth)]) {
          expect(JSON.stringify(parse(source))).not.toMatch(/"paragraph","children":\[(\]|\{"type":"text","value":""\})/);
        }
      }
    }
  });
});

describe("Markdown emphasis", () => {
  it.each([
    "a * b * c",
    "a*b*c",
    "2 ** 3 ** 2",
    "a**2 + b**2",
    "(x + 1)**2 + (y + 1)**2",
    "2**n und 2**m",
    "COUNT(*) und SUM(*)",
    "Schüler*innen und Lehrer*innen",
    "__init__ und draw_petal",
    "liste[i](x)",
    "matrix[i][j](x) und f()[0](x)",
    "f(*a) + g(*b)",
    "f(**a) + g(**b)",
    "(a + b)*2 + (c + d)*3",
    "(a + b)**n + (c + d)**n",
    "f(*a)*2",
    "f(**a)**2",
    "(*p)*2",
    "x**n+y**m",
    "f(x**a,y**b)",
    "a**b*c**d",
    "a**b**c",
    "f(*a,*b) und [*a,*b]",
    "f(**a,**b) und {**a,**b}",
    "def f(a,*b,*c):",
    "x = *p+*q",
    "print(*'ab',*'cd')",
    "f(*x) und 2*-1",
    "[*a*2] und [*a*n]",
    'print("*"*3 + "*"*3) und s = "**" + "**"',
    'print("* " + " *" + "* " + " *")',
    "if (c == '*' || c == '*')",
    "„*“ und „*“, <*> und <*>, |*| und |*|",
    "Ersetze /* TODO */ durch /* fertig */",
    "Kommentare enden mit */ und beginnen mit /*",
    "/*x*/ und /** Doku */",
    "Pfad /*.java und /*.py",
    "**/*.ts und **/*.tsx",
    "Accept: */*, */*",
    'print("*a" + "b*")',
    'Suche nach "*.java" und "Main*" oder „*.py“ und „Test*“',
    "[*a*2, *b*3] und [1, *a*n]",
    "f(*a, *b*2) und print(1, *a*2)",
    "a = {**x, **y**2}",
    "return *p*2",
    "x = *a*/",
    "print('='*20) und print(\" \"*n + \"*\"*3)",
    "'-'*n*'-'*n und wert*'-'*x",
    'f"a *b" und f"c* d"',
    "f'a *b' und rb'c* d'",
    "*p*-1, *p*+1 und *p*.5",
    '*p*-1 und f"a *b" und f"c* d"',
    "Muster **/**/*.java und SELECT *, a.* FROM t",
    'x **= 2; s = "**" + "**" und {**a, **b}',
    "Nutze *args (siehe a* b) und **kw [x** y]",
    'x = *p + "c* d"',
  ])("keeps %s as plain text", (source) => {
    expect(parseInlineMarkdown(source)).toEqual([text(source)]);
  });

  it("ignores asterisks inside code spans when looking for the end of emphasis", () => {
    expect(parseInlineMarkdown("*Nutze `f(*x)` hier* und **`2 ** 3`**")).toEqual([
      { type: "italic", children: [text("Nutze "), { type: "code", value: "f(*x)" }, text(" hier")] },
      text(" und "),
      { type: "bold", children: [{ type: "code", value: "2 ** 3" }] },
    ]);
  });

  it("keeps operators that follow a code span", () => {
    expect(inlineMarkdownToText("`x`*2 + `y`*3 und `x`**2 + `y`**2")).toBe("x*2 + y*3 und x**2 + y**2");
  });

  it.each([
    ["Schreibe def f(**kwargs) und gib die **Schlüssel** aus", "Schreibe def f(**kwargs) und gib die Schlüssel aus"],
    ["Nutze f(*args) für *alle* Werte", "Nutze f(*args) für alle Werte"],
    ["Nutze f(*args) und a*b", "Nutze f(*args) und a*b"],
    ["Nutze f(**kwargs) und a**2", "Nutze f(**kwargs) und a**2"],
    ["**Berechne 2**n für n = 1..10**", "Berechne 2**n für n = 1..10"],
    ["**Berechne a**2** und **Teil 2**", "Berechne a**2 und Teil 2"],
    ["**Berechne (x + 1)**2**", "Berechne (x + 1)**2"],
    ["a**(n + 1) + b**(m + 1)", "a**(n + 1) + b**(m + 1)"],
    ["`x`**(a + b) + `y`**(c + d)", "x**(a + b) + y**(c + d)"],
    ["Rufe f(*x) auf und berechne 2*(a + b)", "Rufe f(*x) auf und berechne 2*(a + b)"],
    ["Rufe f(*x) auf und nutze n*[0]", "Rufe f(*x) auf und nutze n*[0]"],
    ["**Berechne 2**(n + 1) für n = 1..10**", "Berechne 2**(n + 1) für n = 1..10"],
    ["*Berechne n*(n - 1) durch 2*", "Berechne n*(n - 1) durch 2"],
    ["**Berechne a**n für n = 1..10**", "Berechne a**n für n = 1..10"],
    ["**Nutze `x`**n**", "Nutze x**n"],
    ["**draw_petal**(95) und *f*(x)", "draw_petal(95) und f(x)"],
    ["**(x+1)**2**", "(x+1)**2"],
    ["**`x`**n**", "x**n"],
    ["**`x + 1`**2**", "x + 1**2"],
    ["*`x`*2*", "x*2"],
    ["**2**n**", "2**n"],
    ["*Nimm src/* und */* hier*", "Nimm src/* und */* hier"],
    ["*Lies /*x*/ und '*'*, **/usr/bin** oder **src/**", "Lies /*x*/ und '*', /usr/bin oder src/"],
    ['„**Fett**“ und "**Fett**", \'*gut*\' sowie **A**/**B**', '„Fett“ und "Fett", \'gut\' sowie A/B'],
    ["*Berechne n*`x`*'-'*2 jetzt*", "Berechne n*x*'-'*2 jetzt"],
    ["**a**n**", "a**n"],
    ["**a**2 + b**2**", "a**2 + b**2"],
    ["**a**(n + 1) + 1** und **fett**", "a**(n + 1) + 1 und fett"],
    ["**Rufe f(**kwargs) auf** und *nutze f(*args) hier*", "Rufe f(**kwargs) auf und nutze f(*args) hier"],
    ['„**Fett**" und "**Fett**", *geht\'s* \'*gut*\'', '„Fett" und "Fett", geht\'s \'gut\''],
    ["**a) Nutze [*a, b]** und *b*", "a) Nutze [*a, b] und b"],
    ["**x***y + **a***b", "x*y + a*b"],
    ["*x***y + *a***b", "x**y + a**b"],
    ["**Nutze *args hier**", "Nutze *args hier"],
    ["SELECT t.*, u.* FROM t", "SELECT t.*, u.* FROM t"],
    ['Nach f"Wert: " kommt **Fett** und *mehr*', 'Nach f"Wert: " kommt Fett und mehr'],
    ['**5" Display** und 7" Tablet, *Rock \'n Roll*', '5" Display und 7" Tablet, Rock \'n Roll'],
    ["**a (b** c", "a (b c"],
    ["**eins (*zwei** drei) vier**", "eins (*zwei** drei) vier"],
    ['Ein *17" Monitor* und **so geht\'s**', 'Ein 17" Monitor und so geht\'s'],
  ])("removes only the emphasis markers of %s", (source, expected) => {
    expect(inlineMarkdownToText(source)).toBe(expected);
  });

  it.each([
    "**".repeat(5_000) + "a" + "**".repeat(5_000),
    "*a **b ".repeat(5_000) + "b** a* ".repeat(5_000),
  ])("survives extremely nested emphasis (case %#)", (source) => {
    expect(() => markdownToText(source)).not.toThrow();
  });

  it("keeps asterisks in two strings, whatever kind of strings they are", () => {
    const quotes = [['"', '"'], ["'", "'"], ["„", "“"], ["„", '"'], ['f"', '"'], ["f'", "'"], ["rb'", "'"], ["r'\\d ", "'"], ["r'.", "'"]];
    for (const [open, close] of quotes) {
      for (const marker of ["*", "**"]) {
        for (const joint of [" und ", " + ", ", "]) {
          for (const [first, second] of [[`a ${marker}b`, `c${marker} d`], [`${marker}b`, `c${marker}`], [marker, marker]]) {
            for (const [before, after] of [["", ""], ["f(", ")"], [`Nutze ${marker}kw und `, ""], [`x = ${marker}p + `, "."]]) {
              const source = `${before}${open}${first}${close}${joint}${open}${second}${close}${after}`;
              expect(parseInlineMarkdown(source)).toEqual([text(source)]);
            }
          }
        }
      }
    }
  });

  it.each([
    "Nutze **kwargs und /** Doku */",
    "f' *a' und f' b* '",
    "r' **a' und r' b** '",
    "b'= *a' und b'= b* '",
    's = "a \\" *b" + "c* d"',
    's = "a \\\\" + "*b" + "c*"',
    "s = 'a \\' *b' + 'c* d'",
    "x **= 2 und /** Doku */",
    "f(**a, x = /** Doku */)",
    "Nutze **kwargs und „**“",
    "x *= 2 und t.*",
    "t.*: t.*",
    "int *p; import java.util.*; import java.io.*;",
    "f(*a, **k) und t.* sowie g(*a, *k) und (t.*)",
    "x **= 2 und **y",
  ])("keeps the double asterisks of %s", (source) => {
    expect(parseInlineMarkdown(source)).toEqual([text(source)]);
  });

  it("resolves words joined to other text before looking further", () => {
    expect(inlineMarkdownToText("*f*(x) und SELECT t.* FROM t")).toBe("f(x) und SELECT t.* FROM t");
    for (const [source, visible] of [
      ["**draw_petal**(95)", "draw_petal(95)"],
      ["**Klasse**n", "Klassen"],
      ["**P**redict", "Predict"],
      ["**`int`**s", "ints"],
      ["*f*(x)", "f(x)"],
    ]) {
      expect(inlineMarkdownToText(`${source} und Haus**tür** und **Achtung:***Text* bei ${source}`)).toBe(
        `${visible} und Haustür und Achtung:Text bei ${visible}`,
      );
    }
  });

  it("formats italic paths and derivatives next to strings", () => {
    expect(inlineMarkdownToText("Kopiere *src/* nach *build/lib/*, nicht src/* oder */*")).toBe(
      "Kopiere src/ nach build/lib/, nicht src/* oder */*",
    );
    expect(inlineMarkdownToText("*f'(x)*, '*' und **f'(x)** + '-'*20")).toBe("f'(x), '*' und f'(x) + '-'*20");
  });

  it("formats a single quotation mark without starting a string", () => {
    for (const [first, second] of [['"', '"'], ["'", "'"], ["„", "“"], ["“", "”"]]) {
      for (const marker of ["*", "**"]) {
        const [a, b] = [first, second].map((quote) => `${marker}${quote}${marker}`);
        expect(inlineMarkdownToText(`Das Zeichen ${a} öffnet und (${b}) schließt, z. B. "Hallo" oder 'x'.`)).toBe(
          `Das Zeichen ${first} öffnet und (${second}) schließt, z. B. "Hallo" oder 'x'.`,
        );
      }
    }
    expect(inlineMarkdownToText('s = "**"+"**" und t = "*" *"*"')).toBe('s = "**"+"**" und t = "*" *"*"');
  });

  it("keeps an index and call that follow a code span", () => {
    expect(inlineMarkdownToText('`liste`[i](x) und "a" + `b`[0](x)')).toBe('liste[i](x) und "a" + b[0](x)');
    expect(inlineMarkdownToText("`liste` [Hilfe](javascript:x)")).toBe("liste Hilfe");
  });

  it("tells strings from genitives, units and escaped quotes", () => {
    expect(inlineMarkdownToText("**F's Liste** und **B's Liste**")).toBe("F's Liste und B's Liste");
    expect(inlineMarkdownToText("Nutze f' ' und **a 'b'**")).toBe("Nutze f' ' und a 'b'");
    expect(inlineMarkdownToText('Nutze "\\"" und **a "b"**')).toBe('Nutze "\\"" und a "b"');
    expect(inlineMarkdownToText('Das Zeichen " steht in `"a"` und **`"`**')).toBe('Das Zeichen " steht in "a" und "');
  });

  it("formats lettered references and bold punctuation inside brackets and quotes", () => {
    expect(inlineMarkdownToText("(z. B. **a) eins** und **b) zwei**) oder (siehe **1) Eingabe**)")).toBe(
      "(z. B. a) eins und b) zwei) oder (siehe 1) Eingabe)",
    );
    expect(inlineMarkdownToText("(**a) Quadrat**) und (**b) Kreis**), f(**a) und g(**b)")).toBe(
      "(a) Quadrat) und (b) Kreis), f(**a) und g(**b)",
    );
    expect(inlineMarkdownToText("(z. B. **a) `draw_petal(95)`**), (siehe **a) eins (Test)**), (**1) `f(x)`** und **2) `g(y)`**)")).toBe(
      "(z. B. a) draw_petal(95)), (siehe a) eins (Test)), (1) f(x) und 2) g(y))",
    );
    for (const [open, close] of [['"', '"'], ["'", "'"], ["[", "]"], ["{", "}"], ["(", ")"], ["„", "“"]]) {
      expect(inlineMarkdownToText(`${open}**(**${close}, ${open}**;**${close}, ${open}**; und ,**${close}`)).toBe(
        `${open}(${close}, ${open};${close}, ${open}; und ,${close}`,
      );
    }
  });

  it.each([
    ["(*z. B.*, *d. h.*, *usw.*)", "(z. B., d. h., usw.)"],
    ["Siehe *Abb. 1.*: *Erklärung*, *z.B.*, *bzw.*; *oder*", "Siehe Abb. 1.: Erklärung, z.B., bzw.; oder"],
    ["*Hinweis: Lies alles.*, dann starte.", "Hinweis: Lies alles., dann starte."],
    ["(siehe **a)**)", "(siehe a))"],
    ["(z. B. **a)** und **b)**) sowie (vgl. *a)* und *b)*)", "(z. B. a) und b)) sowie (vgl. a) und b))"],
    ["(siehe **1)** und ***2)***)", "(siehe 1) und 2))"],
    ["(siehe **Teil a)**, **Aufgabe 1) Start** (leicht))", "(siehe Teil a), Aufgabe 1) Start (leicht))"],
    ["(**a) eins und b) zwei**), (**a) eins, b) so geht's**)", "(a) eins und b) zwei), (a) eins, b) so geht's)"],
    ["(**a) Nutze *x* hier**) und (**b) Schreibe *y***)", "(a) Nutze x hier) und (b) Schreibe y)"],
    ["(siehe **1a)**, **Teil ii)**, **a)–c)** und *a)/b)*)", "(siehe 1a), Teil ii), a)–c) und a)/b))"],
    ["**Lese-**/ **Schreibzugriff**, **Ein-**/ und **Ausgabe**", "Lese-/ Schreibzugriff, Ein-/ und Ausgabe"],
    ["**Ja**/ **Nein**, **Ja** /**Nein**, *a*/ *b*, *a*/ und", "Ja/ Nein, Ja /Nein, a/ b, a/ und"],
    ["*der Pfad src/*", "der Pfad src/"],
    ["*Ordner src/* und *Ordner lib/*", "Ordner src/ und Ordner lib/"],
    ["*Kopiere src/* nach lib*", "Kopiere src/* nach lib"],
    ["(siehe **[Teil a) eins]**)", "(siehe [Teil a) eins])"],
    ["(*Öffne Main.java.*, *danach app.js.*)", "(Öffne Main.java., danach app.js.)"],
    ["(*S. 12 f.*, *S. 14*) und *Siehe Punkt a.*: *m*", "(S. 12 f., S. 14) und Siehe Punkt a.: m"],
    ["*Ordner src/* enthält `*.java` und `a*`.", "Ordner src/ enthält *.java und a*."],
    ["*Ordner src/* und *Ordner lib/* (`*.java`)", "Ordner src/ und Ordner lib/ (*.java)"],
    ["*Ordner src/* für Schüler*innen und 2 * 3 = 6.", "Ordner src/ für Schüler*innen und 2 * 3 = 6."],
    ["**Java**-21, **UTF**-8 und (**SHA**-256)", "Java-21, UTF-8 und (SHA-256)"],
    ["*Teil*-1 und **Teil**-2", "Teil-1 und Teil-2"],
    ["**1)**-3 und **C++**-17", "1)-3 und C++-17"],
    ["O(*n*²), *q*₀ und **x**²", "O(n²), q₀ und x²"],
    ["**Berechne wert**-1**", "Berechne wert**-1"],
    ["(siehe **a) Nutze *`a * b`***)", "(siehe a) Nutze a * b)"],
    ["**Nutze *args und ***>= 50***", "**Nutze *args und >= 50"],
    ["(**a)**–**c)**), (**1)**-**3)**) und (*a)*–*c)*)", "(a)–c)), (1)-3)) und (a)–c))"],
    ["**Java**-21:**Hinweis** und **Java**-21/**Python**-3", "Java-21:Hinweis und Java-21/Python-3"],
    ["**Java**-21-**SDK** mit **UTF**-8-**Kodierung**", "Java-21-SDK mit UTF-8-Kodierung"],
    ["*Ordner src/*/*Ordner lib/* und «*z. B.*, *d. h.*»", "Ordner src//Ordner lib/ und «z. B., d. h.»"],
    ["(*Nutze SELECT für die Abfrage.*, dann weiter)", "(Nutze SELECT für die Abfrage., dann weiter)"],
    ["(*Vergiss import nicht.*; *Siehe import in Main.java.*, dann)", "(Vergiss import nicht.; Siehe import in Main.java., dann)"],
    ["(*P*redict, *R*un, *I*nvestigate) und „*M*ake“", "(Predict, Run, Investigate) und „Make“"],
    ["(siehe *f*(x), *Klasse*n und *`String`*s)", "(siehe f(x), Klassen und Strings)"],
    ["Nutze /* ... */. Wähle *Ja*/ *Nein*.", "Nutze /* ... */. Wähle Ja/ Nein."],
    ["**Java**-21-**(LTS)**, **Java**-21/**(LTS)** und *Ordner src/*/*(alt)*", "Java-21-(LTS), Java-21/(LTS) und Ordner src//(alt)"],
    ["**Java**-17-**Java**-21, **UTF**-8:**ISO**-8859-1", "Java-17-Java-21, UTF-8:ISO-8859-1"],
    ["Nach ISO-**8859**-1 kodiert", "Nach ISO-8859-1 kodiert"],
    ["(*Das ist **wichtig**.*, *und **das** auch.*)", "(Das ist wichtig., und das auch.)"],
    ["`random()` liefert [0, 1), nicht **(0, 1]** oder *]0; 1[*.", "random() liefert [0, 1), nicht (0, 1] oder ]0; 1[."],
    ["In [0, 1) gilt *P*redict und in (0, 1] *R*un.", "In [0, 1) gilt Predict und in (0, 1] Run."],
    ["»*z. B.*, *d. h.*« und ‚*z. B.*, *d. h.*‘", "»z. B., d. h.« und ‚z. B., d. h.‘"],
  ])("formats a passage that stands on its own, whatever surrounds it: %s", (source, expected) => {
    expect(inlineMarkdownToText(source)).toBe(expected);
  });

  it.each([
    "print(f(**a) + g(**b))",
    "f(*a, b) und t.*",
    "f(*a) und t.*",
    "print(*a, 2) und COUNT(*)",
    "SELECT * FROM a und SELECT t.*, u.* FROM t",
    "src/*.java und src/*.py",
    "*p und src/*.java",
    "/* siehe *a*/ dann",
    "x = *p + f'c* d'",
    "arr = *[1, Teil a)* + b]",
    "x²*y + z²*w",
    "x = (*a*n) und f(*args*n) und [*werte*n]",
    "int *p; import static java.util.*; SELECT a.x, t.*, u.x",
    "src/**/*.java und test/**/*.java",
    "SELECT kunde.*, auftrag.* FROM kunde",
    "a[i], b[j] und f(*a, b[0], c) sowie x[*n, 1)",
  ])("does not mistake the code %s for such a passage", (source) => {
    expect(parseInlineMarkdown(source)).toEqual([text(source)]);
  });

  it("formats bold text with code or quotes like plain bold text", () => {
    expect(inlineMarkdownToText("**>= 50 oder `x == 50`** und **Ordner `a` in src/**. „**>= 50**“ (**;**)")).toBe(
      ">= 50 oder x == 50 und Ordner a in src/. „>= 50“ (;)",
    );
    expect(inlineMarkdownToText("*>= 50* und *“Zitat”*")).toBe(">= 50 und “Zitat”");
    expect(inlineMarkdownToText("**f'** und **g'**, **f'(x)** und **g'(x)**, **(** und **)**")).toBe(
      "f' und g', f'(x) und g'(x), ( und )",
    );
  });

  it.each([
    ["Nutze ", ">= 50", " für bestanden."],
    ["Beende Zeilen mit ", ";", " und Listen nicht."],
    ["Das ", ",", "-Zeichen"],
    ["Ein ", "“Zitat”", "."],
    ["Öffne ", "(", " und schließe später."],
    ["Klammer ", "]", ""],
    ["Vergleiche ", "f'(x)", " mit x."],
    ["Wort ", "u'", ", dann weiter"],
    ["Ordner ", "src/", "."],
    ["Teile mit (", "/", ")"],
    ["Größe ", '5"', "!"],
  ])("reads a free-standing bold passage whatever it contains (%s**%s**%s)", (before, content, after) => {
    const once = [text(before), { type: "bold", children: [text(content)] }, ...(after === "" ? [] : [text(after)])];
    const source = `${before}**${content}**${after}`;
    expect(parseInlineMarkdown(source)).toEqual(once);
    expect(inlineMarkdownToText(`${source} | ${source} | *kursiv*`)).toBe(
      `${before}${content}${after} | ${before}${content}${after} | kursiv`,
    );
  });

  it("pairs the markers around intervals and after compounds with their own partner", () => {
    const bold = (value: string) => ({ type: "bold", children: [text(value)] });
    for (const [first, second] of [["[0, 1)", "(0, 1]"], ["]0; 1[", "[-1,5; ∞["]]) {
      expect(parseInlineMarkdown(`Vergleiche **${first}** und **${second}**.`)).toEqual([
        text("Vergleiche "), bold(first!), text(" und "), bold(second!), text("."),
      ]);
    }
    for (const second of [">= 50", "(LTS)", "Hinweis"]) {
      expect(parseInlineMarkdown(`**Java**-21:**${second}** gilt`)).toEqual([
        bold("Java"), text("-21:"), bold(second), text(" gilt"),
      ]);
    }
  });

  it("ignores apostrophes that are never closed and primes", () => {
    expect(inlineMarkdownToText("(z. B. *Rock 'n Roll*) und *f'(x)* und *g'(x)*, *u'* und *v'*")).toBe(
      "(z. B. Rock 'n Roll) und f'(x) und g'(x), u' und v'",
    );
  });

  it("nests bold and italic", () => {
    expect(inlineMarkdownToText("***a*** *b **c*** **P**redict *R*un")).toBe("a b c Predict Run");
    expect(inlineMarkdownToText("***a***b **2. Teil** Haus**auf**gabe")).toBe("ab 2. Teil Hausaufgabe");
  });

  it("never loses an operator between two operands, whatever surrounds it", () => {
    const operands = ["a", "wert", "2", "'-'", "`x`", "(b + 1)", "f(*args)", "liste[i]"];
    const operators = ["*", "**", " * ", " ** "];
    for (const left of operands) {
      for (const operator of operators) {
        for (const right of operands) {
          const code = `${left}${operator}${right}${operator}n`;
          const visible = code.replaceAll("`", "");
          for (const markers of ["", "*", "**", "***"]) {
            expect(inlineMarkdownToText(`${markers}${code}${markers}`)).toBe(visible);
            expect(
              inlineMarkdownToText(`${markers}Berechne ${code} jetzt${markers} mit **Fett** bei ${code}`),
            ).toBe(`Berechne ${visible} jetzt mit Fett bei ${visible}`);
          }
        }
      }
    }
  });

  it("formats words that are joined to other text", () => {
    expect(inlineMarkdownToText("**Klasse**n, **P**redict und **fett**")).toBe("Klassen, Predict und fett");
    expect(inlineMarkdownToText("Haus**tür** und **`int`**s")).toBe("Haustür und ints");
    expect(inlineMarkdownToText("**Java**-Programm, **Achtung:**Text und (**a**/**b**)")).toBe(
      "Java-Programm, Achtung:Text und (a/b)",
    );
    expect(inlineMarkdownToText('**5**mal, **iPadOS 17+**, "**C++**" und **`main`**`()`')).toBe(
      '5mal, iPadOS 17+, "C++" und main()',
    );
  });

  it("separates bold from directly following italic", () => {
    expect(parseInlineMarkdown("**Achtung:***Text*")).toEqual([
      { type: "bold", children: [text("Achtung:")] },
      { type: "italic", children: [text("Text")] },
    ]);
  });

  it("stays fast for many unmatched markers", () => {
    const source = "*a **b ".repeat(15_000);
    expect(inlineMarkdownToText(source)).toBe(source);
    const longPassage = 'Ein 5" Display (a) '.repeat(10_000);
    expect(inlineMarkdownToText(`*${longPassage}Ende*`)).toBe(`${longPassage}Ende`);
    for (const quote of ["\\\"", "\\'"]) {
      const escaped = `a ${quote} `.repeat(25_000);
      const start = performance.now();
      expect(inlineMarkdownToText(escaped)).toBe(escaped);
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });
});

describe("markdownToText", () => {
  it("drops the markers of every block and keeps code unchanged", () => {
    const source =
      "# Aufgabe\nBerechne `a * b` und `c * d` mit\n`liste[i](x)`.\n> **Hinweis:** Teste `COUNT(*)`.\n\n" +
      "2. Zwei\n   - a\n   - b\n3. Drei\n```python\nx = y * z\n```";
    expect(markdownToText(source)).toBe(
      "Aufgabe Berechne a * b und c * d mit liste[i](x). Hinweis: Teste COUNT(*). " +
        "2. Zwei a b 3. Drei x = y * z",
    );
  });
});
