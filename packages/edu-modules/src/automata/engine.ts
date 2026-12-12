import type { TargetRefV1 } from "@oide/contracts";

/**
 * Canonical empty-word / epsilon symbol used in `AutomatonTransition.symbol`.
 */
export const EPSILON = "";

/**
 * Hard DoS-protection bounds to prevent exponential NFA/powerset blowup
 * in both browser sessions and headless grading workers.
 */
export const MAX_INPUT_STATES = 64;
export const MAX_POWERSET_STATES = 256;
export const MAX_WORD_LENGTH = 512;
export const MAX_TRANSITIONS = 1024;
export const MAX_GRAMMAR_RULES = 256;
export const MAX_EPSILON_STEPS = 4096;
export const MAX_ALPHABET_SIZE = 64;
export const MAX_PRODUCT_STATES = 65_536;

export type AutomatonKind = "dfa" | "nfa";

export interface AutomatonState {
  readonly id: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly isStart: boolean;
  readonly isAccepting: boolean;
}

export interface AutomatonTransition {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly symbol: string;
}

export interface AutomatonMeta {
  readonly title?: string;
  readonly showcaseOptOut?: boolean;
}

export interface AutomatonDocument {
  readonly schema: "oide.automata.v1";
  readonly kind: AutomatonKind;
  readonly alphabet: readonly string[];
  readonly states: readonly AutomatonState[];
  readonly transitions: readonly AutomatonTransition[];
  readonly grammarText?: string;
  readonly meta?: AutomatonMeta;
}

export type AutomatonDiagnosticSeverity = "error" | "warning";

export interface AutomatonDiagnostic {
  readonly id: string;
  readonly severity: AutomatonDiagnosticSeverity;
  readonly code: string;
  readonly messageDe: string;
  readonly targetRef: TargetRefV1;
}

export type ParseAutomatonResult =
  | { readonly ok: true; readonly doc: AutomatonDocument }
  | { readonly ok: false; readonly error: string; readonly fallback: AutomatonDocument };

export interface SimulationStep {
  readonly index: number;
  readonly consumedPrefix: string;
  readonly nextSymbol: string | null;
  readonly activeStateIds: readonly string[];
  readonly traversedEdgeIds: readonly string[];
  readonly isAcceptingNow: boolean;
}

export interface SimulationTrace {
  readonly accepted: boolean;
  readonly word: string;
  readonly steps: readonly SimulationStep[];
  readonly truncated?: boolean;
  readonly error?: "state_limit_exceeded" | "word_length_exceeded" | "invalid_automaton";
}

export interface WordTestCase {
  readonly word: string;
  readonly expected: boolean;
  readonly hidden?: boolean;
}

export interface WordTestResult {
  readonly index: number;
  readonly word: string | null;
  readonly hidden: boolean;
  readonly expected: boolean | null;
  readonly actual: boolean | null;
  readonly passed: boolean;
  readonly messageDe: string;
}

export interface WordTestBatchReport {
  readonly passed: number;
  readonly total: number;
  readonly allPassed: boolean;
  readonly results: readonly WordTestResult[];
}

export type NfaToDfaResult =
  | {
      readonly ok: true;
      readonly dfa: AutomatonDocument;
      readonly subsetMap: Readonly<Record<string, readonly string[]>>;
    }
  | {
      readonly ok: false;
      readonly error: "state_limit_exceeded" | "invalid_automaton";
      readonly messageDe: string;
    };

export type MinimizeDfaResult =
  | {
      readonly ok: true;
      readonly dfa: AutomatonDocument;
      readonly partition: readonly (readonly string[])[];
      readonly partitionLabels: readonly (readonly string[])[];
    }
  | {
      readonly ok: false;
      readonly error: "state_limit_exceeded" | "invalid_automaton";
      readonly messageDe: string;
    };

export type EquivalenceCheckResult =
  | {
      readonly equivalent: true;
      readonly checkedPairs: number;
      readonly unifiedAlphabet: readonly string[];
    }
  | {
      readonly equivalent: false;
      readonly counterexample: string;
      readonly studentAccepts: boolean;
      readonly referenceAccepts: boolean;
      readonly checkedPairs: number;
      readonly unifiedAlphabet: readonly string[];
    }
  | {
      readonly equivalent: false;
      readonly error: "state_limit_exceeded" | "invalid_automaton";
      readonly messageDe: string;
    };

/**
 * Normalizes transition symbols so `""`, `"ε"`, and `"eps"` all map canonically to `EPSILON`.
 */
export function normalizeTransitionSymbol(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "ε" || trimmed.toLowerCase() === "eps") {
    return EPSILON;
  }
  return trimmed;
}

/**
 * Formats a transition symbol for human-readable display (`""` -> `"ε"`).
 */
export function formatTransitionSymbol(symbol: string): string {
  return symbol === EPSILON ? "ε" : symbol;
}

/**
 * Creates a clean default 2-state DFA document (even number of '1's over {0, 1}).
 */
export function createEmptyAutomatonDocument(kind: AutomatonKind = "dfa"): AutomatonDocument {
  return {
    schema: "oide.automata.v1",
    kind,
    alphabet: ["0", "1"],
    states: [
      { id: "q0", label: "q0", x: 180, y: 180, isStart: true, isAccepting: true },
      { id: "q1", label: "q1", x: 400, y: 180, isStart: false, isAccepting: false },
    ],
    transitions: [
      { id: "t0", from: "q0", to: "q0", symbol: "0" },
      { id: "t1", from: "q0", to: "q1", symbol: "1" },
      { id: "t2", from: "q1", to: "q1", symbol: "0" },
      { id: "t3", from: "q1", to: "q0", symbol: "1" },
    ],
    meta: { title: "Gerade Anzahl Einsen (DEA)" },
  };
}

/**
 * Computes deterministic circular/grid layout coordinates for a list of states.
 */
export function computeAutoLayoutPositions(
  count: number,
): readonly { readonly x: number; readonly y: number }[] {
  if (count <= 0) {
    return [];
  }
  if (count === 1) {
    return [{ x: 260, y: 190 }];
  }
  if (count <= 8) {
    const radius = Math.max(115, count * 30);
    const cx = radius + 90;
    const cy = radius + 80;
    const positions: { readonly x: number; readonly y: number }[] = [];
    for (let i = 0; i < count; i++) {
      // Start at the left (angle PI) and move clockwise so q0 sits naturally on the left.
      const angle = Math.PI + (2 * Math.PI * i) / count;
      positions.push({
        x: Math.round(cx + radius * Math.cos(angle)),
        y: Math.round(cy + radius * Math.sin(angle)),
      });
    }
    return positions;
  }

  const cols = Math.ceil(Math.sqrt(count));
  const spacingX = 160;
  const spacingY = 140;
  const positions: { readonly x: number; readonly y: number }[] = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    positions.push({
      x: 110 + col * spacingX,
      y: 100 + row * spacingY,
    });
  }
  return positions;
}

/**
 * Safely parses a JSON string into a canonical `AutomatonDocument`.
 */
export function parseAutomatonDocument(raw: string): ParseAutomatonResult {
  const fallback = createEmptyAutomatonDocument("dfa");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      error: `Ungültiges JSON: ${err instanceof Error ? err.message : String(err)}`,
      fallback,
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Automatendokument muss ein JSON-Objekt sein.", fallback };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj["schema"] !== "oide.automata.v1") {
    return {
      ok: false,
      error: `Unbekanntes Schema: erwartet "oide.automata.v1".`,
      fallback,
    };
  }

  const kind = obj["kind"] === "nfa" ? "nfa" : obj["kind"] === "dfa" ? "dfa" : null;
  if (kind === null) {
    return { ok: false, error: `Ungültiger Automatentyp: erwartet "dfa" oder "nfa".`, fallback };
  }

  if (!Array.isArray(obj["alphabet"]) || !Array.isArray(obj["states"]) || !Array.isArray(obj["transitions"])) {
    return {
      ok: false,
      error: "Felder alphabet, states und transitions müssen Arrays sein.",
      fallback,
    };
  }

  if (obj["alphabet"].length > MAX_ALPHABET_SIZE) {
    return {
      ok: false,
      error: `state_limit_exceeded: Alphabet überschreitet das Limit (${obj["alphabet"].length} > ${MAX_ALPHABET_SIZE}).`,
      fallback,
    };
  }
  if (obj["states"].length > MAX_INPUT_STATES) {
    return {
      ok: false,
      error: `state_limit_exceeded: Zustandsanzahl überschreitet das Limit (${obj["states"].length} > ${MAX_INPUT_STATES}).`,
      fallback,
    };
  }
  if (obj["transitions"].length > MAX_TRANSITIONS) {
    return {
      ok: false,
      error: `state_limit_exceeded: Übergangsanzahl überschreitet das Limit (${obj["transitions"].length} > ${MAX_TRANSITIONS}).`,
      fallback,
    };
  }

  const alphabet: string[] = [];
  const seenAlphabet = new Set<string>();
  for (const sym of obj["alphabet"]) {
    if (typeof sym !== "string") {
      return { ok: false, error: "Alle Alphabetsymbole müssen Zeichenketten sein.", fallback };
    }
    const normalized = normalizeTransitionSymbol(sym);
    if (normalized !== EPSILON && !seenAlphabet.has(normalized)) {
      seenAlphabet.add(normalized);
      alphabet.push(normalized);
    }
  }

  const states: AutomatonState[] = [];
  for (const item of obj["states"]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Ungültiger Zustandseintrag.", fallback };
    }
    const s = item as Record<string, unknown>;
    if (typeof s["id"] !== "string" || s["id"].trim().length === 0) {
      return { ok: false, error: "Jeder Zustand benötigt eine nicht-leere ID.", fallback };
    }
    const label = typeof s["label"] === "string" && s["label"].trim().length > 0 ? s["label"] : s["id"];
    const x = typeof s["x"] === "number" && Number.isFinite(s["x"]) ? s["x"] : 160 + states.length * 140;
    const y = typeof s["y"] === "number" && Number.isFinite(s["y"]) ? s["y"] : 180;
    states.push({
      id: s["id"],
      label,
      x,
      y,
      isStart: Boolean(s["isStart"]),
      isAccepting: Boolean(s["isAccepting"]),
    });
  }

  const transitions: AutomatonTransition[] = [];
  for (let i = 0; i < obj["transitions"].length; i++) {
    const item = obj["transitions"][i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Ungültiger Übergangseintrag.", fallback };
    }
    const t = item as Record<string, unknown>;
    if (typeof t["from"] !== "string" || typeof t["to"] !== "string" || typeof t["symbol"] !== "string") {
      return { ok: false, error: "Jeder Übergang benötigt from, to und symbol.", fallback };
    }
    const id = typeof t["id"] === "string" && t["id"].length > 0 ? t["id"] : `t${i}`;
    transitions.push({
      id,
      from: t["from"],
      to: t["to"],
      symbol: normalizeTransitionSymbol(t["symbol"]),
    });
  }

  let meta: AutomatonMeta | undefined;
  if (obj["meta"] !== undefined && obj["meta"] !== null && typeof obj["meta"] === "object" && !Array.isArray(obj["meta"])) {
    const m = obj["meta"] as Record<string, unknown>;
    const title = typeof m["title"] === "string" ? m["title"] : undefined;
    const showcaseOptOut = typeof m["showcaseOptOut"] === "boolean" ? m["showcaseOptOut"] : undefined;
    meta = {
      ...(title !== undefined ? { title } : {}),
      ...(showcaseOptOut !== undefined ? { showcaseOptOut } : {}),
    };
  }

  const grammarText = typeof obj["grammarText"] === "string" ? obj["grammarText"] : undefined;

  const doc: AutomatonDocument = {
    schema: "oide.automata.v1",
    kind,
    alphabet,
    states,
    transitions,
    ...(grammarText !== undefined ? { grammarText } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };

  return { ok: true, doc };
}

/**
 * Serializes an `AutomatonDocument` to deterministic pretty-printed JSON.
 */
export function serializeAutomatonDocument(doc: AutomatonDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Checks whether Beamer showcase opt-out is active in a serialized `AutomatonDocument`.
 */
export function hasAutomatonOptOut(raw: string): boolean {
  const parsed = parseAutomatonDocument(raw);
  return parsed.ok && parsed.doc.meta?.showcaseOptOut === true;
}

/**
 * Toggles Beamer showcase opt-out in a serialized `AutomatonDocument`.
 */
export function setAutomatonOptOut(raw: string, optOut: boolean): string {
  const parsed = parseAutomatonDocument(raw);
  const base = parsed.ok ? parsed.doc : parsed.fallback;
  const next: AutomatonDocument = {
    ...base,
    meta: {
      ...(base.meta ?? {}),
      showcaseOptOut: optOut,
    },
  };
  return serializeAutomatonDocument(next);
}

/**
 * Validates structural and formal properties of an `AutomatonDocument`,
 * anchoring every diagnostic to `TargetRefV1` (`automaton_element` or `workspace_root`).
 */
export function validateAutomatonDocument(
  doc: AutomatonDocument,
  filePath = "automaton.json",
): readonly AutomatonDiagnostic[] {
  const diagnostics: AutomatonDiagnostic[] = [];
  let diagCounter = 0;

  const pushDiag = (
    severity: AutomatonDiagnosticSeverity,
    code: string,
    messageDe: string,
    targetRef: TargetRefV1,
  ): void => {
    diagCounter += 1;
    diagnostics.push({
      id: `aut-${diagCounter}`,
      severity,
      code,
      messageDe,
      targetRef,
    });
  };

  if (doc.states.length > MAX_INPUT_STATES) {
    pushDiag(
      "error",
      "state_limit_exceeded",
      `Zu viele Zustände (${doc.states.length} > ${MAX_INPUT_STATES}).`,
      { kind: "workspace_root" },
    );
  }

  if (doc.transitions.length > MAX_TRANSITIONS) {
    pushDiag(
      "error",
      "transition_limit_exceeded",
      `Zu viele Übergänge (${doc.transitions.length} > ${MAX_TRANSITIONS}).`,
      { kind: "workspace_root" },
    );
  }

  if (doc.alphabet.length > MAX_ALPHABET_SIZE) {
    pushDiag(
      "error",
      "alphabet_limit_exceeded",
      `Zu viele Alphabetsymbole (${doc.alphabet.length} > ${MAX_ALPHABET_SIZE}).`,
      { kind: "workspace_root" },
    );
  }

  const stateById = new Map<string, AutomatonState>();
  const startStates: AutomatonState[] = [];

  for (const state of doc.states) {
    if (stateById.has(state.id)) {
      pushDiag(
        "error",
        "duplicate_state_id",
        `Doppelte Zustands-ID „${state.id}“.`,
        {
          kind: "automaton_element",
          filePath,
          elementKind: "state",
          elementId: state.id,
          excerpt: state.label,
        },
      );
    } else {
      stateById.set(state.id, state);
    }
    if (state.isStart) {
      startStates.push(state);
    }
  }

  if (doc.states.length === 0) {
    pushDiag(
      "error",
      "empty_automaton",
      "Der Automat enthält keine Zustände.",
      { kind: "workspace_root" },
    );
  } else if (startStates.length === 0) {
    pushDiag(
      "error",
      "missing_start_state",
      "Es ist kein Startzustand festgelegt.",
      { kind: "workspace_root" },
    );
  } else if (doc.kind === "dfa" && startStates.length > 1) {
    for (const st of startStates.slice(1)) {
      pushDiag(
        "error",
        "dfa_multiple_start_states",
        `Ein DEA darf genau einen Startzustand haben (zusätzlicher Startzustand „${st.label}“).`,
        {
          kind: "automaton_element",
          filePath,
          elementKind: "state",
          elementId: st.id,
          excerpt: st.label,
        },
      );
    }
  }

  const alphabetSet = new Set<string>();
  for (const sym of doc.alphabet) {
    const norm = normalizeTransitionSymbol(sym);
    if (norm === EPSILON) {
      pushDiag(
        "error",
        "epsilon_in_alphabet",
        "Das leere Wort ε darf nicht Teil des Eingabealphabets Σ sein.",
        { kind: "workspace_root" },
      );
    } else if (Array.from(norm).length !== 1) {
      pushDiag(
        "error",
        "multichar_alphabet_symbol",
        `Alphabetsymbol „${norm}“ muss genau ein einzelnes Zeichen sein.`,
        { kind: "workspace_root" },
      );
    } else if (alphabetSet.has(norm)) {
      pushDiag(
        "warning",
        "duplicate_alphabet_symbol",
        `Symbol „${norm}“ kommt mehrfach im Alphabet vor.`,
        { kind: "workspace_root" },
      );
    } else {
      alphabetSet.add(norm);
    }
  }

  const dfaTransitionMap = new Map<string, AutomatonTransition>();

  for (const t of doc.transitions) {
    const sym = normalizeTransitionSymbol(t.symbol);
    const edgeRef: TargetRefV1 = {
      kind: "automaton_element",
      filePath,
      elementKind: "transition",
      elementId: t.id,
      excerpt: `${t.from} --${formatTransitionSymbol(sym)}--> ${t.to}`,
    };

    const fromExists = stateById.has(t.from);
    const toExists = stateById.has(t.to);

    if (!fromExists) {
      pushDiag(
        "error",
        "unknown_source_state",
        `Übergang „${t.id}“ verweist auf unbekannten Startzustand „${t.from}“.`,
        edgeRef,
      );
    }
    if (!toExists) {
      pushDiag(
        "error",
        "unknown_target_state",
        `Übergang „${t.id}“ verweist auf unbekannten Zielzustand „${t.to}“.`,
        edgeRef,
      );
    }

    if (sym === EPSILON) {
      if (doc.kind === "dfa") {
        pushDiag(
          "error",
          "dfa_epsilon_transition",
          `Ein DEA erlaubt keine ε-Übergänge (${t.from} → ${t.to}).`,
          edgeRef,
        );
      }
    } else if (!alphabetSet.has(sym)) {
      pushDiag(
        "error",
        "symbol_outside_alphabet",
        `Übergangssymbol „${sym}“ ist nicht im Alphabet Σ = {${[...alphabetSet].join(", ")}} enthalten.`,
        edgeRef,
      );
    }

    if (doc.kind === "dfa" && fromExists && sym !== EPSILON && alphabetSet.has(sym)) {
      const key = `${t.from}\0${sym}`;
      const prev = dfaTransitionMap.get(key);
      if (prev !== undefined) {
        const fromLabel = stateById.get(t.from)?.label ?? t.from;
        pushDiag(
          "error",
          "dfa_nondeterministic",
          `Nichtdeterminismus im DEA: Für (${fromLabel}, ${sym}) existiert bereits ein Übergang.`,
          edgeRef,
        );
      } else {
        dfaTransitionMap.set(key, t);
      }
    }
  }

  if (doc.kind === "dfa" && alphabetSet.size > 0) {
    for (const state of doc.states) {
      for (const sym of alphabetSet) {
        const key = `${state.id}\0${sym}`;
        if (!dfaTransitionMap.has(key)) {
          pushDiag(
            "warning",
            "dfa_missing_transition",
            `Unvollständiger DEA: Übergang δ(${state.label}, ${sym}) fehlt.`,
            {
              kind: "automaton_element",
              filePath,
              elementKind: "state",
              elementId: state.id,
              excerpt: state.label,
            },
          );
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Iterative, cycle-safe BFS epsilon-closure computation.
 */
function computeEpsilonClosure(
  seedIds: readonly string[],
  epsilonAdj: ReadonlyMap<string, readonly AutomatonTransition[]>,
): {
  readonly states: readonly string[];
  readonly traversedEdgeIds: readonly string[];
  readonly limitExceeded: boolean;
} {
  const visited = new Set<string>();
  const queue: string[] = [];
  const traversedEdgeIds: string[] = [];

  for (const id of seedIds) {
    if (!visited.has(id)) {
      visited.add(id);
      queue.push(id);
    }
  }

  let steps = 0;
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      break;
    }
    const edges = epsilonAdj.get(current);
    if (edges === undefined) {
      continue;
    }
    for (const edge of edges) {
      steps += 1;
      if (steps > MAX_EPSILON_STEPS) {
        return {
          states: [...visited].sort(),
          traversedEdgeIds,
          limitExceeded: true,
        };
      }
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
        traversedEdgeIds.push(edge.id);
      }
    }
  }

  return {
    states: [...visited].sort(),
    traversedEdgeIds,
    limitExceeded: false,
  };
}

function buildAdjacency(doc: AutomatonDocument): {
  readonly stateById: ReadonlyMap<string, AutomatonState>;
  readonly acceptingIds: ReadonlySet<string>;
  readonly startIds: readonly string[];
  readonly epsilonAdj: ReadonlyMap<string, readonly AutomatonTransition[]>;
  readonly symbolAdj: ReadonlyMap<string, ReadonlyMap<string, readonly AutomatonTransition[]>>;
} {
  const stateById = new Map<string, AutomatonState>();
  const acceptingIds = new Set<string>();
  const startIds: string[] = [];

  for (const s of doc.states) {
    stateById.set(s.id, s);
    if (s.isAccepting) {
      acceptingIds.add(s.id);
    }
    if (s.isStart) {
      startIds.push(s.id);
    }
  }

  const epsilonAdj = new Map<string, AutomatonTransition[]>();
  const symbolAdj = new Map<string, Map<string, AutomatonTransition[]>>();

  for (const t of doc.transitions) {
    if (!stateById.has(t.from) || !stateById.has(t.to)) {
      continue;
    }
    const sym = normalizeTransitionSymbol(t.symbol);
    if (sym === EPSILON) {
      let list = epsilonAdj.get(t.from);
      if (list === undefined) {
        list = [];
        epsilonAdj.set(t.from, list);
      }
      list.push(t);
    } else {
      let bySym = symbolAdj.get(t.from);
      if (bySym === undefined) {
        bySym = new Map<string, AutomatonTransition[]>();
        symbolAdj.set(t.from, bySym);
      }
      let list = bySym.get(sym);
      if (list === undefined) {
        list = [];
        bySym.set(sym, list);
      }
      list.push(t);
    }
  }

  return { stateById, acceptingIds, startIds, epsilonAdj, symbolAdj };
}

/**
 * Simulates an input word on any DFA, NFA, or ε-NFA and returns the complete step-by-step trace.
 */
export function simulateWord(doc: AutomatonDocument, word: string): SimulationTrace {
  if (doc.states.length > MAX_INPUT_STATES || doc.transitions.length > MAX_TRANSITIONS) {
    return {
      accepted: false,
      word,
      steps: [],
      truncated: true,
      error: "state_limit_exceeded",
    };
  }

  const chars = [...word];
  if (chars.length > MAX_WORD_LENGTH) {
    return {
      accepted: false,
      word,
      steps: [],
      truncated: true,
      error: "word_length_exceeded",
    };
  }

  const { acceptingIds, startIds, epsilonAdj, symbolAdj } = buildAdjacency(doc);
  if (startIds.length === 0) {
    return {
      accepted: false,
      word,
      steps: [],
      error: "invalid_automaton",
    };
  }

  const initClosure = computeEpsilonClosure(startIds, epsilonAdj);
  if (initClosure.limitExceeded) {
    return {
      accepted: false,
      word,
      steps: [],
      truncated: true,
      error: "state_limit_exceeded",
    };
  }

  const steps: SimulationStep[] = [];
  let active = initClosure.states;

  steps.push({
    index: 0,
    consumedPrefix: "",
    nextSymbol: chars[0] ?? null,
    activeStateIds: active,
    traversedEdgeIds: initClosure.traversedEdgeIds,
    isAcceptingNow: active.some((id) => acceptingIds.has(id)),
  });

  let consumedPrefix = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    consumedPrefix += ch;

    const nextSeedSet = new Set<string>();
    const edgeIds: string[] = [];

    for (const stateId of active) {
      const edges = symbolAdj.get(stateId)?.get(ch);
      if (edges === undefined) {
        continue;
      }
      for (const edge of edges) {
        nextSeedSet.add(edge.to);
        edgeIds.push(edge.id);
      }
    }

    const closure = computeEpsilonClosure([...nextSeedSet], epsilonAdj);
    if (closure.limitExceeded) {
      return {
        accepted: false,
        word,
        steps,
        truncated: true,
        error: "state_limit_exceeded",
      };
    }

    active = closure.states;
    const allEdges = [...edgeIds, ...closure.traversedEdgeIds];

    steps.push({
      index: i + 1,
      consumedPrefix,
      nextSymbol: chars[i + 1] ?? null,
      activeStateIds: active,
      traversedEdgeIds: allEdges,
      isAcceptingNow: active.some((id) => acceptingIds.has(id)),
    });
  }

  const lastStep = steps[steps.length - 1];
  return {
    accepted: lastStep?.isAcceptingNow ?? false,
    word,
    steps,
  };
}

/**
 * Evaluates a batch of word test cases against an automaton.
 * Redacts failing details for `hidden: true` test cases.
 */
export function evaluateWordTests(
  doc: AutomatonDocument,
  tests: readonly WordTestCase[],
): WordTestBatchReport {
  const results: WordTestResult[] = [];
  let passed = 0;

  for (let i = 0; i < tests.length; i++) {
    const tc = tests[i]!;
    const trace = simulateWord(doc, tc.word);
    const actual = trace.error === undefined && trace.accepted;
    const isPass = trace.error === undefined && actual === tc.expected;
    if (isPass) {
      passed += 1;
    }

    const hidden = tc.hidden === true;
    const displayWord = tc.word.length === 0 ? "ε" : tc.word;
    let messageDe: string;
    if (hidden) {
      messageDe = isPass
        ? `Versteckter Test #${i + 1} bestanden.`
        : `Versteckter Test #${i + 1} fehlgeschlagen (Details ausgeblendet).`;
    } else if (isPass) {
      messageDe = `Wort „${displayWord}“ korrekt ${actual ? "akzeptiert" : "abgelehnt"}.`;
    } else {
      messageDe = `Wort „${displayWord}“: erwartet ${tc.expected ? "akzeptiert" : "abgelehnt"}, tatsächlich ${actual ? "akzeptiert" : "abgelehnt"}.`;
    }

    results.push({
      index: i,
      word: hidden ? null : tc.word,
      hidden,
      expected: hidden ? null : tc.expected,
      actual: hidden ? null : actual,
      passed: isPass,
      messageDe,
    });
  }

  return {
    passed,
    total: tests.length,
    allPassed: passed === tests.length,
    results,
  };
}

const STRUCTURAL_ERROR_CODES = new Set<string>([
  "duplicate_state_id",
  "empty_automaton",
  "missing_start_state",
  "epsilon_in_alphabet",
  "multichar_alphabet_symbol",
  "unknown_source_state",
  "unknown_target_state",
  "symbol_outside_alphabet",
]);

const LIMIT_ERROR_CODES = new Set<string>([
  "state_limit_exceeded",
  "transition_limit_exceeded",
  "alphabet_limit_exceeded",
]);

function checkStructuralValidity(
  doc: AutomatonDocument,
): { readonly error: "state_limit_exceeded" | "invalid_automaton"; readonly messageDe: string } | null {
  const diags = validateAutomatonDocument(doc);
  const limitErr = diags.find((d) => LIMIT_ERROR_CODES.has(d.code));
  if (limitErr !== undefined) {
    return { error: "state_limit_exceeded", messageDe: limitErr.messageDe };
  }
  const structErr = diags.find((d) => STRUCTURAL_ERROR_CODES.has(d.code));
  if (structErr !== undefined) {
    return { error: "invalid_automaton", messageDe: structErr.messageDe };
  }
  return null;
}

/**
 * Converts an NFA/ε-NFA (or partial DFA) into an equivalent complete DFA via
 * Powerset Construction (Potenzmengenkonstruktion), enforcing `maxStates` against exponential blowup.
 */
export function nfaToDfa(
  nfa: AutomatonDocument,
  options?: { readonly maxStates?: number; readonly alphabetOverride?: readonly string[] },
): NfaToDfaResult {
  const maxStates = options?.maxStates ?? MAX_POWERSET_STATES;
  const validityErr = checkStructuralValidity(nfa);
  if (validityErr !== null) {
    return {
      ok: false,
      error: validityErr.error,
      messageDe: validityErr.messageDe,
    };
  }

  const { stateById, acceptingIds, startIds, epsilonAdj, symbolAdj } = buildAdjacency(nfa);
  if (startIds.length === 0) {
    return {
      ok: false,
      error: "invalid_automaton",
      messageDe: "Kein Startzustand definiert.",
    };
  }

  const alphabetSource = options?.alphabetOverride ?? nfa.alphabet;
  const alphabet: string[] = [];
  const seenAlpha = new Set<string>();
  for (const sym of alphabetSource) {
    const norm = normalizeTransitionSymbol(sym);
    if (norm === EPSILON) {
      continue;
    }
    if (Array.from(norm).length !== 1) {
      return {
        ok: false,
        error: "invalid_automaton",
        messageDe: `Alphabetsymbol „${norm}“ muss genau ein einzelnes Zeichen sein.`,
      };
    }
    if (!seenAlpha.has(norm)) {
      seenAlpha.add(norm);
      alphabet.push(norm);
    }
  }
  alphabet.sort();

  const initClosure = computeEpsilonClosure(startIds, epsilonAdj);
  if (initClosure.limitExceeded) {
    return {
      ok: false,
      error: "state_limit_exceeded",
      messageDe: "Maximale Anzahl an ε-Übergangsschritten überschritten.",
    };
  }

  const subsetKey = (ids: readonly string[]): string => ids.join("\0");
  const formatSubsetLabel = (ids: readonly string[]): string => {
    if (ids.length === 0) {
      return "∅";
    }
    const labels = ids.map((id) => stateById.get(id)?.label ?? id).sort();
    return `{${labels.join(", ")}}`;
  };

  const subsetToDfaId = new Map<string, string>();
  const dfaIdToSubset = new Map<string, readonly string[]>();
  const queue: (readonly string[])[] = [];
  const dfaTransitions: AutomatonTransition[] = [];

  const registerSubset = (subset: readonly string[]): string | null => {
    const key = subsetKey(subset);
    const existing = subsetToDfaId.get(key);
    if (existing !== undefined) {
      return existing;
    }
    if (subsetToDfaId.size >= maxStates) {
      return null;
    }
    const newId = `d${subsetToDfaId.size}`;
    subsetToDfaId.set(key, newId);
    dfaIdToSubset.set(newId, subset);
    queue.push(subset);
    return newId;
  };

  const startDfaId = registerSubset(initClosure.states);
  if (startDfaId === null) {
    return {
      ok: false,
      error: "state_limit_exceeded",
      messageDe: `Zustandslimit (${maxStates}) bei der Potenzmengenkonstruktion überschritten.`,
    };
  }

  let head = 0;
  let transitionCounter = 0;

  while (head < queue.length) {
    const currentSubset = queue[head]!;
    head += 1;
    const fromId = subsetToDfaId.get(subsetKey(currentSubset))!;

    for (const sym of alphabet) {
      const targetSeeds = new Set<string>();
      for (const stateId of currentSubset) {
        const edges = symbolAdj.get(stateId)?.get(sym);
        if (edges === undefined) {
          continue;
        }
        for (const edge of edges) {
          targetSeeds.add(edge.to);
        }
      }

      const targetClosure = computeEpsilonClosure([...targetSeeds], epsilonAdj);
      if (targetClosure.limitExceeded) {
        return {
          ok: false,
          error: "state_limit_exceeded",
          messageDe: "Maximale Anzahl an ε-Übergangsschritten überschritten.",
        };
      }

      const toId = registerSubset(targetClosure.states);
      if (toId === null) {
        return {
          ok: false,
          error: "state_limit_exceeded",
          messageDe: `Zustandslimit (${maxStates}) bei der Potenzmengenkonstruktion überschritten (exponentielles Wachstum abgefangen).`,
        };
      }

      dfaTransitions.push({
        id: `dt${transitionCounter}`,
        from: fromId,
        to: toId,
        symbol: sym,
      });
      transitionCounter += 1;
    }
  }

  const orderedDfaIds = [...dfaIdToSubset.keys()];
  const layout = computeAutoLayoutPositions(orderedDfaIds.length);
  const dfaStates: AutomatonState[] = orderedDfaIds.map((id, idx) => {
    const subset = dfaIdToSubset.get(id)!;
    const pos = layout[idx] ?? { x: 140 + idx * 140, y: 180 };
    return {
      id,
      label: formatSubsetLabel(subset),
      x: pos.x,
      y: pos.y,
      isStart: id === startDfaId,
      isAccepting: subset.some((sid) => acceptingIds.has(sid)),
    };
  });

  const subsetMap: Record<string, readonly string[]> = {};
  for (const [id, subset] of dfaIdToSubset.entries()) {
    subsetMap[id] = subset;
  }

  return {
    ok: true,
    dfa: {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet,
      states: dfaStates,
      transitions: dfaTransitions,
      meta: {
        title: nfa.meta?.title ? `${nfa.meta.title} (DEA)` : "Potenzmengen-DEA",
        ...(nfa.meta?.showcaseOptOut !== undefined
          ? { showcaseOptOut: nfa.meta.showcaseOptOut }
          : {}),
      },
    },
    subsetMap,
  };
}

/**
 * Minimizes a DFA using Hopcroft's partition refinement algorithm.
 * Removes unreachable states first and completes partial DFAs with an explicit sink state.
 * Returns both the minimal DFA and the equivalence classes (`partition` / `partitionLabels`).
 */
export function minimizeDfa(
  input: AutomatonDocument,
  options?: { readonly maxStates?: number },
): MinimizeDfaResult {
  const maxStates = options?.maxStates ?? MAX_POWERSET_STATES;
  const validityErr = checkStructuralValidity(input);
  if (validityErr !== null) {
    return {
      ok: false,
      error: validityErr.error,
      messageDe: validityErr.messageDe,
    };
  }

  // Ensure we operate on a deterministic, reachable, complete DFA.
  // If input is an NFA or has non-determinism / epsilon transitions / multiple starts,
  // normalize through powerset construction first.
  const diags = validateAutomatonDocument(input);
  const needsPowerset =
    input.kind === "nfa" ||
    diags.some(
      (d) =>
        d.code === "dfa_nondeterministic" ||
        d.code === "dfa_epsilon_transition" ||
        d.code === "dfa_multiple_start_states",
    );

  let workingDfa: AutomatonDocument;
  if (needsPowerset) {
    const converted = nfaToDfa(input, { maxStates });
    if (!converted.ok) {
      return converted;
    }
    workingDfa = converted.dfa;
  } else {
    const startStates = input.states.filter((s) => s.isStart);
    if (startStates.length === 0) {
      return {
        ok: false,
        error: "invalid_automaton",
        messageDe: "Kein Startzustand definiert.",
      };
    }

    const alphabet = [...new Set(input.alphabet.map(normalizeTransitionSymbol).filter((s) => s !== EPSILON))].sort();
    const stateMap = new Map(input.states.map((s) => [s.id, s]));
    const delta = new Map<string, Map<string, string>>();
    for (const t of input.transitions) {
      const sym = normalizeTransitionSymbol(t.symbol);
      if (sym === EPSILON || !stateMap.has(t.from) || !stateMap.has(t.to)) {
        continue;
      }
      let row = delta.get(t.from);
      if (row === undefined) {
        row = new Map<string, string>();
        delta.set(t.from, row);
      }
      if (!row.has(sym)) {
        row.set(sym, t.to);
      }
    }

    // BFS to find reachable states from start state.
    const startId = startStates[0]!.id;
    const reachable = new Set<string>([startId]);
    const bfsQueue = [startId];
    let head = 0;
    while (head < bfsQueue.length) {
      const cur = bfsQueue[head]!;
      head += 1;
      const row = delta.get(cur);
      if (row === undefined) {
        continue;
      }
      for (const sym of alphabet) {
        const next = row.get(sym);
        if (next !== undefined && !reachable.has(next)) {
          reachable.add(next);
          bfsQueue.push(next);
        }
      }
    }

    // Check if any reachable state is missing a transition -> add explicit sink state.
    let needsSink = false;
    for (const sid of reachable) {
      const row = delta.get(sid);
      for (const sym of alphabet) {
        if (row?.get(sym) === undefined) {
          needsSink = true;
          break;
        }
      }
      if (needsSink) {
        break;
      }
    }

    let sinkId = "__sink__";
    while (stateMap.has(sinkId)) {
      sinkId += "_";
    }
    const reachableStates: AutomatonState[] = input.states.filter((s) => reachable.has(s.id));
    if (needsSink) {
      reachableStates.push({
        id: sinkId,
        label: "∅",
        x: 0,
        y: 0,
        isStart: false,
        isAccepting: false,
      });
    }

    const completeTransitions: AutomatonTransition[] = [];
    let tid = 0;
    for (const s of reachableStates) {
      const row = delta.get(s.id);
      for (const sym of alphabet) {
        const target = s.id === sinkId ? sinkId : (row?.get(sym) ?? sinkId);
        completeTransitions.push({
          id: `ct${tid}`,
          from: s.id,
          to: target,
          symbol: sym,
        });
        tid += 1;
      }
    }

    workingDfa = {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet,
      states: reachableStates,
      transitions: completeTransitions,
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
    };
  }

  const states = workingDfa.states;
  const alphabet = workingDfa.alphabet;
  const stateCount = states.length;
  if (stateCount === 0) {
    return {
      ok: false,
      error: "invalid_automaton",
      messageDe: "Keine erreichbaren Zustände vorhanden.",
    };
  }

  const idToIdx = new Map<string, number>();
  states.forEach((s, i) => idToIdx.set(s.id, i));

  // Build forward delta[stateIdx][symIdx] and inverse inv[targetIdx][symIdx] = source indices.
  const symCount = alphabet.length;
  const symToIdx = new Map<string, number>();
  alphabet.forEach((sym, i) => symToIdx.set(sym, i));

  const delta: number[][] = Array.from({ length: stateCount }, () =>
    Array.from({ length: symCount }, () => -1),
  );
  const inv: number[][][] = Array.from({ length: stateCount }, () =>
    Array.from({ length: symCount }, () => []),
  );

  for (const t of workingDfa.transitions) {
    const fromIdx = idToIdx.get(t.from);
    const toIdx = idToIdx.get(t.to);
    const symIdx = symToIdx.get(t.symbol);
    if (fromIdx === undefined || toIdx === undefined || symIdx === undefined) {
      continue;
    }
    delta[fromIdx]![symIdx] = toIdx;
    inv[toIdx]![symIdx]!.push(fromIdx);
  }

  const accepting: number[] = [];
  const nonAccepting: number[] = [];
  for (let i = 0; i < stateCount; i++) {
    if (states[i]!.isAccepting) {
      accepting.push(i);
    } else {
      nonAccepting.push(i);
    }
  }

  const partitions: Set<number>[] = [];
  const worklist: Set<number>[] = [];

  if (accepting.length > 0) {
    partitions.push(new Set(accepting));
  }
  if (nonAccepting.length > 0) {
    partitions.push(new Set(nonAccepting));
  }
  if (accepting.length > 0 && nonAccepting.length > 0) {
    worklist.push(accepting.length <= nonAccepting.length ? partitions[0]! : partitions[1]!);
  }

  while (worklist.length > 0) {
    const splitter = worklist.pop()!;
    for (let symIdx = 0; symIdx < symCount; symIdx++) {
      const predecessors = new Set<number>();
      for (const q of splitter) {
        const preds = inv[q]![symIdx]!;
        for (const p of preds) {
          predecessors.add(p);
        }
      }
      if (predecessors.size === 0) {
        continue;
      }

      for (let pIdx = partitions.length - 1; pIdx >= 0; pIdx--) {
        const block = partitions[pIdx]!;
        const intersection = new Set<number>();
        const difference = new Set<number>();

        for (const q of block) {
          if (predecessors.has(q)) {
            intersection.add(q);
          } else {
            difference.add(q);
          }
        }

        if (intersection.size === 0 || difference.size === 0) {
          continue;
        }

        partitions.splice(pIdx, 1, intersection, difference);

        const wlIdx = worklist.indexOf(block);
        if (wlIdx !== -1) {
          worklist.splice(wlIdx, 1, intersection, difference);
        } else {
          worklist.push(intersection.size <= difference.size ? intersection : difference);
        }
      }
    }
  }

  // Canonical ordering: block containing start state first, then by lowest member index.
  const startIdx = states.findIndex((s) => s.isStart);
  const sortedBlocks = partitions
    .map((block) => [...block].sort((a, b) => a - b))
    .sort((a, b) => {
      const aHasStart = a.includes(startIdx);
      const bHasStart = b.includes(startIdx);
      if (aHasStart !== bHasStart) {
        return aHasStart ? -1 : 1;
      }
      return (a[0] ?? 0) - (b[0] ?? 0);
    });

  const stateToBlockIdx = new Int32Array(stateCount);
  sortedBlocks.forEach((block, blockIdx) => {
    for (const q of block) {
      stateToBlockIdx[q] = blockIdx;
    }
  });

  const layout = computeAutoLayoutPositions(sortedBlocks.length);
  const minStates: AutomatonState[] = sortedBlocks.map((block, blockIdx) => {
    const pos = layout[blockIdx] ?? { x: 140 + blockIdx * 140, y: 180 };
    const rep = states[block[0]!]!;
    return {
      id: `m${blockIdx}`,
      label: `q${blockIdx}`,
      x: pos.x,
      y: pos.y,
      isStart: block.includes(startIdx),
      isAccepting: rep.isAccepting,
    };
  });

  const minTransitions: AutomatonTransition[] = [];
  let tCounter = 0;
  sortedBlocks.forEach((block, blockIdx) => {
    const repIdx = block[0]!;
    for (let symIdx = 0; symIdx < symCount; symIdx++) {
      const targetOrig = delta[repIdx]![symIdx]!;
      if (targetOrig < 0) {
        continue;
      }
      const targetBlock = stateToBlockIdx[targetOrig]!;
      minTransitions.push({
        id: `mt${tCounter}`,
        from: `m${blockIdx}`,
        to: `m${targetBlock}`,
        symbol: alphabet[symIdx]!,
      });
      tCounter += 1;
    }
  });

  const partition = sortedBlocks.map((block) => block.map((q) => states[q]!.id));
  const partitionLabels = sortedBlocks.map((block) => block.map((q) => states[q]!.label));

  return {
    ok: true,
    dfa: {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet,
      states: minStates,
      transitions: minTransitions,
      meta: {
        title: input.meta?.title ? `${input.meta.title} (minimal)` : "Minimaler DEA",
        ...(input.meta?.showcaseOptOut !== undefined
          ? { showcaseOptOut: input.meta.showcaseOptOut }
          : {}),
      },
    },
    partition,
    partitionLabels,
  };
}

/**
 * Decides language equivalence L(studentDoc) = L(referenceDoc) via BFS on the product
 * automaton of their complete DFAs. If they differ, returns the shortest counterexample
 * (lexicographically smallest among shortest words).
 */
export function checkEquivalence(
  studentDoc: AutomatonDocument,
  referenceDoc: AutomatonDocument,
  options?: { readonly maxStates?: number },
): EquivalenceCheckResult {
  const maxStates = options?.maxStates ?? MAX_POWERSET_STATES;

  const studentErr = checkStructuralValidity(studentDoc);
  if (studentErr !== null) {
    return {
      equivalent: false,
      error: studentErr.error,
      messageDe: `Schüler-Automat: ${studentErr.messageDe}`,
    };
  }

  const refErr = checkStructuralValidity(referenceDoc);
  if (refErr !== null) {
    return {
      equivalent: false,
      error: refErr.error,
      messageDe: `Referenz-Automat: ${refErr.messageDe}`,
    };
  }

  const unifiedSet = new Set<string>();
  for (const sym of studentDoc.alphabet) {
    const norm = normalizeTransitionSymbol(sym);
    if (norm !== EPSILON) {
      unifiedSet.add(norm);
    }
  }
  for (const sym of referenceDoc.alphabet) {
    const norm = normalizeTransitionSymbol(sym);
    if (norm !== EPSILON) {
      unifiedSet.add(norm);
    }
  }
  const unifiedAlphabet = [...unifiedSet].sort();

  const studentDfaRes = nfaToDfa(studentDoc, {
    maxStates,
    alphabetOverride: unifiedAlphabet,
  });
  if (!studentDfaRes.ok) {
    return {
      equivalent: false,
      error: studentDfaRes.error,
      messageDe: `Schüler-Automat: ${studentDfaRes.messageDe}`,
    };
  }

  const refDfaRes = nfaToDfa(referenceDoc, {
    maxStates,
    alphabetOverride: unifiedAlphabet,
  });
  if (!refDfaRes.ok) {
    return {
      equivalent: false,
      error: refDfaRes.error,
      messageDe: `Referenz-Automat: ${refDfaRes.messageDe}`,
    };
  }

  const d1 = studentDfaRes.dfa;
  const d2 = refDfaRes.dfa;

  const start1 = d1.states.find((s) => s.isStart);
  const start2 = d2.states.find((s) => s.isStart);
  if (start1 === undefined || start2 === undefined) {
    return {
      equivalent: false,
      error: "invalid_automaton",
      messageDe: "Mindestens ein Automat hat keinen Startzustand.",
    };
  }

  const accept1 = new Set(d1.states.filter((s) => s.isAccepting).map((s) => s.id));
  const accept2 = new Set(d2.states.filter((s) => s.isAccepting).map((s) => s.id));

  const buildDfaDelta = (dfa: AutomatonDocument): Map<string, Map<string, string>> => {
    const m = new Map<string, Map<string, string>>();
    for (const t of dfa.transitions) {
      let row = m.get(t.from);
      if (row === undefined) {
        row = new Map<string, string>();
        m.set(t.from, row);
      }
      row.set(t.symbol, t.to);
    }
    return m;
  };

  const delta1 = buildDfaDelta(d1);
  const delta2 = buildDfaDelta(d2);

  interface PairNode {
    readonly s1: string;
    readonly s2: string;
    readonly word: string;
  }

  const maxPairs = Math.min(maxStates * maxStates, MAX_PRODUCT_STATES);
  const visited = new Set<string>([`${start1.id}\0${start2.id}`]);
  const queue: PairNode[] = [{ s1: start1.id, s2: start2.id, word: "" }];
  let head = 0;
  let checkedPairs = 0;

  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    checkedPairs += 1;

    const a1 = accept1.has(current.s1);
    const a2 = accept2.has(current.s2);
    if (a1 !== a2) {
      return {
        equivalent: false,
        counterexample: current.word,
        studentAccepts: a1,
        referenceAccepts: a2,
        checkedPairs,
        unifiedAlphabet,
      };
    }

    for (const sym of unifiedAlphabet) {
      const n1 = delta1.get(current.s1)?.get(sym);
      const n2 = delta2.get(current.s2)?.get(sym);
      if (n1 === undefined || n2 === undefined) {
        continue;
      }
      const pairKey = `${n1}\0${n2}`;
      if (visited.has(pairKey)) {
        continue;
      }
      if (visited.size >= maxPairs) {
        return {
          equivalent: false,
          error: "state_limit_exceeded",
          messageDe: `Produktautomat überschreitet das Sicherheitslimit (${maxPairs} Zustandspaare).`,
        };
      }
      visited.add(pairKey);
      queue.push({ s1: n1, s2: n2, word: `${current.word}${sym}` });
    }
  }

  return {
    equivalent: true,
    checkedPairs,
    unifiedAlphabet,
  };
}
