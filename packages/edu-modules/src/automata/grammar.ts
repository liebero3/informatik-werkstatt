import type { TargetRefV1 } from "@oide/contracts";
import {
  EPSILON,
  MAX_GRAMMAR_RULES,
  MAX_INPUT_STATES,
  computeAutoLayoutPositions,
  normalizeTransitionSymbol,
  type AutomatonDiagnostic,
  type AutomatonDocument,
  type AutomatonState,
  type AutomatonTransition,
} from "./engine.js";

export type RegularProductionRhs =
  | { readonly kind: "epsilon" }
  | { readonly kind: "terminal"; readonly terminal: string }
  | { readonly kind: "unit"; readonly target: string }
  | { readonly kind: "right_linear"; readonly terminal: string; readonly target: string };

export interface RegularProduction {
  readonly id: string;
  readonly line: number;
  readonly lhs: string;
  readonly rhs: RegularProductionRhs;
}

export interface ParsedRegularGrammar {
  readonly startSymbol: string;
  readonly nonTerminals: readonly string[];
  readonly terminals: readonly string[];
  readonly productions: readonly RegularProduction[];
  readonly diagnostics: readonly AutomatonDiagnostic[];
  readonly isValid: boolean;
}

const NON_TERMINAL_RE = /^[A-Z][A-Za-z0-9_']*$/;

function isNonTerminalToken(token: string): boolean {
  return NON_TERMINAL_RE.test(token);
}

function isEpsilonToken(token: string): boolean {
  return token === "ε" || token.toLowerCase() === "eps" || token === '""' || token === "''";
}

function stripComment(line: string): string {
  const hashIdx = line.indexOf("#");
  const slashIdx = line.indexOf("//");
  let cut = line.length;
  if (hashIdx !== -1 && hashIdx < cut) {
    cut = hashIdx;
  }
  if (slashIdx !== -1 && slashIdx < cut) {
    cut = slashIdx;
  }
  return line.slice(0, cut).trim();
}

/**
 * Parses and validates an NRW right-linear regular grammar (Chomsky Type 3).
 * Accepts rules of the form:
 * - `A -> a B` (terminal + non-terminal)
 * - `A -> a` (single terminal)
 * - `A -> B` (unit non-terminal rule)
 * - `A -> ε` / `eps` / `""` (empty word)
 *
 * Rejects context-free (Type 2) rules such as `S -> a S b` or left-linear rules `S -> A a`
 * with didactic German error messages and 1-based line numbers.
 */
export function parseRegularGrammar(
  text: string,
  filePath = "grammar.txt",
): ParsedRegularGrammar {
  const diagnostics: AutomatonDiagnostic[] = [];
  const productions: RegularProduction[] = [];
  const nonTerminalSet = new Set<string>();
  const terminalSet = new Set<string>();
  let startSymbol = "";
  let diagCounter = 0;

  const pushError = (code: string, messageDe: string, line: number, excerpt?: string): void => {
    diagCounter += 1;
    const targetRef: TargetRefV1 = {
      kind: "automaton_element",
      filePath,
      elementKind: "production",
      elementId: `line-${line}`,
      ...(excerpt !== undefined ? { excerpt } : {}),
    };
    diagnostics.push({
      id: `gram-${diagCounter}`,
      severity: "error",
      code,
      messageDe: `Zeile ${line}: ${messageDe}`,
      targetRef,
    });
  };

  const rawLines = text.split(/\r?\n/);

  outer: for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNum = idx + 1;
    const cleaned = stripComment(rawLines[idx]!);
    if (cleaned.length === 0) {
      continue;
    }

    const arrowMatch = cleaned.match(/^(.*?)\s*(?:->|→)\s*(.*)$/);
    if (arrowMatch === null) {
      pushError(
        "grammar_missing_arrow",
        "Erwartet eine Produktionsregel mit „->“ oder „→“ (z. B. S -> a A | ε).",
        lineNum,
        cleaned,
      );
      continue;
    }

    const lhs = arrowMatch[1]!.trim();
    const rhsRaw = arrowMatch[2]!.trim();

    if (!isNonTerminalToken(lhs)) {
      pushError(
        "grammar_invalid_lhs",
        `Ungültiges Nichtterminal „${lhs}“ auf der linken Seite (muss mit einem Großbuchstaben beginnen, z. B. S, A, Q1).`,
        lineNum,
        cleaned,
      );
      continue;
    }

    if (startSymbol.length === 0) {
      startSymbol = lhs;
    }
    nonTerminalSet.add(lhs);

    if (rhsRaw.length === 0) {
      pushError(
        "grammar_empty_rhs",
        "Die rechte Seite der Produktion darf nicht leer sein (nutze ε für das leere Wort).",
        lineNum,
        cleaned,
      );
      continue;
    }

    const alternatives = rhsRaw.split("|").map((alt) => alt.trim());
    for (const alt of alternatives) {
      if (productions.length >= MAX_GRAMMAR_RULES) {
        pushError(
          "grammar_rule_limit_exceeded",
          `Maximale Anzahl an Produktionsregeln (${MAX_GRAMMAR_RULES}) überschritten.`,
          lineNum,
          alt,
        );
        break outer;
      }

      if (alt.length === 0) {
        pushError(
          "grammar_empty_alternative",
          "Leere Alternative neben „|“ (nutze ε für das leere Wort).",
          lineNum,
          cleaned,
        );
        continue;
      }

      if (isEpsilonToken(alt)) {
        productions.push({
          id: `p${productions.length}`,
          line: lineNum,
          lhs,
          rhs: { kind: "epsilon" },
        });
        continue;
      }

      let tokens = alt.split(/\s+/).filter((t) => t.length > 0);

      // Support compact 2-character right-linear notation like `aA` (single lowercase/digit terminal + uppercase non-terminal)
      if (tokens.length === 1 && Array.from(tokens[0]!).length >= 2 && !isNonTerminalToken(tokens[0]!)) {
        const compact = tokens[0]!;
        const chars = Array.from(compact);
        const firstChar = chars[0]!;
        const rest = chars.slice(1).join("");
        if (!isNonTerminalToken(firstChar) && isNonTerminalToken(rest)) {
          tokens = [firstChar, rest];
        } else if (
          compact.toLowerCase().startsWith("eps") &&
          compact.length > 3 &&
          isNonTerminalToken(compact.slice(3))
        ) {
          tokens = [compact.slice(0, 3), compact.slice(3)];
        }
      }

      if (tokens.length === 1) {
        const tok = tokens[0]!;
        if (isNonTerminalToken(tok)) {
          nonTerminalSet.add(tok);
          productions.push({
            id: `p${productions.length}`,
            line: lineNum,
            lhs,
            rhs: { kind: "unit", target: tok },
          });
        } else if (Array.from(tok).length === 1) {
          terminalSet.add(tok);
          productions.push({
            id: `p${productions.length}`,
            line: lineNum,
            lhs,
            rhs: { kind: "terminal", terminal: tok },
          });
        } else {
          pushError(
            "grammar_not_right_linear",
            `„${alt}“ ist keine gültige rechtslineare Produktion (erlaubt: a B, a, B oder ε).`,
            lineNum,
            alt,
          );
        }
      } else if (tokens.length === 2) {
        const first = tokens[0]!;
        const second = tokens[1]!;

        if (isEpsilonToken(first) || isEpsilonToken(second)) {
          pushError(
            "grammar_epsilon_as_terminal",
            `Das leere Wort „ε“ darf nicht als Terminal in „${alt}“ stehen – nutze ε allein oder eine Einheitsregel (${second}).`,
            lineNum,
            alt,
          );
        } else if (isNonTerminalToken(first) && !isNonTerminalToken(second)) {
          pushError(
            "grammar_left_linear_rejected",
            `Linkslineare Produktion „${alt}“ ist nicht erlaubt – bitte rechtslineare Form (z. B. a B) verwenden.`,
            lineNum,
            alt,
          );
        } else if (isNonTerminalToken(first) && isNonTerminalToken(second)) {
          pushError(
            "grammar_not_right_linear",
            `Zwei Nichtterminale „${alt}“ sind in einer regulären Grammatik (Typ 3) nicht erlaubt.`,
            lineNum,
            alt,
          );
        } else if (!isNonTerminalToken(first) && Array.from(first).length === 1 && isNonTerminalToken(second)) {
          terminalSet.add(first);
          nonTerminalSet.add(second);
          productions.push({
            id: `p${productions.length}`,
            line: lineNum,
            lhs,
            rhs: { kind: "right_linear", terminal: first, target: second },
          });
        } else {
          pushError(
            "grammar_not_right_linear",
            `„${alt}“ verletzt die rechtslineare Form (Typ 3): erwartet genau ein Terminal gefolgt von einem Nichtterminal (z. B. a B).`,
            lineNum,
            alt,
          );
        }
      } else {
        pushError(
          "grammar_not_regular",
          `„${alt}“ ist nicht regulär (Typ 3) – kontextfreie Regeln wie „a S b“ sind hier nicht zulässig.`,
          lineNum,
          alt,
        );
      }
    }
  }

  if (productions.length === 0 && diagnostics.length === 0) {
    pushError(
      "grammar_empty",
      "Die Grammatik enthält noch keine Produktionsregeln.",
      1,
    );
  }

  const nonTerminals = [...nonTerminalSet];
  const terminals = [...terminalSet].sort();

  return {
    startSymbol,
    nonTerminals,
    terminals,
    productions,
    diagnostics,
    isValid: diagnostics.length === 0 && productions.length > 0,
  };
}

/**
 * Structured limit error thrown when a grammar requires more states than `MAX_INPUT_STATES`.
 */
export class GrammarStateLimitError extends Error {
  readonly code = "state_limit_exceeded" as const;

  constructor(requiredStates: number) {
    super(
      `state_limit_exceeded: Grammatik benötigt ${requiredStates} Zustände (Limit: ${MAX_INPUT_STATES}).`,
    );
    this.name = "GrammarStateLimitError";
  }
}

/**
 * Converts a validated right-linear regular grammar into an equivalent ε-NFA
 * with clean automatic state coordinates.
 * Throws `GrammarStateLimitError` (`code: "state_limit_exceeded"`) if the required
 * state count exceeds `MAX_INPUT_STATES`.
 */
export function grammarToNfa(grammar: ParsedRegularGrammar): AutomatonDocument {
  const needsFinalState = grammar.productions.some((p) => p.rhs.kind === "terminal");
  const finalStateId = "q_end";

  // Put start symbol first so layout places it on the left.
  const orderedNonTerminals = [
    ...(grammar.startSymbol ? [grammar.startSymbol] : []),
    ...grammar.nonTerminals.filter((nt) => nt !== grammar.startSymbol),
  ];

  const totalStates = orderedNonTerminals.length + (needsFinalState ? 1 : 0);
  if (totalStates > MAX_INPUT_STATES) {
    throw new GrammarStateLimitError(totalStates);
  }

  const ntToStateId = new Map<string, string>();
  orderedNonTerminals.forEach((nt, idx) => {
    ntToStateId.set(nt, `g${idx}`);
  });

  const acceptingNts = new Set<string>();
  for (const prod of grammar.productions) {
    if (prod.rhs.kind === "epsilon") {
      acceptingNts.add(prod.lhs);
    }
  }

  const layout = computeAutoLayoutPositions(totalStates);

  const states: AutomatonState[] = orderedNonTerminals.map((nt, idx) => {
    const pos = layout[idx] ?? { x: 140 + idx * 140, y: 180 };
    return {
      id: ntToStateId.get(nt)!,
      label: nt,
      x: pos.x,
      y: pos.y,
      isStart: nt === grammar.startSymbol,
      isAccepting: acceptingNts.has(nt),
    };
  });

  if (needsFinalState) {
    const pos = layout[orderedNonTerminals.length] ?? { x: 460, y: 180 };
    states.push({
      id: finalStateId,
      label: "F",
      x: pos.x,
      y: pos.y,
      isStart: false,
      isAccepting: true,
    });
  }

  const transitions: AutomatonTransition[] = [];
  const seenEdgeKeys = new Set<string>();

  const addTransition = (from: string, to: string, symbol: string): void => {
    const key = `${from}\0${symbol}\0${to}`;
    if (seenEdgeKeys.has(key)) {
      return;
    }
    seenEdgeKeys.add(key);
    transitions.push({
      id: `gt${transitions.length}`,
      from,
      to,
      symbol,
    });
  };

  for (const prod of grammar.productions) {
    const fromId = ntToStateId.get(prod.lhs);
    if (fromId === undefined) {
      continue;
    }
    switch (prod.rhs.kind) {
      case "epsilon":
        // Already represented by marking `fromId` as accepting.
        break;
      case "terminal":
        addTransition(fromId, finalStateId, prod.rhs.terminal);
        break;
      case "unit": {
        const targetId = ntToStateId.get(prod.rhs.target);
        if (targetId !== undefined) {
          addTransition(fromId, targetId, EPSILON);
        }
        break;
      }
      case "right_linear": {
        const targetId = ntToStateId.get(prod.rhs.target);
        if (targetId !== undefined) {
          addTransition(fromId, targetId, prod.rhs.terminal);
        }
        break;
      }
    }
  }

  return {
    schema: "oide.automata.v1",
    kind: "nfa",
    alphabet: grammar.terminals,
    states,
    transitions,
    meta: {
      title: "Automat aus regulärer Grammatik",
    },
  };
}

/**
 * Converts a DFA, NFA, or ε-NFA into an equivalent right-linear regular grammar (Chomsky Type 3).
 * Strips unreachable states first and preserves empty-language semantics (`S -> S`) when the
 * start state has no reachable accepting path, guaranteeing `L(automatonToGrammar(A)) = L(A)`.
 */
export function automatonToGrammar(doc: AutomatonDocument): string {
  if (doc.states.length === 0) {
    return "S -> S\n";
  }

  const startStates = doc.states.filter((s) => s.isStart);
  if (startStates.length === 0) {
    return "S -> S\n";
  }

  // BFS from start states to strip unreachable states (prevents unreachable accepting states
  // from polluting the grammar or turning an empty-language automaton into a non-empty grammar).
  const stateById = new Map(doc.states.map((s) => [s.id, s]));
  const adj = new Map<string, string[]>();
  for (const t of doc.transitions) {
    if (!stateById.has(t.from) || !stateById.has(t.to)) {
      continue;
    }
    let list = adj.get(t.from);
    if (list === undefined) {
      list = [];
      adj.set(t.from, list);
    }
    list.push(t.to);
  }

  const reachableIds = new Set<string>();
  const bfsQueue: string[] = [];
  for (const st of startStates) {
    if (!reachableIds.has(st.id)) {
      reachableIds.add(st.id);
      bfsQueue.push(st.id);
    }
  }
  let head = 0;
  while (head < bfsQueue.length) {
    const cur = bfsQueue[head]!;
    head += 1;
    const neighbors = adj.get(cur);
    if (neighbors === undefined) {
      continue;
    }
    for (const nxt of neighbors) {
      if (!reachableIds.has(nxt)) {
        reachableIds.add(nxt);
        bfsQueue.push(nxt);
      }
    }
  }

  const reachableStates = doc.states.filter((s) => reachableIds.has(s.id));
  const reachableStartStates = reachableStates.filter((s) => s.isStart);
  const hasReachableAccepting = reachableStates.some((s) => s.isAccepting);

  // If no accepting state is reachable from any start state, L(A) = ∅.
  if (!hasReachableAccepting) {
    return "S -> S\n";
  }

  const multiStart = reachableStartStates.length > 1;
  const singleStartId = reachableStartStates.length === 1 ? reachableStartStates[0]!.id : null;

  const stateToNt = new Map<string, string>();
  const usedNames = new Set<string>();

  if (multiStart) {
    usedNames.add("S");
  }

  let fallbackCounter = 0;
  const assignName = (state: AutomatonState): string => {
    if (state.id === singleStartId && !usedNames.has("S")) {
      usedNames.add("S");
      return "S";
    }
    const sanitized = state.label.replace(/[^A-Za-z0-9_]/g, "");
    if (sanitized.length > 0 && /^[A-Z]/.test(sanitized) && !usedNames.has(sanitized)) {
      usedNames.add(sanitized);
      return sanitized;
    }
    while (true) {
      const candidate = `Q${fallbackCounter}`;
      fallbackCounter += 1;
      if (!usedNames.has(candidate)) {
        usedNames.add(candidate);
        return candidate;
      }
    }
  };

  // Assign start state(s) first so `S` is always the first production rule.
  const orderedStates = [
    ...reachableStartStates,
    ...reachableStates.filter((s) => !s.isStart),
  ];

  for (const state of orderedStates) {
    stateToNt.set(state.id, assignName(state));
  }

  const rulesByLhs = new Map<string, string[]>();
  const addRule = (lhs: string, rhs: string): void => {
    let list = rulesByLhs.get(lhs);
    if (list === undefined) {
      list = [];
      rulesByLhs.set(lhs, list);
    }
    if (!list.includes(rhs)) {
      list.push(rhs);
    }
  };

  if (multiStart) {
    for (const st of reachableStartStates) {
      addRule("S", stateToNt.get(st.id)!);
    }
  }

  for (const t of doc.transitions) {
    if (!reachableIds.has(t.from) || !reachableIds.has(t.to)) {
      continue;
    }
    const fromNt = stateToNt.get(t.from);
    const toNt = stateToNt.get(t.to);
    if (fromNt === undefined || toNt === undefined) {
      continue;
    }
    const sym = normalizeTransitionSymbol(t.symbol);
    if (sym === EPSILON) {
      addRule(fromNt, toNt);
    } else {
      addRule(fromNt, `${sym} ${toNt}`);
    }
  }

  for (const state of orderedStates) {
    if (state.isAccepting) {
      const nt = stateToNt.get(state.id)!;
      addRule(nt, "ε");
    }
  }

  const lines: string[] = [];
  if (multiStart) {
    const startRhs = rulesByLhs.get("S") ?? [];
    if (startRhs.length > 0) {
      lines.push(`S -> ${startRhs.join(" | ")}`);
    }
  }

  for (const state of orderedStates) {
    const nt = stateToNt.get(state.id)!;
    const rhsList = rulesByLhs.get(nt);
    if (rhsList !== undefined && rhsList.length > 0) {
      lines.push(`${nt} -> ${rhsList.join(" | ")}`);
    }
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "S -> S\n";
}
