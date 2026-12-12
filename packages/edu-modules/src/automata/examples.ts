import type { AutomatonDocument, WordTestCase } from "./engine.js";

export type AutomataPresetId = "even-ones-dfa" | "ends-with-ab-nfa" | "grammar-a-star-b-plus";

export interface AutomataPreset {
  readonly id: AutomataPresetId;
  readonly titleDe: string;
  readonly descriptionDe: string;
  readonly document: AutomatonDocument;
  readonly referenceDocument: AutomatonDocument;
  readonly sampleWord: string;
  readonly tests: readonly WordTestCase[];
}

const EVEN_ONES_DFA: AutomatonDocument = {
  schema: "oide.automata.v1",
  kind: "dfa",
  alphabet: ["0", "1"],
  states: [
    { id: "q0", label: "q0", x: 180, y: 180, isStart: true, isAccepting: true },
    { id: "q1", label: "q1", x: 420, y: 180, isStart: false, isAccepting: false },
  ],
  transitions: [
    { id: "t0", from: "q0", to: "q0", symbol: "0" },
    { id: "t1", from: "q0", to: "q1", symbol: "1" },
    { id: "t2", from: "q1", to: "q1", symbol: "0" },
    { id: "t3", from: "q1", to: "q0", symbol: "1" },
  ],
  grammarText: "S -> 0 S | 1 Q1 | ε\nQ1 -> 0 Q1 | 1 S\n",
  meta: { title: "Gerade Anzahl Einsen (DEA)" },
};

const ENDS_WITH_AB_NFA: AutomatonDocument = {
  schema: "oide.automata.v1",
  kind: "nfa",
  alphabet: ["a", "b"],
  states: [
    { id: "q0", label: "q0", x: 140, y: 180, isStart: true, isAccepting: false },
    { id: "q1", label: "q1", x: 320, y: 180, isStart: false, isAccepting: false },
    { id: "q2", label: "q2", x: 500, y: 180, isStart: false, isAccepting: true },
  ],
  transitions: [
    { id: "t0", from: "q0", to: "q0", symbol: "a" },
    { id: "t1", from: "q0", to: "q0", symbol: "b" },
    { id: "t2", from: "q0", to: "q1", symbol: "a" },
    { id: "t3", from: "q1", to: "q2", symbol: "b" },
  ],
  grammarText: "S -> a S | b S | a Q1\nQ1 -> b Q2\nQ2 -> ε\n",
  meta: { title: "Endet mit ab (NEA → DEA)" },
};

const A_STAR_B_PLUS_GRAMMAR = `# Reguläre Grammatik (Typ 3) für L = { a^n b^m | n >= 0, m >= 1 }
S -> a S | b B
B -> b B | ε
`;

const A_STAR_B_PLUS_NFA: AutomatonDocument = {
  schema: "oide.automata.v1",
  kind: "nfa",
  alphabet: ["a", "b"],
  states: [
    { id: "g0", label: "S", x: 180, y: 180, isStart: true, isAccepting: false },
    { id: "g1", label: "B", x: 420, y: 180, isStart: false, isAccepting: true },
  ],
  transitions: [
    { id: "gt0", from: "g0", to: "g0", symbol: "a" },
    { id: "gt1", from: "g0", to: "g1", symbol: "b" },
    { id: "gt2", from: "g1", to: "g1", symbol: "b" },
  ],
  grammarText: A_STAR_B_PLUS_GRAMMAR,
  meta: { title: "Reguläre Grammatik a*b+ (Typ 3)" },
};

/**
 * Three Q1/Q2 NRW Abitur starter presets for the Automata & Regular Grammar workbench.
 */
export const AUTOMATA_PRESETS: readonly AutomataPreset[] = [
  {
    id: "even-ones-dfa",
    titleDe: "Gerade Anzahl Einsen (DEA)",
    descriptionDe: "Akzeptiert alle Binärwörter über {0, 1} mit einer geraden Anzahl von Einsen (inkl. ε).",
    document: EVEN_ONES_DFA,
    referenceDocument: EVEN_ONES_DFA,
    sampleWord: "101101",
    tests: [
      { word: "", expected: true },
      { word: "0", expected: true },
      { word: "1", expected: false },
      { word: "11", expected: true },
      { word: "1010", expected: true },
      { word: "111", expected: false },
      { word: "0101010", expected: false, hidden: true },
    ],
  },
  {
    id: "ends-with-ab-nfa",
    titleDe: "Endet mit ab (NEA → DEA)",
    descriptionDe: "3-Zustands-NEA über {a, b} zur Demonstration von Nichtdeterminismus, Potenzmengenkonstruktion und Hopcroft-Minimierung.",
    document: ENDS_WITH_AB_NFA,
    referenceDocument: ENDS_WITH_AB_NFA,
    sampleWord: "baab",
    tests: [
      { word: "", expected: false },
      { word: "ab", expected: true },
      { word: "aab", expected: true },
      { word: "bab", expected: true },
      { word: "aba", expected: false },
      { word: "bb", expected: false },
      { word: "aaabab", expected: true, hidden: true },
    ],
  },
  {
    id: "grammar-a-star-b-plus",
    titleDe: "Reguläre Grammatik a*b+ (Typ 3)",
    descriptionDe: "Rechtslineare Grammatik für a*b+ – bereit für die 1-Klick-Umwandlung Grammatik → NEA → DEA.",
    document: A_STAR_B_PLUS_NFA,
    referenceDocument: A_STAR_B_PLUS_NFA,
    sampleWord: "aabbb",
    tests: [
      { word: "", expected: false },
      { word: "b", expected: true },
      { word: "ab", expected: true },
      { word: "aabbb", expected: true },
      { word: "a", expected: false },
      { word: "ba", expected: false },
      { word: "aaab", expected: true, hidden: true },
    ],
  },
];

export function getAutomataPreset(id: AutomataPresetId): AutomataPreset {
  return AUTOMATA_PRESETS.find((p) => p.id === id) ?? AUTOMATA_PRESETS[0]!;
}
