import { describe, expect, it } from "vitest";
import {
  filterCommandPaletteItems,
  groupCommandPaletteItems,
  normalizePaletteText,
  scoreCommandMatch,
  type CommandPaletteItem,
} from "./CommandPalette.js";
import { getDefaultShortcuts } from "./ShortcutHelpModal.js";

function makeCmd(
  id: string,
  labelDe: string,
  overrides: Partial<CommandPaletteItem> = {},
): CommandPaletteItem {
  return {
    id,
    labelDe,
    group: "action",
    onSelect: () => {},
    ...overrides,
  };
}

describe("CommandPalette fuzzy search & exam-mode filtering (#67)", () => {
  const sampleItems: readonly CommandPaletteItem[] = [
    makeCmd("run", "Programm ausführen", {
      group: "action",
      keywords: ["run", "start", "execute"],
      shortcut: "Strg+Enter",
    }),
    makeCmd("theme-dark", "Farbschema: Dunkel", {
      group: "setting",
      keywords: ["dark", "theme", "schriftgroesse"],
    }),
    makeCmd("mod-java", "Java-Werkstatt öffnen", {
      group: "module",
      keywords: ["java", "oop"],
      hideInExam: true,
    }),
    makeCmd("ex-bubblesort", "Beispiel: Bubblesort", {
      group: "example",
      descriptionDe: "Sortieralgorithmus in Java",
      hideInExam: true,
    }),
    makeCmd("glossary-loop", "Schleife (Glossar)", {
      group: "glossary",
      keywords: ["for", "while", "iteration"],
    }),
  ];

  it("normalizes German umlauts, eszett, epsilon, and caps query length without regex backtracking", () => {
    expect(normalizePaletteText("Ausführen & Größe")).toBe("ausfuehren & groesse");
    expect(normalizePaletteText("Öffnen Übung ε")).toBe("oeffnen uebung epsilon");
    expect(normalizePaletteText("a".repeat(500)).length).toBe(200);
  });

  it("matches German umlaut ASCII fallbacks and English keywords", () => {
    const resUmlaut = filterCommandPaletteItems(sampleItems, "ausfuehren");
    expect(resUmlaut[0]?.id).toBe("run");

    const resEnglish = filterCommandPaletteItems(sampleItems, "execute");
    expect(resEnglish[0]?.id).toBe("run");

    const resFuzzy = filterCommandPaletteItems(sampleItems, "jwk");
    expect(resFuzzy.some((item) => item.id === "mod-java")).toBe(true);
  });

  it("ranks exact and prefix matches above loose subsequence matches", () => {
    const items = [
      makeCmd("subseq", "Mein Titel testen"),
      makeCmd("prefix", "Mitte anzeigen"),
      makeCmd("exact", "Mitte"),
    ];
    const ranked = filterCommandPaletteItems(items, "Mitte");
    expect(ranked.map((i) => i.id)).toEqual(["exact", "prefix", "subseq"]);
    expect(scoreCommandMatch("Mitte", items[2]!)).toBeGreaterThan(
      scoreCommandMatch("Mitte", items[1]!),
    );
    expect(scoreCommandMatch("Mitte", items[1]!)).toBeGreaterThan(
      scoreCommandMatch("Mitte", items[0]!),
    );
  });

  it("hides exam-disallowed commands when examMode is true", () => {
    const inExam = filterCommandPaletteItems(sampleItems, "", { examMode: true });
    expect(inExam.map((i) => i.id)).toEqual(["run", "theme-dark", "glossary-loop"]);

    const searchingExampleInExam = filterCommandPaletteItems(sampleItems, "Bubblesort", {
      examMode: true,
    });
    expect(searchingExampleInExam).toEqual([]);
  });

  it("places RAM-only recent command IDs first when query is empty", () => {
    const ordered = filterCommandPaletteItems(sampleItems, "", {
      recentIds: ["glossary-loop", "theme-dark"],
    });
    expect(ordered.slice(0, 2).map((i) => i.id)).toEqual(["glossary-loop", "theme-dark"]);
  });

  it("assigns sequential flatIndex in strict grouped visual render order even when MRU/fuzzy mixes groups", () => {
    const interleaved: readonly CommandPaletteItem[] = [
      makeCmd("a1", "Ausführen", { group: "action" }),
      makeCmd("m1", "Java", { group: "module" }),
      makeCmd("a2", "Prüfen", { group: "action" }),
      makeCmd("s1", "Dunkel", { group: "setting" }),
      makeCmd("m2", "Python", { group: "module" }),
    ];

    const { sections, orderedItems } = groupCommandPaletteItems(interleaved);
    expect(sections.map((s) => s.group)).toEqual(["action", "module", "setting"]);
    expect(orderedItems.map((i) => i.id)).toEqual(["a1", "a2", "m1", "m2", "s1"]);

    const flatEntries = sections.flatMap((s) => s.entries);
    expect(flatEntries.map((e) => [e.item.id, e.flatIndex])).toEqual([
      ["a1", 0],
      ["a2", 1],
      ["m1", 2],
      ["m2", 3],
      ["s1", 4],
    ]);
  });

  it("supports dedicated file, task, and command categories with accurate German section labels (#120)", () => {
    const items: readonly CommandPaletteItem[] = [
      makeCmd("file-main", "Main.java", { group: "file", descriptionDe: "Projektdatei öffnen" }),
      makeCmd("task-sort", "Aufgabe 2: Sortieren", { group: "task", descriptionDe: "Teilaufgabe" }),
      makeCmd("cmd-search", "Im Projekt suchen", { group: "action", shortcut: "Strg+Umschalt+F" }),
    ];
    const { sections } = groupCommandPaletteItems(items);
    expect(sections.map((s) => ({ group: s.group, labelDe: s.labelDe }))).toEqual([
      { group: "file", labelDe: "Dateien" },
      { group: "task", labelDe: "Aufgaben" },
      { group: "action", labelDe: "Befehle" },
    ]);

    const fileMatch = filterCommandPaletteItems(items, "main.ja");
    expect(fileMatch[0]?.id).toBe("file-main");
  });
});

describe("ShortcutHelpModal defaults (#67)", () => {
  it("returns platform-appropriate German shortcut labels for Windows/Linux and Apple", () => {
    const winShortcuts = getDefaultShortcuts(false);
    const macShortcuts = getDefaultShortcuts(true);

    expect(winShortcuts.find((s) => s.id === "run")?.keys).toEqual(["Strg", "Enter"]);
    expect(winShortcuts.find((s) => s.id === "command-palette")?.keys).toEqual(["Strg", "K"]);
    expect(winShortcuts.find((s) => s.id === "escape-tab")?.keys).toEqual(["Esc", "→", "Tab"]);

    expect(macShortcuts.find((s) => s.id === "run")?.keys).toEqual(["⌘", "↵"]);
    expect(macShortcuts.find((s) => s.id === "command-palette")?.keys).toEqual(["⌘", "K"]);
    expect(macShortcuts.find((s) => s.id === "redo")?.keys).toEqual(["⌘", "⇧", "Z"]);
  });
});
