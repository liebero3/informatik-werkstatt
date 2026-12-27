import { describe, expect, it } from "vitest";
import {
  extractTaskSteps,
  findTaskStepById,
  getAdjacentTaskStep,
  stripInlineMarkdown,
} from "./task-steps.js";

describe("task-steps extraction (#119)", () => {
  it("extracts headings, numbered items, lettered sub-tasks, and paragraphs deterministically", () => {
    const markdown = [
      "# Projekt: Sortierverfahren",
      "",
      "Implementiere die folgenden Schritte in `Main.java`.",
      "",
      "### Teil A: Eingabe",
      "1. Lies ein Array aus **ganzen Zahlen** ein.",
      "a) Prüfe, ob das Array leer ist.",
      "b) Gib bei leerem Array `0` zurück.",
      "",
      "```java",
      "// 1. Code inside fences must not become a step",
      "int x = 42;",
      "```",
      "",
      "### Teil B: Ausgabe",
      "- Gib das Ergebnis mit [System.out](https://example.org) aus.",
    ].join("\n");

    const steps = extractTaskSteps(markdown);
    expect(steps.map((s) => ({ id: s.id, kind: s.kind, label: s.label, line: s.lineNumber }))).toEqual([
      { id: "step-1", kind: "paragraph", label: "Schritt 1", line: 3 },
      { id: "step-2", kind: "heading", label: "Teil A: Eingabe", line: 5 },
      { id: "step-3", kind: "numbered", label: "1.", line: 6 },
      { id: "step-4", kind: "lettered", label: "a)", line: 7 },
      { id: "step-5", kind: "lettered", label: "b)", line: 8 },
      { id: "step-6", kind: "heading", label: "Teil B: Ausgabe", line: 15 },
      { id: "step-7", kind: "bullet", label: "Schritt 7", line: 16 },
    ]);

    expect(steps[0]?.text).toBe("Implementiere die folgenden Schritte in Main.java.");
    expect(steps[2]?.text).toBe("Lies ein Array aus ganzen Zahlen ein.");
    expect(steps[6]?.text).toBe("Gib das Ergebnis mit System.out aus.");
  });

  it("returns empty list for blank markdown and keeps top-level heading if it is the only content", () => {
    expect(extractTaskSteps("   \n\t\n")).toEqual([]);

    const single = extractTaskSteps("# Nur eine Überschrift");
    expect(single).toHaveLength(1);
    expect(single[0]?.text).toBe("Nur eine Überschrift");
    expect(single[0]?.kind).toBe("heading");
  });

  it("strips inline markdown cleanly without regex backtracking", () => {
    expect(stripInlineMarkdown("Nutze `for` und **Arrays** mit [Doku](https://example.test)")).toBe(
      "Nutze for und Arrays mit Doku",
    );
  });

  it.each([
    ["Rufe `draw_petal(95)` auf und berechne `a * b`.", "Rufe draw_petal(95) auf und berechne a * b."],
    ["`__init__(self, *args)`", "__init__(self, *args)"],
    ["`COUNT(*)` statt **`SELECT * FROM users`**", "COUNT(*) statt SELECT * FROM users"],
    ["`liste[i](x)` und 2 ** 3", "liste[i](x) und 2 ** 3"],
    ["draw_petal und a * b ohne Backticks", "draw_petal und a * b ohne Backticks"],
  ])("keeps code unchanged in %s", (source, expected) => {
    expect(stripInlineMarkdown(source)).toBe(expected);
    expect(extractTaskSteps(`1. ${source}`)[0]?.text).toBe(expected);
  });

  it("joins indented wrapped lines with their list item", () => {
    const steps = extractTaskSteps("1. Schreibe **eine\n   Methode**.\nHinweis\n- a\n  b\n\n> Zitat\n> weiter\n>= 5");
    expect(steps.map((s) => [s.kind, s.text, s.lineNumber])).toEqual([
      ["numbered", "Schreibe eine Methode.", 1],
      ["paragraph", "Hinweis", 3],
      ["bullet", "a b", 4],
      ["paragraph", "Zitat weiter", 7],
      ["paragraph", ">= 5", 9],
    ]);
  });

  it("joins wrapped lines of sub-tasks at the same indentation, as the task text does", () => {
    const steps = extractTaskSteps("2. Zwei\n   a) erster\n   Teil\n   b) zweiter\nHinweis\n\n1) Eins\nweiter");
    expect(steps.map((s) => [s.label, s.text])).toEqual([
      ["2.", "Zwei"],
      ["a)", "erster Teil"],
      ["b)", "zweiter"],
      ["Schritt 4", "Hinweis"],
      ["1)", "Eins weiter"],
    ]);
  });

  it("reads lists and code inside quotes like the task text does", () => {
    const texts = (...lines: string[]) =>
      extractTaskSteps(lines.join("\n")).map((s) => [s.kind, s.text]);
    expect(texts("a) Prüfe `x >= 0`.", "> **Hinweis:** Randfall 0", "b) Weiter")).toEqual([
      ["lettered", "Prüfe x >= 0."],
      ["paragraph", "Hinweis: Randfall 0"],
      ["lettered", "Weiter"],
    ]);
    expect(texts("> **Hinweis:**", "> - Punkt 1", ">   mehr", "> > - Punkt 2")).toEqual([
      ["paragraph", "Hinweis:"],
      ["bullet", "Punkt 1 mehr"],
      ["bullet", "Punkt 2"],
    ]);
    expect(texts("> ```python", "> x = 1", "> ```", "> Danach", "> ```", "> y = 2", "Ende")).toEqual([
      ["paragraph", "Danach"],
      ["paragraph", "Ende"],
    ]);
    expect(texts("> ```python", "> > ```", "> x = 1", "> ```", "> Danach")).toEqual([
      ["paragraph", "Danach"],
    ]);
    expect(texts("```", "> kein Zitat", "```", "Ende")).toEqual([["paragraph", "Ende"]]);
    expect(() => extractTaskSteps("> ".repeat(50_000))).not.toThrow();
  });

  it("keeps the steps after a code fence that opens on the marker line", () => {
    const steps = extractTaskSteps("1. ```python\n   x = 1\n   ```\n2. Zweite\n- ```\n  y\n  ```\n3. Dritte");
    expect(steps.map((s) => [s.label, s.text])).toEqual([
      ["2.", "Zweite"],
      ["3.", "Dritte"],
    ]);
  });

  it("drops quote and sub-list markers on the marker line, as the task text does", () => {
    const steps = extractTaskSteps("1. > Zitat\n2. - A\n   - B\n- > C\n1) - 5 Grad\n4. >= 5");
    expect(steps.map((s) => s.text)).toEqual(["Zitat", "A", "B", "C", "- 5 Grad", ">= 5"]);
  });

  it("reads blocks on the marker line and other fences like the task text does", () => {
    const steps = (...lines: string[]) => extractTaskSteps(lines.join("\n")).map((s) => [s.label, s.text, s.lineNumber]);
    expect(steps("1. > ```python", "   > x = 1", "   > ```", "   > Weiter", "2. Zwei")).toEqual([
      ["Schritt 1", "Weiter", 4],
      ["2.", "Zwei", 5],
    ]);
    expect(steps("1. > **Zeile 1", "   > Zeile 2**", "2. 1. Unterpunkt", "3. # Titel")).toEqual([
      ["1.", "Zeile 1 Zeile 2", 1],
      ["2. 1.", "Unterpunkt", 3],
      ["3.", "Titel", 4],
    ]);
    expect(steps("```python", "~~~x", "```", "1. Danach")).toEqual([["1.", "Danach", 4]]);
    expect(steps('```python title="a.py"', "# x", "```", "1. Danach")).toEqual([["1.", "Danach", 4]]);
    expect(steps("``` python", "# x", "```", "1. Danach")).toEqual([["1.", "Danach", 4]]);
  });

  it("keeps the number of an item whose text starts with a sub-task marker", () => {
    const steps = extractTaskSteps("1. a) erster\n   b) zweiter\n- 1) Punkt");
    expect(steps.map((s) => [s.label, s.text])).toEqual([
      ["1.", "a) erster"],
      ["b)", "zweiter"],
      ["Schritt 3", "1) Punkt"],
    ]);
  });

  it("numbers steps like the task text when every item starts with 1.", () => {
    expect(extractTaskSteps("1. a\n1. b\n\n5. c\n5. d").map((s) => s.label)).toEqual(["1.", "2.", "5.", "6."]);
  });

  it("skips horizontal rules", () => {
    for (const rule of ["---", "- - -", "* * *", "***", "_ _ _"]) {
      const steps = extractTaskSteps(`1. Eins\n\n${rule}\n\n2. Zwei\nText\n${rule}\nEnde`);
      expect(steps.map((s) => [s.text, s.lineNumber])).toEqual([["Eins", 1], ["Zwei", 5], ["Text", 6], ["Ende", 8]]);
    }
  });

  it("skips horizontal rules between bullet points", () => {
    for (const rule of ["- - -", "* * *", "- - - -"]) {
      expect(extractTaskSteps(`- Punkt 1\n\n${rule}\n\n- Punkt 2`).map((s) => s.text)).toEqual(["Punkt 1", "Punkt 2"]);
    }
  });

  it("separates a small heading from the text directly below it", () => {
    const steps = extractTaskSteps("#### Teil A\nLies die Zahlen\nein.\n##### Teil B\na) erster");
    expect(steps.map((s) => [s.kind, s.text, s.lineNumber])).toEqual([
      ["heading", "Teil A", 1],
      ["paragraph", "Lies die Zahlen ein.", 2],
      ["heading", "Teil B", 4],
      ["lettered", "erster", 5],
    ]);
  });

  it("navigates adjacent steps safely and finds steps by id", () => {
    const steps = extractTaskSteps("1. Erster Schritt\n2. Zweiter Schritt\n3. Dritter Schritt");
    expect(findTaskStepById(steps, "step-2")?.text).toBe("Zweiter Schritt");
    expect(findTaskStepById(steps, "missing")).toBeNull();
    expect(findTaskStepById(steps, null)).toBeNull();

    expect(getAdjacentTaskStep(steps, "step-1", "prev")).toBeNull();
    expect(getAdjacentTaskStep(steps, "step-1", "next")?.id).toBe("step-2");
    expect(getAdjacentTaskStep(steps, "step-2", "prev")?.id).toBe("step-1");
    expect(getAdjacentTaskStep(steps, "step-3", "next")).toBeNull();
    expect(getAdjacentTaskStep(steps, null, "next")?.id).toBe("step-1");
  });
});
