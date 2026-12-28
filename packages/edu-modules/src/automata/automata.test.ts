import { describe, expect, it } from "vitest";
import {
  EPSILON,
  MAX_ALPHABET_SIZE,
  MAX_GRAMMAR_RULES,
  MAX_INPUT_STATES,
  MAX_TRANSITIONS,
  MAX_WORD_LENGTH,
  checkEquivalence,
  evaluateWordTests,
  findSizeLimitError,
  hasAutomatonOptOut,
  minimizeDfa,
  nfaToDfa,
  openAutomatonDocument,
  parseAutomatonDocument,
  serializeAutomatonDocument,
  setAutomatonOptOut,
  simulateWord,
  validateAutomatonDocument,
  type AutomatonDocument,
} from "./engine.js";
import {
  GrammarStateLimitError,
  automatonToGrammar,
  grammarToNfa,
  parseRegularGrammar,
} from "./grammar.js";
import { AUTOMATA_PRESETS, getAutomataPreset } from "./examples.js";
import { EMPTY_AUTOMATON, completeBlankDocument, setModuleOptOut } from "../meta/index.js";

/**
 * Helper: constructs the classic n-th-from-last '1' NFA over {0, 1}.
 * Has n + 1 states, whose minimal equivalent DFA requires 2^n states.
 */
function buildNthFromLastOneNfa(n: number): AutomatonDocument {
  const states = Array.from({ length: n + 1 }, (_, i) => ({
    id: `q${i}`,
    label: `q${i}`,
    x: i * 80,
    y: 120,
    isStart: i === 0,
    isAccepting: i === n,
  }));

  const transitions = [
    { id: "loop0", from: "q0", to: "q0", symbol: "0" },
    { id: "loop1", from: "q0", to: "q0", symbol: "1" },
    { id: "trigger", from: "q0", to: "q1", symbol: "1" },
  ];

  for (let i = 1; i < n; i++) {
    transitions.push({ id: `s${i}_0`, from: `q${i}`, to: `q${i + 1}`, symbol: "0" });
    transitions.push({ id: `s${i}_1`, from: `q${i}`, to: `q${i + 1}`, symbol: "1" });
  }

  return {
    schema: "oide.automata.v1",
    kind: "nfa",
    alphabet: ["0", "1"],
    states,
    transitions,
  };
}

describe("Automata Document Parsing, Opt-Out & Validation", () => {
  it("parses, normalizes epsilon symbols, and round-trips Beamer opt-out", () => {
    const raw = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["a", "b"],
      states: [
        { id: "q0", label: "q0", x: 100, y: 100, isStart: true, isAccepting: false },
        { id: "q1", label: "q1", x: 250, y: 100, isStart: false, isAccepting: true },
      ],
      transitions: [{ id: "t0", from: "q0", to: "q1", symbol: "ε" }],
    });

    const parsed = parseAutomatonDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.transitions[0]?.symbol).toBe(EPSILON);
    expect(hasAutomatonOptOut(raw)).toBe(false);

    const optedOut = setAutomatonOptOut(raw, true);
    expect(hasAutomatonOptOut(optedOut)).toBe(true);
    expect(hasAutomatonOptOut(setAutomatonOptOut(optedOut, false))).toBe(false);
  });

  it.each(["", "  \n", "{}\n", " { } ", completeBlankDocument("automata", "")])(
    "opens a new task (%j) as an empty automaton",
    (source) => {
      expect(openAutomatonDocument(source)).toEqual({ ok: true, doc: EMPTY_AUTOMATON });
    },
  );

  it("keeps the beamer opt-out of a blank file", () => {
    for (const source of [setModuleOptOut("automata", "{}\n", true), setAutomatonOptOut("{}", true)]) {
      expect(openAutomatonDocument(source)).toEqual({
        ok: true,
        doc: { ...EMPTY_AUTOMATON, meta: { showcaseOptOut: true } },
      });
      expect(hasAutomatonOptOut(source)).toBe(true);
    }
  });

  it("neither opens unreadable files as an example nor overwrites them", () => {
    const wrongKind = JSON.stringify({ ...getAutomataPreset("ends-with-ab-nfa").document, kind: "nea" });
    for (const source of [wrongKind, wrongKind.slice(0, 80), "Notizen", '{"states":[]}', "[]"]) {
      const opened = openAutomatonDocument(source);
      expect(opened, source).toMatchObject({ ok: false, fallback: { states: [] } });
      expect(setAutomatonOptOut(source, true)).toBe(source);
    }
  });

  it("names every size limit that keeps a saved automaton from being opened again", () => {
    const base = getAutomataPreset("even-ones-dfa").document;
    const fill = <T,>(length: number, item: (i: number) => T) => Array.from({ length }, (_, i) => item(i));
    const sized = (states: number, transitions: number, alphabet: number): AutomatonDocument => ({
      ...base,
      states: fill(states, (i) => ({ ...base.states[0]!, id: `q${i}`, isStart: i === 0 })),
      transitions: fill(transitions, (i) => ({ ...base.transitions[0]!, id: `t${i}` })),
      alphabet: fill(alphabet, (i) => String.fromCodePoint(0x4e00 + i)),
    });
    for (const [doc, message] of [
      [sized(MAX_INPUT_STATES, MAX_TRANSITIONS, MAX_ALPHABET_SIZE), null],
      [sized(MAX_INPUT_STATES + 1, 1, 1), "Zu viele Zustände (65 > 64)."],
      [sized(1, MAX_TRANSITIONS + 1, 1), "Zu viele Übergänge (1025 > 1024)."],
      [sized(1, 1, MAX_ALPHABET_SIZE + 1), "Zu viele Alphabetsymbole (65 > 64)."],
    ] as const) {
      expect(findSizeLimitError(doc)).toBe(message);
      expect(openAutomatonDocument(serializeAutomatonDocument(doc)).ok).toBe(message === null);
    }
  });

  it("reports TargetRefV1-anchored diagnostics for invalid DFA constructs", () => {
    const brokenDfa: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["0", "1"],
      states: [
        { id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "q1", label: "q1", x: 100, y: 0, isStart: true, isAccepting: true },
      ],
      transitions: [
        { id: "t0", from: "q0", to: "q1", symbol: "0" },
        { id: "t1", from: "q0", to: "q0", symbol: "0" }, // nondeterministic
        { id: "t2", from: "q0", to: "q1", symbol: EPSILON }, // epsilon in DFA
        { id: "t3", from: "q1", to: "q99", symbol: "2" }, // unknown target + outside alphabet
      ],
    };

    const diags = validateAutomatonDocument(brokenDfa, "test.json");
    const codes = new Set(diags.map((d) => d.code));
    expect(codes.has("dfa_multiple_start_states")).toBe(true);
    expect(codes.has("dfa_nondeterministic")).toBe(true);
    expect(codes.has("dfa_epsilon_transition")).toBe(true);
    expect(codes.has("unknown_target_state")).toBe(true);
    expect(codes.has("symbol_outside_alphabet")).toBe(true);
    expect(codes.has("dfa_missing_transition")).toBe(true);

    const nondetDiag = diags.find((d) => d.code === "dfa_nondeterministic");
    expect(nondetDiag?.targetRef).toEqual({
      kind: "automaton_element",
      filePath: "test.json",
      elementKind: "transition",
      elementId: "t1",
      excerpt: "q0 --0--> q0",
    });
  });
});

describe("Word Simulation (DFA, NFA, ε-NFA & ε-Cycles)", () => {
  it("simulates DFA step-by-step with accurate active states and traversed edges", () => {
    const preset = getAutomataPreset("even-ones-dfa");
    const trace = simulateWord(preset.document, "101");
    expect(trace.accepted).toBe(true);
    expect(trace.steps).toHaveLength(4);
    expect(trace.steps[0]?.activeStateIds).toEqual(["q0"]);
    expect(trace.steps[1]?.activeStateIds).toEqual(["q1"]);
    expect(trace.steps[2]?.activeStateIds).toEqual(["q1"]);
    expect(trace.steps[3]?.activeStateIds).toEqual(["q0"]);
    expect(trace.steps[3]?.isAcceptingNow).toBe(true);
  });

  it("terminates cleanly on ε-cycles without infinite recursion", () => {
    const cyclicEpsilonNfa: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["a"],
      states: [
        { id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "q1", label: "q1", x: 100, y: 0, isStart: false, isAccepting: false },
        { id: "q2", label: "q2", x: 200, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [
        { id: "e0", from: "q0", to: "q1", symbol: EPSILON },
        { id: "e1", from: "q1", to: "q0", symbol: EPSILON }, // cycle!
        { id: "e2", from: "q1", to: "q1", symbol: EPSILON }, // self ε-loop!
        { id: "t0", from: "q1", to: "q2", symbol: "a" },
      ],
    };

    const traceA = simulateWord(cyclicEpsilonNfa, "a");
    expect(traceA.error).toBeUndefined();
    expect(traceA.accepted).toBe(true);
    expect(traceA.steps[0]?.activeStateIds).toEqual(["q0", "q1"]);

    const traceEps = simulateWord(cyclicEpsilonNfa, "");
    expect(traceEps.error).toBeUndefined();
    expect(traceEps.accepted).toBe(false);
  });

  it("rejects words exceeding MAX_WORD_LENGTH cleanly", () => {
    const preset = getAutomataPreset("even-ones-dfa");
    const longWord = "1".repeat(MAX_WORD_LENGTH + 1);
    const trace = simulateWord(preset.document, longWord);
    expect(trace.accepted).toBe(false);
    expect(trace.truncated).toBe(true);
    expect(trace.error).toBe("word_length_exceeded");
  });

  it("redacts failing hidden test words in evaluateWordTests", () => {
    const preset = getAutomataPreset("even-ones-dfa");
    const secretWord = "1010101";
    const report = evaluateWordTests(preset.document, [
      { word: "11", expected: true },
      { word: secretWord, expected: true, hidden: true }, // will fail (4 ones -> true? Wait: 4 ones is even -> true! Use 3 ones)
      { word: "11100", expected: true, hidden: true }, // fails (3 ones -> rejected, expected true)
    ]);

    expect(report.total).toBe(3);
    expect(report.passed).toBe(2);
    expect(report.allPassed).toBe(false);

    const hiddenFail = report.results[2]!;
    expect(hiddenFail.hidden).toBe(true);
    expect(hiddenFail.passed).toBe(false);
    expect(hiddenFail.word).toBeNull();
    expect(hiddenFail.expected).toBeNull();
    expect(hiddenFail.actual).toBeNull();
    expect(hiddenFail.messageDe).not.toContain("11100");
    expect(hiddenFail.messageDe).toContain("ausgeblendet");

    const hiddenPass = report.results[1]!;
    expect(hiddenPass.hidden).toBe(true);
    expect(hiddenPass.passed).toBe(true);
    expect(hiddenPass.word).toBeNull();
    expect(hiddenPass.expected).toBeNull();
    expect(hiddenPass.actual).toBeNull();
  });
});

describe("Powerset Construction (nfaToDfa) & Exponential Blowup DoS Guard", () => {
  it("converts 'ends with ab' NFA into an equivalent complete DFA", () => {
    const nfa = getAutomataPreset("ends-with-ab-nfa").document;
    const res = nfaToDfa(nfa);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.dfa.kind).toBe("dfa");
    expect(validateAutomatonDocument(res.dfa).filter((d) => d.severity === "error")).toEqual([]);

    const eq = checkEquivalence(res.dfa, nfa);
    expect(eq.equivalent).toBe(true);
  });

  it("converts ε-NFA for (a|b)*abb into an equivalent DFA", () => {
    const epsNfa: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["a", "b"],
      states: [
        { id: "s0", label: "s0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "s1", label: "s1", x: 100, y: 0, isStart: false, isAccepting: false },
        { id: "s2", label: "s2", x: 200, y: 0, isStart: false, isAccepting: false },
        { id: "s3", label: "s3", x: 300, y: 0, isStart: false, isAccepting: false },
        { id: "s4", label: "s4", x: 400, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [
        { id: "t0", from: "s0", to: "s0", symbol: "a" },
        { id: "t1", from: "s0", to: "s0", symbol: "b" },
        { id: "t2", from: "s0", to: "s1", symbol: EPSILON },
        { id: "t3", from: "s1", to: "s2", symbol: "a" },
        { id: "t4", from: "s2", to: "s3", symbol: "b" },
        { id: "t5", from: "s3", to: "s4", symbol: "b" },
      ],
    };

    const res = nfaToDfa(epsNfa);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(simulateWord(res.dfa, "abb").accepted).toBe(true);
    expect(simulateWord(res.dfa, "aabb").accepted).toBe(true);
    expect(simulateWord(res.dfa, "ab").accepted).toBe(false);
    expect(checkEquivalence(res.dfa, epsNfa).equivalent).toBe(true);
  });

  it("halts exponential NFA blowup (12th-from-last '1') in < 50 ms with state_limit_exceeded", () => {
    const blowupNfa = buildNthFromLastOneNfa(12);
    const startMs = performance.now();
    const res = nfaToDfa(blowupNfa, { maxStates: 64 });
    const elapsedMs = performance.now() - startMs;

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe("state_limit_exceeded");
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe("Hopcroft DFA Minimization (minimizeDfa)", () => {
  it("merges equivalent states, removes unreachable states, and preserves language", () => {
    // Redundant 6-state DFA for 'even number of 1s' + unreachable state q_dead
    const redundantDfa: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["0", "1"],
      states: [
        { id: "e0", label: "e0", x: 0, y: 0, isStart: true, isAccepting: true },
        { id: "e1", label: "e1", x: 0, y: 0, isStart: false, isAccepting: true },
        { id: "o0", label: "o0", x: 0, y: 0, isStart: false, isAccepting: false },
        { id: "o1", label: "o1", x: 0, y: 0, isStart: false, isAccepting: false },
        { id: "unreach", label: "unreach", x: 0, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [
        { id: "t0", from: "e0", to: "e1", symbol: "0" },
        { id: "t1", from: "e0", to: "o0", symbol: "1" },
        { id: "t2", from: "e1", to: "e0", symbol: "0" },
        { id: "t3", from: "e1", to: "o1", symbol: "1" },
        { id: "t4", from: "o0", to: "o1", symbol: "0" },
        { id: "t5", from: "o0", to: "e1", symbol: "1" },
        { id: "t6", from: "o1", to: "o0", symbol: "0" },
        { id: "t7", from: "o1", to: "e0", symbol: "1" },
        { id: "t8", from: "unreach", to: "unreach", symbol: "0" },
        { id: "t9", from: "unreach", to: "unreach", symbol: "1" },
      ],
    };

    const minRes = minimizeDfa(redundantDfa);
    expect(minRes.ok).toBe(true);
    if (!minRes.ok) return;

    expect(minRes.dfa.states).toHaveLength(2);
    expect(minRes.partition).toHaveLength(2);
    // Unreachable state must not appear in partition
    expect(minRes.partition.flat()).not.toContain("unreach");

    const eq = checkEquivalence(minRes.dfa, redundantDfa);
    expect(eq.equivalent).toBe(true);
  });
});

describe("BFS Product-Automaton Equivalence Grader (checkEquivalence)", () => {
  it("finds shortest lexicographically smallest counterexample when languages differ", () => {
    const endsWithAb = getAutomataPreset("ends-with-ab-nfa").document;
    const endsWithB: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["a", "b"],
      states: [
        { id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "q1", label: "q1", x: 100, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [
        { id: "t0", from: "q0", to: "q0", symbol: "a" },
        { id: "t1", from: "q0", to: "q1", symbol: "b" },
        { id: "t2", from: "q1", to: "q0", symbol: "a" },
        { id: "t3", from: "q1", to: "q1", symbol: "b" },
      ],
    };

    const eq = checkEquivalence(endsWithB, endsWithAb);
    expect(eq.equivalent).toBe(false);
    if (eq.equivalent || "error" in eq) return;
    // Shortest word distinguishing 'ends with b' from 'ends with ab' is "b"
    expect(eq.counterexample).toBe("b");
    expect(eq.studentAccepts).toBe(true);
    expect(eq.referenceAccepts).toBe(false);
  });

  it("detects empty word '' as shortest counterexample when ε acceptance differs", () => {
    const evenOnes = getAutomataPreset("even-ones-dfa").document;
    const evenOnesNoEmpty: AutomatonDocument = {
      ...evenOnes,
      states: evenOnes.states.map((s) =>
        s.id === "q0" ? { ...s, isAccepting: false } : s,
      ),
    };

    const eq = checkEquivalence(evenOnesNoEmpty, evenOnes);
    expect(eq.equivalent).toBe(false);
    if (eq.equivalent || "error" in eq) return;
    expect(eq.counterexample).toBe("");
    expect(eq.studentAccepts).toBe(false);
    expect(eq.referenceAccepts).toBe(true);
  });
});

describe("Right-Linear Regular Grammar Engine (Type 3)", () => {
  it("parses right-linear grammar and converts to equivalent NFA", () => {
    const grammarText = `
      # Words over {a, b} with a*b+
      S -> a S | b B
      B -> b B | ε
    `;
    const parsed = parseRegularGrammar(grammarText);
    expect(parsed.isValid).toBe(true);
    expect(parsed.startSymbol).toBe("S");
    expect(parsed.terminals).toEqual(["a", "b"]);

    const nfa = grammarToNfa(parsed);
    const presetRef = getAutomataPreset("grammar-a-star-b-plus").referenceDocument;
    const eq = checkEquivalence(nfa, presetRef);
    expect(eq.equivalent).toBe(true);
  });

  it("rejects context-free (Type 2) and left-linear rules with German diagnostics and line numbers", () => {
    const invalidGrammar = `
      S -> a S b
      A -> B a
    `;
    const parsed = parseRegularGrammar(invalidGrammar);
    expect(parsed.isValid).toBe(false);
    expect(parsed.diagnostics).toHaveLength(2);
    expect(parsed.diagnostics[0]?.code).toBe("grammar_not_regular");
    expect(parsed.diagnostics[0]?.messageDe).toContain("Zeile 2");
    expect(parsed.diagnostics[1]?.code).toBe("grammar_left_linear_rejected");
    expect(parsed.diagnostics[1]?.messageDe).toContain("Zeile 3");
  });

  it("round-trips automatonToGrammar -> parseRegularGrammar -> grammarToNfa with exact equivalence for all presets", () => {
    for (const preset of AUTOMATA_PRESETS) {
      const grammarText = automatonToGrammar(preset.document);
      const parsed = parseRegularGrammar(grammarText);
      expect(parsed.isValid, `Preset ${preset.id} grammar should be valid`).toBe(true);

      const rebuiltNfa = grammarToNfa(parsed);
      const eq = checkEquivalence(rebuiltNfa, preset.document);
      expect(eq.equivalent, `Preset ${preset.id} round-trip should be equivalent`).toBe(true);

      // Also verify serialized JSON round-trip
      const json = serializeAutomatonDocument(rebuiltNfa);
      const reparsed = parseAutomatonDocument(json);
      expect(reparsed.ok).toBe(true);
    }
  });
});

describe("Security, Correctness & Review Regression Tests", () => {
  it("preserves meta.showcaseOptOut === true across nfaToDfa and minimizeDfa", () => {
    const nfaWithOptOut: AutomatonDocument = {
      ...getAutomataPreset("ends-with-ab-nfa").document,
      meta: { title: "Geheim-NEA", showcaseOptOut: true },
    };

    const dfaRes = nfaToDfa(nfaWithOptOut);
    expect(dfaRes.ok).toBe(true);
    if (!dfaRes.ok) return;
    expect(dfaRes.dfa.meta?.showcaseOptOut).toBe(true);

    const minRes = minimizeDfa(dfaRes.dfa);
    expect(minRes.ok).toBe(true);
    if (!minRes.ok) return;
    expect(minRes.dfa.meta?.showcaseOptOut).toBe(true);
  });

  it("handles a user state literally named '__sink__' in partial DFA minimization without collision", () => {
    const partialDfaWithSinkName: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["a", "b"],
      states: [
        { id: "__sink__", label: "__sink__", x: 0, y: 0, isStart: true, isAccepting: true },
      ],
      transitions: [
        // Only 'a' defined; 'b' is missing and requires a synthetic trap state
        { id: "t0", from: "__sink__", to: "__sink__", symbol: "a" },
      ],
    };

    const minRes = minimizeDfa(partialDfaWithSinkName);
    expect(minRes.ok).toBe(true);
    if (!minRes.ok) return;

    // Must accept a* and reject anything containing 'b'
    expect(simulateWord(minRes.dfa, "").accepted).toBe(true);
    expect(simulateWord(minRes.dfa, "aaa").accepted).toBe(true);
    expect(simulateWord(minRes.dfa, "b").accepted).toBe(false);
    expect(simulateWord(minRes.dfa, "ab").accepted).toBe(false);
    expect(checkEquivalence(minRes.dfa, partialDfaWithSinkName).equivalent).toBe(true);
  });

  it("rejects duplicate state IDs in minimizeDfa and nfaToDfa with invalid_automaton", () => {
    const dupDoc: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["0"],
      states: [
        { id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: true },
        { id: "q0", label: "q0_dup", x: 100, y: 0, isStart: false, isAccepting: false },
      ],
      transitions: [{ id: "t0", from: "q0", to: "q0", symbol: "0" }],
    };

    const minRes = minimizeDfa(dupDoc);
    expect(minRes.ok).toBe(false);
    if (!minRes.ok) {
      expect(minRes.error).toBe("invalid_automaton");
    }

    const dfaRes = nfaToDfa(dupDoc);
    expect(dfaRes.ok).toBe(false);
    if (!dfaRes.ok) {
      expect(dfaRes.error).toBe("invalid_automaton");
    }
  });

  it("rejects epsilon used as a terminal in grammar productions (S -> ε A and S -> εA)", () => {
    const spaced = parseRegularGrammar("S -> ε A\nA -> a\n");
    expect(spaced.isValid).toBe(false);
    expect(spaced.diagnostics.some((d) => d.code === "grammar_epsilon_as_terminal")).toBe(true);

    const compact = parseRegularGrammar("S -> εA\nA -> a\n");
    expect(compact.isValid).toBe(false);
    expect(compact.diagnostics.some((d) => d.code === "grammar_epsilon_as_terminal")).toBe(true);
  });

  it("preserves empty language on automatonToGrammar -> grammarToNfa round-trip with dead start + unreachable accepting state", () => {
    const emptyLangDoc: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["a"],
      states: [
        { id: "q_start", label: "q0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "q_unreach", label: "q1", x: 100, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [
        { id: "t_unreach", from: "q_unreach", to: "q_unreach", symbol: "a" },
      ],
    };

    const grammarText = automatonToGrammar(emptyLangDoc);
    const parsed = parseRegularGrammar(grammarText);
    expect(parsed.isValid).toBe(true);

    const rebuilt = grammarToNfa(parsed);
    expect(simulateWord(rebuilt, "").accepted).toBe(false);
    expect(simulateWord(rebuilt, "a").accepted).toBe(false);
    expect(checkEquivalence(rebuilt, emptyLangDoc).equivalent).toBe(true);
  });

  it("throws state_limit_exceeded in grammarToNfa when nonterminals exceed MAX_INPUT_STATES", () => {
    const lines: string[] = [];
    for (let i = 0; i <= MAX_INPUT_STATES; i++) {
      lines.push(`N${i} -> a N${i + 1}`);
    }
    const parsed = parseRegularGrammar(lines.join("\n"));
    expect(parsed.isValid).toBe(true);

    expect(() => grammarToNfa(parsed)).toThrowError(GrammarStateLimitError);
    expect(() => grammarToNfa(parsed)).toThrowError(
      expect.objectContaining({
        code: "state_limit_exceeded",
        // Shown to learners as it is
        message: "Die Grammatik braucht zu viele Zustände (66 > 64).",
      }),
    );
  });

  it("emits exactly one grammar_rule_limit_exceeded diagnostic when exceeding MAX_GRAMMAR_RULES", () => {
    const lines: string[] = [];
    for (let i = 0; i < MAX_GRAMMAR_RULES + 50; i++) {
      lines.push(`S -> a S`);
    }
    const parsed = parseRegularGrammar(lines.join("\n"));
    expect(parsed.isValid).toBe(false);
    const limitDiags = parsed.diagnostics.filter((d) => d.code === "grammar_rule_limit_exceeded");
    expect(limitDiags).toHaveLength(1);
  });

  it("rejects multi-character alphabet symbols consistently in validation and checkEquivalence", () => {
    const multiCharDoc: AutomatonDocument = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["ab"],
      states: [
        { id: "q0", label: "q0", x: 0, y: 0, isStart: true, isAccepting: false },
        { id: "q1", label: "q1", x: 100, y: 0, isStart: false, isAccepting: true },
      ],
      transitions: [{ id: "t0", from: "q0", to: "q1", symbol: "ab" }],
    };

    const diags = validateAutomatonDocument(multiCharDoc);
    expect(diags.some((d) => d.code === "multichar_alphabet_symbol")).toBe(true);

    const eq = checkEquivalence(multiCharDoc, getAutomataPreset("ends-with-ab-nfa").document);
    expect(eq.equivalent).toBe(false);
    expect("error" in eq && eq.error === "invalid_automaton").toBe(true);
  });

  it("rejects oversized JSON arrays in parseAutomatonDocument before allocating", () => {
    const oversizedStates = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["a"],
      states: Array.from({ length: MAX_INPUT_STATES + 1 }, (_, i) => ({
        id: `q${i}`,
        label: `q${i}`,
        x: 0,
        y: 0,
        isStart: i === 0,
        isAccepting: false,
      })),
      transitions: [],
    });

    const parsedStates = parseAutomatonDocument(oversizedStates);
    expect(parsedStates.ok).toBe(false);
    if (!parsedStates.ok) {
      expect(parsedStates.error).toContain("state_limit_exceeded");
    }

    const oversizedAlphabet = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: Array.from({ length: MAX_ALPHABET_SIZE + 1 }, (_, i) => `s${i}`),
      states: [],
      transitions: [],
    });

    const parsedAlpha = parseAutomatonDocument(oversizedAlphabet);
    expect(parsedAlpha.ok).toBe(false);
    if (!parsedAlpha.ok) {
      expect(parsedAlpha.error).toContain("state_limit_exceeded");
    }
  });
});
