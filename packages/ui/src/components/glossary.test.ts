import { describe, expect, it } from "vitest";
import {
  GLOSSARY_CATEGORIES,
  INFORMATIK_GLOSSARY_DE,
  searchGlossaryEntries,
} from "./glossary-data.js";

describe("Offline DaZ-Informatik-Glossar", () => {
  it("contains at least 45 unique entries covering all 6 categories and all 3 grade levels", () => {
    expect(INFORMATIK_GLOSSARY_DE.length).toBeGreaterThanOrEqual(45);

    const uniqueIds = new Set(INFORMATIK_GLOSSARY_DE.map((e) => e.id));
    expect(uniqueIds.size).toBe(INFORMATIK_GLOSSARY_DE.length);

    const coveredCategories = new Set(
      INFORMATIK_GLOSSARY_DE.map((e) => e.category),
    );
    for (const cat of GLOSSARY_CATEGORIES) {
      expect(coveredCategories.has(cat)).toBe(true);
    }

    const coveredLevels = new Set(INFORMATIK_GLOSSARY_DE.map((e) => e.level));
    expect(coveredLevels.has("kl6")).toBe(true);
    expect(coveredLevels.has("diffkurs")).toBe(true);
    expect(coveredLevels.has("sek2")).toBe(true);

    for (const entry of INFORMATIK_GLOSSARY_DE) {
      expect(entry.term.trim().length).toBeGreaterThan(0);
      expect(entry.shortDe.trim().length).toBeGreaterThan(15);
    }
  });

  it("filters case-insensitively across term, aliases, and shortDe with umlaut support", () => {
    const queueMatches = searchGlossaryEntries("FIFO");
    expect(queueMatches.some((e) => e.id === "schlange-queue")).toBe(true);

    const umlautAsciiMatches = searchGlossaryEntries("Binaerbaum");
    expect(umlautAsciiMatches.some((e) => e.id === "binaerbaum")).toBe(true);

    const umlautNativeMatches = searchGlossaryEntries("Binärbaum");
    expect(umlautNativeMatches.some((e) => e.id === "binaerbaum")).toBe(true);

    const epsilonMatches = searchGlossaryEntries("epsilon");
    expect(epsilonMatches.some((e) => e.id === "epsilon-uebergang")).toBe(true);

    const sqlOnly = searchGlossaryEntries("JOIN", "sql");
    expect(sqlOnly.length).toBeGreaterThanOrEqual(1);
    expect(sqlOnly.every((e) => e.category === "sql")).toBe(true);

    const wrongCategory = searchGlossaryEntries("JOIN", "automaten");
    expect(wrongCategory.length).toBe(0);
  });

  it("defines regular grammars as right-linear, not as a mix of left- and right-linear rules", () => {
    const entry = INFORMATIK_GLOSSARY_DE.find((e) => e.id === "regulaere-grammatik");
    // "At most one terminal and one nonterminal" alone would allow S → aA | ε, A → Sb (aⁿbⁿ).
    expect(entry?.shortDe).toContain("A → aB, A → a oder A → ε");
  });

  it("returns all entries (or category subset) on empty query and is immune to ReDoS on long inputs", () => {
    expect(searchGlossaryEntries("   ").length).toBe(
      INFORMATIK_GLOSSARY_DE.length,
    );
    const automatenOnly = searchGlossaryEntries("", "automaten");
    expect(automatenOnly.length).toBeGreaterThanOrEqual(5);
    expect(automatenOnly.every((e) => e.category === "automaten")).toBe(true);

    // Pathological ReDoS-style input must complete instantaneously in linear time
    const evilInput = `${"a".repeat(25_000)}(a+)+$`;
    const t0 = performance.now();
    const res = searchGlossaryEntries(evilInput);
    const elapsedMs = performance.now() - t0;
    expect(res).toEqual([]);
    expect(elapsedMs).toBeLessThan(200);
  });
});
