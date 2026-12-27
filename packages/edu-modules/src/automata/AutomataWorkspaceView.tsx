import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import {
  AdaptiveTabBar,
  CheckIcon,
  CloseIcon,
  DiagramViewport,
  StepBackIcon,
  StepForwardIcon,
  type AdaptiveTabItem,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import {
  EPSILON,
  checkEquivalence,
  evaluateWordTests,
  formatTransitionSymbol,
  minimizeDfa,
  nfaToDfa,
  normalizeTransitionSymbol,
  parseAutomatonDocument,
  serializeAutomatonDocument,
  simulateWord,
  validateAutomatonDocument,
  type AutomatonDocument,
  type AutomatonKind,
  type AutomatonState,
  type AutomatonTransition,
  type EquivalenceCheckResult,
  type WordTestBatchReport,
} from "./engine.js";
import {
  automatonToGrammar,
  grammarToNfa,
  parseRegularGrammar,
} from "./grammar.js";
import {
  AUTOMATA_PRESETS,
  getAutomataPreset,
  type AutomataPresetId,
} from "./examples.js";

export type AutomataInspectorTab = "simulator" | "table" | "transform" | "grammar";

export interface AutomataWorkspaceViewProps {
  readonly source: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  readonly referenceDocument?: AutomatonDocument;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Simulator/Table/Transform/Grammar into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

const NODE_RADIUS = 28;
const ACCEPT_INNER_RADIUS = 22;
/** Smaller pointer movements (screen pixels) on a state are a click, not a drag. */
const DRAG_THRESHOLD_PX = 4;

interface GroupedEdge {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly transitions: readonly AutomatonTransition[];
  readonly label: string;
  readonly hasReverse: boolean;
}

function groupTransitions(transitions: readonly AutomatonTransition[]): readonly GroupedEdge[] {
  const byPair = new Map<string, AutomatonTransition[]>();
  const pairSet = new Set<string>();

  for (const t of transitions) {
    const key = `${t.from}\0${t.to}`;
    pairSet.add(key);
    let list = byPair.get(key);
    if (list === undefined) {
      list = [];
      byPair.set(key, list);
    }
    list.push(t);
  }

  const grouped: GroupedEdge[] = [];
  for (const [key, list] of byPair.entries()) {
    const first = list[0]!;
    const reverseKey = `${first.to}\0${first.from}`;
    const symbols = [...new Set(list.map((t) => formatTransitionSymbol(t.symbol)))].sort();
    grouped.push({
      key,
      from: first.from,
      to: first.to,
      transitions: list,
      label: symbols.join(", "),
      hasReverse: first.from !== first.to && pairSet.has(reverseKey),
    });
  }

  return grouped;
}

function computeEdgeGeometry(
  fromState: AutomatonState,
  toState: AutomatonState,
  hasReverse: boolean,
): { readonly pathD: string; readonly labelX: number; readonly labelY: number } {
  if (fromState.id === toState.id) {
    // Crisp top self-loop arc
    const startX = fromState.x - 14;
    const startY = fromState.y - NODE_RADIUS + 3;
    const endX = fromState.x + 14;
    const endY = fromState.y - NODE_RADIUS + 3;
    const ctrl1X = fromState.x - 36;
    const ctrl1Y = fromState.y - NODE_RADIUS - 54;
    const ctrl2X = fromState.x + 36;
    const ctrl2Y = fromState.y - NODE_RADIUS - 54;
    return {
      pathD: `M ${startX} ${startY} C ${ctrl1X} ${ctrl1Y}, ${ctrl2X} ${ctrl2Y}, ${endX} ${endY}`,
      labelX: fromState.x,
      labelY: fromState.y - NODE_RADIUS - 44,
    };
  }

  const dx = toState.x - fromState.x;
  const dy = toState.y - fromState.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;

  // Normal vector for curved bidirectional edges
  const nx = -uy;
  const ny = ux;
  const curveOffset = hasReverse ? 28 : 0;

  const midX = (fromState.x + toState.x) / 2 + nx * curveOffset;
  const midY = (fromState.y + toState.y) / 2 + ny * curveOffset;

  // Compute exit/entry points along circle boundary toward control point
  const startDx = midX - fromState.x;
  const startDy = midY - fromState.y;
  const startLen = Math.hypot(startDx, startDy) || 1;
  const sx = fromState.x + (startDx / startLen) * NODE_RADIUS;
  const sy = fromState.y + (startDy / startLen) * NODE_RADIUS;

  const endDx = toState.x - midX;
  const endDy = toState.y - midY;
  const endLen = Math.hypot(endDx, endDy) || 1;
  const ex = toState.x - (endDx / endLen) * (NODE_RADIUS + 4);
  const ey = toState.y - (endDy / endLen) * (NODE_RADIUS + 4);

  const labelOffset = hasReverse ? 14 : -12;
  const labelX = (fromState.x + toState.x) / 2 + nx * (curveOffset * 0.65 + labelOffset);
  const labelY = (fromState.y + toState.y) / 2 + ny * (curveOffset * 0.65 + labelOffset);

  if (hasReverse) {
    return {
      pathD: `M ${sx} ${sy} Q ${midX} ${midY}, ${ex} ${ey}`,
      labelX,
      labelY,
    };
  }

  return {
    pathD: `M ${sx} ${sy} L ${ex} ${ey}`,
    labelX,
    labelY,
  };
}

export interface AutomatonViewBox {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes a tight padded SVG viewBox covering all states, start arrows,
 * self-loop arcs, curved bidirectional edges, and edge labels so the entire
 * automaton fits cleanly inside any viewport size or aspect ratio (Issue #105).
 */
export function computeAutomatonViewBox(
  states: readonly AutomatonState[],
  transitions: readonly AutomatonTransition[],
  padding = 24,
): AutomatonViewBox {
  if (states.length === 0) {
    return { minX: 0, minY: 0, width: 320, height: 200 };
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const includePoint = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  const stateMap = new Map<string, AutomatonState>();
  for (const s of states) {
    stateMap.set(s.id, s);
    const leftExtra = s.isStart ? NODE_RADIUS + 42 : NODE_RADIUS + 6;
    includePoint(s.x - leftExtra, s.y - NODE_RADIUS - 6);
    includePoint(s.x + NODE_RADIUS + 6, s.y + NODE_RADIUS + 6);
  }

  const grouped = groupTransitions(transitions);
  for (const edge of grouped) {
    const fromState = stateMap.get(edge.from);
    const toState = stateMap.get(edge.to);
    if (fromState === undefined || toState === undefined) {
      continue;
    }
    const geom = computeEdgeGeometry(fromState, toState, edge.hasReverse);
    const labelHalfW = Math.max(16, edge.label.length * 4.5);
    includePoint(geom.labelX - labelHalfW, geom.labelY - 14);
    includePoint(geom.labelX + labelHalfW, geom.labelY + 14);

    if (fromState.id === toState.id) {
      // Self-loop cubic Bezier control envelope above the node
      includePoint(fromState.x - 38, fromState.y - NODE_RADIUS - 58);
      includePoint(fromState.x + 38, fromState.y - NODE_RADIUS);
    } else if (edge.hasReverse) {
      const dx = toState.x - fromState.x;
      const dy = toState.y - fromState.y;
      const dist = Math.hypot(dx, dy) || 1;
      const nx = -dy / dist;
      const ny = dx / dist;
      const midX = (fromState.x + toState.x) / 2 + nx * 28;
      const midY = (fromState.y + toState.y) / 2 + ny * 28;
      includePoint(midX, midY);
    }
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return { minX: 0, minY: 0, width: 320, height: 200 };
  }

  minX -= padding;
  minY -= padding;
  maxX += padding;
  maxY += padding;

  const rawWidth = maxX - minX;
  const rawHeight = maxY - minY;
  const targetWidth = Math.max(200, rawWidth);
  const targetHeight = Math.max(140, rawHeight);

  if (targetWidth > rawWidth) {
    const extra = (targetWidth - rawWidth) / 2;
    minX -= extra;
  }
  if (targetHeight > rawHeight) {
    const extra = (targetHeight - rawHeight) / 2;
    minY -= extra;
  }

  return {
    minX: Math.floor(minX),
    minY: Math.floor(minY),
    width: Math.ceil(targetWidth),
    height: Math.ceil(targetHeight),
  };
}

/**
 * Interactive Q1/Q2 Automata & Regular Grammar Workbench (`@oide/edu-modules/automata`).
 * Zero `innerHTML`, zero external CDNs, zero local browser storage.
 */
export function AutomataWorkspaceView({
  source,
  readOnly = false,
  referenceDocument,
  onChange,
  onSecondarySlotChange,
}: AutomataWorkspaceViewProps) {
  const parsed = useMemo(() => parseAutomatonDocument(source), [source]);
  const doc = parsed.ok ? parsed.doc : parsed.fallback;

  const [activeTab, setActiveTab] = useState<AutomataInspectorTab>("simulator");
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback((tab: AutomataInspectorTab, revealOnCompact = true) => {
    setActiveTab(tab);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
  }, []);
  const [selectedPresetId, setSelectedPresetId] = useState<AutomataPresetId>("even-ones-dfa");
  const [selectedStateId, setSelectedStateId] = useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);

  // Word simulator state
  const [inputWord, setInputWord] = useState<string>("101101");
  const [stepIndex, setStepIndex] = useState<number>(0);
  const [batchReport, setBatchReport] = useState<WordTestBatchReport | null>(null);

  // Transition creator state
  const [newFrom, setNewFrom] = useState<string>("");
  const [newTo, setNewTo] = useState<string>("");
  const [newSymbol, setNewSymbol] = useState<string>("");
  const [alphabetInput, setAlphabetInput] = useState<string>(doc.alphabet.join(", "));
  const [transitionFormOpen, setTransitionFormOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerHeight > 460 : true,
  );
  const wasCompactLandscapeRef = useRef<boolean>(
    typeof window !== "undefined" ? window.innerHeight <= 460 : false,
  );

  // Auto-collapse transition creator when rotating into very short landscape height (#105)
  // while keeping it 1-tap reachable and respecting manual toggle.
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleResize = () => {
      const compactNow = window.innerHeight <= 460;
      if (compactNow !== wasCompactLandscapeRef.current) {
        wasCompactLandscapeRef.current = compactNow;
        if (compactNow) {
          setTransitionFormOpen(false);
        }
      }
    };
    window.addEventListener("resize", handleResize, { passive: true });
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  // Transformation & proof feedback
  const [transformMessage, setTransformMessage] = useState<string | null>(null);
  const [transformError, setTransformError] = useState<string | null>(null);
  const [lastPartition, setLastPartition] = useState<readonly (readonly string[])[] | null>(null);
  const [equivResult, setEquivResult] = useState<EquivalenceCheckResult | null>(null);

  // Grammar editor state
  const [grammarDraft, setGrammarDraft] = useState<string>(
    doc.grammarText ?? automatonToGrammar(doc),
  );
  const lastDocGrammarTextRef = useRef<string | undefined>(doc.grammarText);

  // Drag state for repositioning SVG state circles
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragStateRef = useRef<{
    readonly stateId: string;
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    hasMoved: boolean;
  } | null>(null);

  useEffect(() => {
    setAlphabetInput(doc.alphabet.join(", "));
    if (doc.states.length > 0) {
      setNewFrom((prev) => (doc.states.some((s) => s.id === prev) ? prev : doc.states[0]!.id));
      setNewTo((prev) => (doc.states.some((s) => s.id === prev) ? prev : doc.states[0]!.id));
    }
    if (doc.grammarText !== lastDocGrammarTextRef.current) {
      lastDocGrammarTextRef.current = doc.grammarText;
      if (doc.grammarText !== undefined && doc.grammarText.length > 0) {
        setGrammarDraft(doc.grammarText);
      }
    }
  }, [doc]);

  const emitDoc = useCallback(
    (next: AutomatonDocument) => {
      if (readOnly) {
        return;
      }
      onChange?.(serializeAutomatonDocument(next));
    },
    [onChange, readOnly],
  );

  const diagnostics = useMemo(() => validateAutomatonDocument(doc), [doc]);
  const trace = useMemo(() => simulateWord(doc, inputWord), [doc, inputWord]);

  const clampedStepIndex = Math.max(0, Math.min(stepIndex, Math.max(0, trace.steps.length - 1)));
  const currentStep = trace.steps[clampedStepIndex] ?? null;

  const activeStateSet = useMemo(
    () => new Set(currentStep?.activeStateIds ?? []),
    [currentStep],
  );
  const traversedEdgeSet = useMemo(
    () => new Set(currentStep?.traversedEdgeIds ?? []),
    [currentStep],
  );

  const stateById = useMemo(
    () => new Map(doc.states.map((s) => [s.id, s])),
    [doc.states],
  );

  const groupedEdges = useMemo(
    () => groupTransitions(doc.transitions),
    [doc.transitions],
  );

  const parsedGrammar = useMemo(
    () => parseRegularGrammar(grammarDraft),
    [grammarDraft],
  );

  const activePreset = useMemo(
    () => getAutomataPreset(selectedPresetId),
    [selectedPresetId],
  );
  const effectiveReference = referenceDocument ?? activePreset.referenceDocument;

  const svgViewBox = useMemo(
    () => computeAutomatonViewBox(doc.states, doc.transitions),
    [doc.states, doc.transitions],
  );

  // Graph editing actions
  const handleSelectPreset = useCallback(
    (presetId: AutomataPresetId) => {
      const preset = getAutomataPreset(presetId);
      setSelectedPresetId(presetId);
      setInputWord(preset.sampleWord);
      setStepIndex(0);
      setBatchReport(null);
      setEquivResult(null);
      setLastPartition(null);
      setTransformMessage(null);
      setTransformError(null);
      setSelectedStateId(null);
      setSelectedEdgeKey(null);
      setGrammarDraft(preset.document.grammarText ?? automatonToGrammar(preset.document));
      const preservedOptOut = doc.meta?.showcaseOptOut;
      emitDoc({
        ...preset.document,
        meta: {
          ...(preset.document.meta ?? {}),
          ...(preservedOptOut !== undefined ? { showcaseOptOut: preservedOptOut } : {}),
        },
      });
    },
    [doc.meta?.showcaseOptOut, emitDoc],
  );

  const handleKindChange = useCallback(
    (nextKind: AutomatonKind) => {
      emitDoc({ ...doc, kind: nextKind });
    },
    [doc, emitDoc],
  );

  const handleApplyAlphabet = useCallback(() => {
    const syms = alphabetInput
      .split(/[,\s]+/)
      .map(normalizeTransitionSymbol)
      .filter((s) => s !== EPSILON);
    const unique = [...new Set(syms)];
    emitDoc({ ...doc, alphabet: unique });
  }, [alphabetInput, doc, emitDoc]);

  const handleAddState = useCallback(() => {
    let idx = doc.states.length;
    while (doc.states.some((s) => s.id === `q${idx}`)) {
      idx += 1;
    }
    const id = `q${idx}`;
    const newState: AutomatonState = {
      id,
      label: id,
      x: 120 + (idx % 5) * 120,
      y: 120 + Math.floor(idx / 5) * 110,
      isStart: doc.states.length === 0,
      isAccepting: false,
    };
    emitDoc({ ...doc, states: [...doc.states, newState] });
    setSelectedStateId(id);
  }, [doc, emitDoc]);

  const handleToggleStart = useCallback(
    (stateId: string) => {
      const nextStates = doc.states.map((s) => {
        if (s.id === stateId) {
          return { ...s, isStart: !s.isStart };
        }
        // In DFA mode, keep at most one start state automatically
        if (doc.kind === "dfa" && !doc.states.find((x) => x.id === stateId)?.isStart) {
          return { ...s, isStart: false };
        }
        return s;
      });
      emitDoc({ ...doc, states: nextStates });
    },
    [doc, emitDoc],
  );

  const handleToggleAccepting = useCallback(
    (stateId: string) => {
      const nextStates = doc.states.map((s) =>
        s.id === stateId ? { ...s, isAccepting: !s.isAccepting } : s,
      );
      emitDoc({ ...doc, states: nextStates });
    },
    [doc, emitDoc],
  );

  const handleDeleteState = useCallback(
    (stateId: string) => {
      const nextStates = doc.states.filter((s) => s.id !== stateId);
      const nextTransitions = doc.transitions.filter(
        (t) => t.from !== stateId && t.to !== stateId,
      );
      emitDoc({ ...doc, states: nextStates, transitions: nextTransitions });
      setSelectedStateId(null);
    },
    [doc, emitDoc],
  );

  const handleAddTransition = useCallback(() => {
    if (!newFrom || !newTo) {
      return;
    }
    const sym = normalizeTransitionSymbol(newSymbol);
    const exists = doc.transitions.some(
      (t) => t.from === newFrom && t.to === newTo && t.symbol === sym,
    );
    if (exists) {
      return;
    }
    const nextAlphabet =
      sym !== EPSILON && !doc.alphabet.includes(sym)
        ? [...doc.alphabet, sym]
        : doc.alphabet;

    let tid = doc.transitions.length;
    while (doc.transitions.some((t) => t.id === `t${tid}`)) {
      tid += 1;
    }

    emitDoc({
      ...doc,
      alphabet: nextAlphabet,
      transitions: [
        ...doc.transitions,
        { id: `t${tid}`, from: newFrom, to: newTo, symbol: sym },
      ],
    });
    setNewSymbol("");
  }, [doc, emitDoc, newFrom, newSymbol, newTo]);

  const handleDeleteTransition = useCallback(
    (transitionId: string) => {
      emitDoc({
        ...doc,
        transitions: doc.transitions.filter((t) => t.id !== transitionId),
      });
    },
    [doc, emitDoc],
  );

  // Pointer drag handlers for SVG state circles (coordinate-mapped via CTM)
  const handleNodePointerDown = useCallback(
    (stateId: string, event: PointerEvent) => {
      event.stopPropagation();
      setSelectedStateId(stateId);
      setSelectedEdgeKey(null);
      if (readOnly) {
        return;
      }
      dragStateRef.current = {
        stateId,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        hasMoved: false,
      };
      const target = event.currentTarget as SVGGElement | null;
      if (target !== null && typeof target.setPointerCapture === "function") {
        target.setPointerCapture(event.pointerId);
      }
    },
    [readOnly],
  );

  const handleNodePointerMove = useCallback(
    (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId || readOnly) {
        return;
      }
      event.stopPropagation();
      // Selecting a state opens its tool row and shifts the diagram below the pointer,
      // so a click with a slightly moving pointer must not count as a drag.
      if (!drag.hasMoved) {
        const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
        if (distance < DRAG_THRESHOLD_PX) {
          return;
        }
        drag.hasMoved = true;
      }
      const svg = svgRef.current;
      if (svg === null) {
        return;
      }
      const ctm = svg.getScreenCTM();
      if (ctm === null) {
        return;
      }
      const pt = svg.createSVGPoint();
      pt.x = event.clientX;
      pt.y = event.clientY;
      const svgPt = pt.matrixTransform(ctm.inverse());

      const nextX = Math.max(40, Math.round(svgPt.x));
      const nextY = Math.max(40, Math.round(svgPt.y));

      const nextStates = doc.states.map((s) =>
        s.id === drag.stateId ? { ...s, x: nextX, y: nextY } : s,
      );
      emitDoc({ ...doc, states: nextStates });
    },
    [doc, emitDoc, readOnly],
  );

  const handleNodePointerUp = useCallback((event: PointerEvent) => {
    if (dragStateRef.current?.pointerId === event.pointerId) {
      event.stopPropagation();
      dragStateRef.current = null;
    }
  }, []);

  // Transformation & proof actions
  const handleNfaToDfa = useCallback(() => {
    setTransformError(null);
    setTransformMessage(null);
    const res = nfaToDfa(doc);
    if (!res.ok) {
      setTransformError(res.messageDe);
      return;
    }
    emitDoc(res.dfa);
    setLastPartition(null);
    setTransformMessage(
      `Potenzmengenkonstruktion erfolgreich: ${res.dfa.states.length} DEA-Zustände erzeugt.`,
    );
  }, [doc, emitDoc]);

  const handleMinimizeDfa = useCallback(() => {
    setTransformError(null);
    setTransformMessage(null);
    const res = minimizeDfa(doc);
    if (!res.ok) {
      setTransformError(res.messageDe);
      return;
    }
    emitDoc(res.dfa);
    setLastPartition(res.partitionLabels);
    setTransformMessage(
      `Hopcroft-Minimierung erfolgreich: ${res.dfa.states.length} minimale Äquivalenzklassen.`,
    );
  }, [doc, emitDoc]);

  const handleCheckEquivalence = useCallback(() => {
    setTransformError(null);
    const res = checkEquivalence(doc, effectiveReference);
    setEquivResult(res);
  }, [doc, effectiveReference]);

  const handleAutomatonToGrammar = useCallback(() => {
    const generated = automatonToGrammar(doc);
    setGrammarDraft(generated);
    emitDoc({ ...doc, grammarText: generated });
    requestPanelTab("grammar");
    setTransformMessage("Rechtslineare Grammatik (Typ 3) aus dem aktuellen Automaten erzeugt.");
  }, [doc, emitDoc, requestPanelTab]);

  const handleGrammarToAutomaton = useCallback(() => {
    if (!parsedGrammar.isValid) {
      return;
    }
    setTransformError(null);
    try {
      const generatedNfa = grammarToNfa(parsedGrammar);
      const preservedOptOut = doc.meta?.showcaseOptOut;
      emitDoc({
        ...generatedNfa,
        grammarText: grammarDraft,
        meta: {
          ...(generatedNfa.meta ?? {}),
          ...(preservedOptOut !== undefined ? { showcaseOptOut: preservedOptOut } : {}),
        },
      });
      setStepIndex(0);
      setTransformMessage(
        `ε-NEA mit ${generatedNfa.states.length} Zuständen aus der Grammatik erzeugt.`,
      );
    } catch (err) {
      setTransformError(err instanceof Error ? err.message : String(err));
    }
  }, [doc.meta?.showcaseOptOut, emitDoc, grammarDraft, parsedGrammar]);

  const handleRunBatchTests = useCallback(() => {
    const report = evaluateWordTests(doc, activePreset.tests);
    setBatchReport(report);
  }, [activePreset.tests, doc]);

  const selectedState = selectedStateId !== null ? (stateById.get(selectedStateId) ?? null) : null;
  const selectedEdge =
    selectedEdgeKey !== null
      ? (groupedEdges.find((e) => e.key === selectedEdgeKey) ?? null)
      : null;

  // Transition matrix lookup for delta table
  const tableSymbols = useMemo(() => {
    const base = [...doc.alphabet];
    if (doc.kind === "nfa") {
      base.push(EPSILON);
    }
    return base;
  }, [doc.alphabet, doc.kind]);

  const wordChars = useMemo(() => [...inputWord], [inputWord]);

  const renderSimulatorTab = useCallback(
    () => (
      <div class="oide-stack">
        <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", flex: 1, fontSize: "13px" }}>
            <span>Wort w:</span>
            <input
              type="text"
              aria-label="Eingabewort für Simulation"
              value={inputWord}
              placeholder="z. B. 1011 (leer = ε)"
              onInput={(e) => {
                setInputWord(e.currentTarget.value);
                setStepIndex(0);
              }}
              class="oide-code oide-toolbar-input"
              style={{ flex: 1, minWidth: "110px", height: "30px" }}
            />
          </label>
          <span
            role="status"
            class={`oide-status-pill ${trace.accepted ? "oide-status-pill--ok" : "oide-status-pill--error"}`}
          >
            {trace.error ? (
              `Fehler: ${trace.error}`
            ) : trace.accepted ? (
              <>
                <CheckIcon size={12} />
                <span>Akzeptiert</span>
              </>
            ) : (
              <>
                <CloseIcon size={12} />
                <span>Abgelehnt</span>
              </>
            )}
          </span>
        </div>

        {/* Step controls */}
        <div class="oide-toolbar" style={{ padding: 0 }}>
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--icon"
            aria-label="Zum Anfang"
            onClick={() => setStepIndex(0)}
          >
            <StepBackIcon size={13} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Schritt zurück"
            onClick={() => setStepIndex((prev) => Math.max(0, prev - 1))}
          >
            <StepBackIcon size={12} />
            <span>−1</span>
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Schritt vor"
            onClick={() =>
              setStepIndex((prev) => Math.min(Math.max(0, trace.steps.length - 1), prev + 1))
            }
          >
            <span>+1</span>
            <StepForwardIcon size={12} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--icon"
            aria-label="Zum Ende"
            onClick={() => setStepIndex(Math.max(0, trace.steps.length - 1))}
          >
            <StepForwardIcon size={13} />
          </button>
          <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginLeft: "4px", whiteSpace: "nowrap" }}>
            {clampedStepIndex} / {Math.max(0, trace.steps.length - 1)}
          </span>
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            style={{ marginLeft: "auto" }}
            onClick={handleRunBatchTests}
          >
            Alle testen
          </button>
        </div>

        {/* Visual tape */}
        <div
          aria-label="Eingabeband"
          class="oide-code"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "4px",
            padding: "8px",
            background: "var(--oide-surface-sunken)",
            borderRadius: "var(--oide-radius-sm)",
          }}
        >
          {wordChars.length === 0 ? (
            <span style={{ color: "var(--oide-fg-muted)" }}>ε (leeres Wort)</span>
          ) : (
            wordChars.map((ch, idx) => {
              const isConsumed = idx < clampedStepIndex;
              const isCurrent = idx === clampedStepIndex;
              return (
                <span
                  key={`${idx}-${ch}`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    minWidth: "26px",
                    height: "28px",
                    padding: "0 6px",
                    borderRadius: "4px",
                    border: isCurrent
                      ? "2px solid var(--oide-warning)"
                      : "1px solid var(--oide-border)",
                    background: isCurrent
                      ? "var(--oide-warning-soft)"
                      : isConsumed
                        ? "var(--oide-accent-soft)"
                        : "var(--oide-surface)",
                    fontWeight: isCurrent ? 700 : 500,
                  }}
                >
                  {ch}
                </span>
              );
            })
          )}
        </div>

        {currentStep !== null ? (
          <div style={{ fontSize: "0.85rem" }}>
            <strong>Aktive Zustände:</strong>{" "}
            <span class="oide-code">
              {currentStep.activeStateIds.length > 0
                ? `{${currentStep.activeStateIds
                    .map((id) => stateById.get(id)?.label ?? id)
                    .join(", ")}}`
                : "∅ (kein Folgezustand)"}
            </span>
          </div>
        ) : null}

        {batchReport !== null ? (
          <div
            style={{
              borderTop: "1px solid var(--oide-border)",
              paddingTop: "8px",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <strong>
              Testsuite: {batchReport.passed} / {batchReport.total} bestanden
            </strong>
            {batchReport.results.map((r) => (
              <div
                key={r.index}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "12.5px",
                  color: r.passed ? "var(--oide-success)" : "var(--oide-danger)",
                }}
              >
                {r.passed ? <CheckIcon size={12} /> : <CloseIcon size={12} />}
                <span>{r.messageDe}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    ),
    [batchReport, clampedStepIndex, currentStep, handleRunBatchTests, inputWord, stateById, trace, wordChars],
  );

  const renderTableTab = useCallback(
    () => (
      <div class="oide-stack">
        <div class="oide-table-wrap">
          <table class="oide-table oide-code">
            <thead>
              <tr>
                <th>δ</th>
                {tableSymbols.map((sym) => (
                  <th key={sym === EPSILON ? "__eps__" : sym}>
                    {formatTransitionSymbol(sym)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {doc.states.map((state) => {
                const isRowActive = activeStateSet.has(state.id);
                return (
                  <tr
                    key={state.id}
                    style={{
                      background: isRowActive ? "var(--oide-warning-soft)" : undefined,
                    }}
                  >
                    <td style={{ fontWeight: 700 }}>
                      {state.isStart ? "→ " : ""}
                      {state.label}
                      {state.isAccepting ? " *" : ""}
                    </td>
                    {tableSymbols.map((sym) => {
                      const targets = doc.transitions
                        .filter((t) => t.from === state.id && t.symbol === sym)
                        .map((t) => stateById.get(t.to)?.label ?? t.to);
                      const isMissingDfa = doc.kind === "dfa" && targets.length === 0;
                      const isAmbiguousDfa = doc.kind === "dfa" && targets.length > 1;
                      const isActiveCell =
                        isRowActive &&
                        currentStep?.nextSymbol !== null &&
                        currentStep?.nextSymbol === sym;

                      return (
                        <td
                          key={`${state.id}-${sym === EPSILON ? "__eps__" : sym}`}
                          style={{
                            background: isAmbiguousDfa
                              ? "var(--oide-danger-soft)"
                              : isMissingDfa
                                ? "var(--oide-warning-soft)"
                                : isActiveCell
                                  ? "var(--oide-accent-soft)"
                                  : undefined,
                            color: isAmbiguousDfa
                              ? "var(--oide-danger)"
                              : isMissingDfa
                                ? "var(--oide-warning)"
                                : undefined,
                          }}
                        >
                          {targets.length === 0
                            ? "—"
                            : doc.kind === "dfa"
                              ? targets.join(", ")
                              : `{${targets.join(", ")}}`}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    ),
    [activeStateSet, currentStep?.nextSymbol, doc.kind, doc.states, doc.transitions, stateById, tableSymbols],
  );

  const renderTransformTab = useCallback(
    () => (
      <div class="oide-stack">
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--oide-fg-muted)" }}>
          Formale Transformationen und mathematischer Äquivalenzbeweis (NRW-Abitur Q1/Q2):
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <button
            type="button"
            class="oide-btn"
            disabled={readOnly}
            onClick={handleNfaToDfa}
          >
            NEA → DEA (Potenzmengenkonstruktion)
          </button>
          <button
            type="button"
            class="oide-btn"
            disabled={readOnly}
            onClick={handleMinimizeDfa}
          >
            DEA minimieren (Hopcroft-Algorithmus)
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            onClick={handleCheckEquivalence}
          >
            Äquivalenz gegen Zielsprache prüfen
          </button>
          <button
            type="button"
            class="oide-btn"
            disabled={readOnly}
            onClick={handleAutomatonToGrammar}
          >
            Automat → Reguläre Grammatik (Typ 3)
          </button>
        </div>

        {transformMessage !== null ? (
          <div role="status" class="oide-card oide-card--ok" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <CheckIcon size={13} />
            <span>{transformMessage}</span>
          </div>
        ) : null}

        {transformError !== null ? (
          <div role="alert" class="oide-card oide-card--error" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <CloseIcon size={13} />
            <span>{transformError}</span>
          </div>
        ) : null}

        {lastPartition !== null ? (
          <div style={{ fontSize: "0.84rem" }}>
            <strong>Äquivalenzklassen:</strong>
            <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
              {lastPartition.map((cls, i) => (
                <li key={i} class="oide-code">
                  q{i} = &#123;{cls.join(", ")}&#125;
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {equivResult !== null ? (
          <div
            role="status"
            class={`oide-card ${equivResult.equivalent ? "oide-card--ok" : "oide-card--error"}`}
          >
            {equivResult.equivalent ? (
              <>
                <strong style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <CheckIcon size={13} />
                  <span>Äquivalenz bewiesen: L(A) = L(B)</span>
                </strong>
                <div>
                  Produktautomat vollständig geprüft ({equivResult.checkedPairs} Zustandspaare, Σ ={" "}
                  &#123;{equivResult.unifiedAlphabet.join(", ")}&#125;).
                </div>
              </>
            ) : "error" in equivResult ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                <CloseIcon size={13} />
                <span>{equivResult.messageDe}</span>
              </span>
            ) : (
              <>
                <strong style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <CloseIcon size={13} />
                  <span>Nicht äquivalent</span>
                </strong>
                <div>
                  Kürzestes Gegenbeispiel:{" "}
                  <code class="oide-code">
                    {equivResult.counterexample.length === 0
                      ? "ε (leeres Wort)"
                      : equivResult.counterexample}
                  </code>
                </div>
                <div>
                  Dein Automat: {equivResult.studentAccepts ? "akzeptiert" : "abgelehnt"} ·
                  Zielsprache: {equivResult.referenceAccepts ? "akzeptiert" : "abgelehnt"}
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>
    ),
    [
      equivResult,
      handleAutomatonToGrammar,
      handleCheckEquivalence,
      handleMinimizeDfa,
      handleNfaToDfa,
      lastPartition,
      readOnly,
      transformError,
      transformMessage,
    ],
  );

  const renderGrammarTab = useCallback(
    () => (
      <div class="oide-stack" style={{ flex: 1 }}>
        <p style={{ margin: 0, fontSize: "0.83rem", color: "var(--oide-fg-muted)" }}>
          Rechtslineare Produktionen (z. B. <code class="oide-code">S -&gt; a A | b | ε</code>).
          Kommentare mit <code class="oide-code">#</code> oder <code class="oide-code">//</code>.
        </p>

        <textarea
          aria-label="Rechtslineare reguläre Grammatik"
          class="oide-code"
          rows={8}
          value={grammarDraft}
          readOnly={readOnly}
          onInput={(e) => setGrammarDraft(e.currentTarget.value)}
          style={{
            width: "100%",
            resize: "vertical",
            padding: "8px",
            borderRadius: "var(--oide-radius-sm)",
            border: "1px solid var(--oide-border)",
            background: "var(--oide-editor-bg)",
          }}
        />

        <div class="oide-toolbar" style={{ padding: 0 }}>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            disabled={readOnly || !parsedGrammar.isValid}
            onClick={handleGrammarToAutomaton}
          >
            Grammatik → Automat erzeugen
          </button>
          <button
            type="button"
            class="oide-btn"
            disabled={readOnly}
            onClick={handleAutomatonToGrammar}
          >
            Aus Automat aktualisieren
          </button>
        </div>

        {parsedGrammar.isValid ? (
          <div
            role="status"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12.5px",
              color: "var(--oide-success)",
            }}
          >
            <CheckIcon size={13} />
            <span>
              Gültige rechtslineare Grammatik (Startsymbol: {parsedGrammar.startSymbol}, Σ = &#123;
              {parsedGrammar.terminals.join(", ")}&#125;, {parsedGrammar.productions.length} Regeln).
            </span>
          </div>
        ) : (
          <div role="alert" style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            {parsedGrammar.diagnostics.map((d) => (
              <div
                key={d.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "12.5px",
                  color: "var(--oide-danger)",
                }}
              >
                <CloseIcon size={12} />
                <span>{d.messageDe}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    ),
    [grammarDraft, handleAutomatonToGrammar, handleGrammarToAutomaton, parsedGrammar, readOnly],
  );

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "simulator",
        labelDe: "Test & Simulation",
        shortLabelDe: "Test",
        render: renderSimulatorTab,
      },
      {
        id: "table",
        labelDe: "Tabelle δ",
        shortLabelDe: "δ",
        render: renderTableTab,
      },
      {
        id: "transform",
        labelDe: "Umwandlung",
        shortLabelDe: "Umw.",
        render: renderTransformTab,
      },
      {
        id: "grammar",
        labelDe: "Grammatik",
        render: renderGrammarTab,
      },
    ],
    [renderGrammarTab, renderSimulatorTab, renderTableTab, renderTransformTab],
  );

  const standaloneTabItems: readonly AdaptiveTabItem[] = useMemo(
    () =>
      secondaryTabs.map((t) => ({
        id: t.id,
        label: t.labelDe,
        ...(t.shortLabelDe !== undefined ? { shortLabel: t.shortLabelDe } : {}),
      })),
    [secondaryTabs],
  );

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: "simulator",
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [focusTabRequest, onSecondarySlotChange, secondaryTabs]);

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    return () => {
      onSecondarySlotChange(null);
    };
  }, [onSecondarySlotChange]);

  const isSplitSlot = onSecondarySlotChange !== undefined;

  const canvasPane = (
    <div
      class="oide-workspace-editor-slot"
      style={
        isSplitSlot
          ? { minHeight: 0, overflowY: "auto" }
          : {
              border: "1px solid var(--oide-border)",
              borderRadius: "var(--oide-radius-sm)",
              background: "var(--oide-surface)",
              minHeight: 0,
              overflowY: "auto",
            }
      }
    >
      <div style={{ flex: "1 1 auto", minHeight: "110px", position: "relative" }}>
        <DiagramViewport ariaLabel="Interaktiver Automaten-Graph">
          <svg
            ref={svgRef}
            width="100%"
            height="100%"
            viewBox={`${svgViewBox.minX} ${svgViewBox.minY} ${svgViewBox.width} ${svgViewBox.height}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label={`Automat (${doc.kind.toUpperCase()}) mit ${doc.states.length} Zuständen`}
            style={{ display: "block", width: "100%", height: "100%", userSelect: "none" }}
            onClick={() => {
              setSelectedStateId(null);
              setSelectedEdgeKey(null);
            }}
          >
            <defs>
              <marker
                id="oide-aut-arrow"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--oide-fg-muted, #475569)" />
              </marker>
              <marker
                id="oide-aut-arrow-active"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--oide-warning, #d97706)" />
              </marker>
              <marker
                id="oide-aut-arrow-start"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--oide-accent, #2563eb)" />
              </marker>
            </defs>

            {/* Transitions */}
            <g aria-label="Übergänge">
              {groupedEdges.map((edge) => {
                const fromState = stateById.get(edge.from);
                const toState = stateById.get(edge.to);
                if (fromState === undefined || toState === undefined) {
                  return null;
                }
                const geom = computeEdgeGeometry(fromState, toState, edge.hasReverse);
                const isTraversed = edge.transitions.some((t) => traversedEdgeSet.has(t.id));
                const isSelected = selectedEdgeKey === edge.key;
                const strokeColor = isTraversed
                  ? "var(--oide-warning, #d97706)"
                  : isSelected
                    ? "var(--oide-accent, #2563eb)"
                    : "var(--oide-fg-muted, #475569)";

                return (
                  <g
                    key={edge.key}
                    style={{ cursor: "pointer" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedEdgeKey(edge.key);
                      setSelectedStateId(null);
                    }}
                  >
                    <path
                      d={geom.pathD}
                      fill="none"
                      stroke={strokeColor}
                      stroke-width={isTraversed || isSelected ? "3" : "2"}
                      marker-end={
                        isTraversed
                          ? "url(#oide-aut-arrow-active)"
                          : "url(#oide-aut-arrow)"
                      }
                    />
                    <text
                      x={geom.labelX}
                      y={geom.labelY}
                      text-anchor="middle"
                      dominant-baseline="central"
                      fill={strokeColor}
                      font-size="13"
                      font-weight={isTraversed || isSelected ? "700" : "600"}
                      font-family="var(--oide-font-mono, monospace)"
                    >
                      {edge.label}
                    </text>
                  </g>
                );
              })}
            </g>

            {/* States */}
            <g aria-label="Zustände">
              {doc.states.map((state) => {
                const isActive = activeStateSet.has(state.id);
                const isSelected = selectedStateId === state.id;

                const fill = isActive
                  ? state.isAccepting
                    ? "var(--oide-success-soft, #dcfce7)"
                    : "var(--oide-warning-soft, #fef3c7)"
                  : isSelected
                    ? "var(--oide-accent-soft, #dbeafe)"
                    : "var(--oide-surface, #ffffff)";

                const stroke = isActive
                  ? state.isAccepting
                    ? "var(--oide-success, #16a34a)"
                    : "var(--oide-warning, #d97706)"
                  : isSelected
                    ? "var(--oide-accent, #2563eb)"
                    : "var(--oide-border-strong, #334155)";

                return (
                  <g
                    key={state.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`Zustand ${state.label}${state.isStart ? ", Startzustand" : ""}${state.isAccepting ? ", akzeptierend" : ""}${isSelected ? ", ausgewählt" : ""}`}
                    aria-pressed={isSelected}
                    style={{ cursor: readOnly ? "pointer" : "grab" }}
                    onPointerDown={(e) => handleNodePointerDown(state.id, e)}
                    onPointerMove={handleNodePointerMove}
                    onPointerUp={handleNodePointerUp}
                    onPointerCancel={handleNodePointerUp}
                    onLostPointerCapture={() => {
                      dragStateRef.current = null;
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedStateId(state.id);
                        setSelectedEdgeKey(null);
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedStateId(state.id);
                      setSelectedEdgeKey(null);
                    }}
                  >
                    {state.isStart ? (
                      <line
                        x1={state.x - NODE_RADIUS - 36}
                        y1={state.y}
                        x2={state.x - NODE_RADIUS - 4}
                        y2={state.y}
                        stroke="var(--oide-accent, #2563eb)"
                        stroke-width="2.5"
                        marker-end="url(#oide-aut-arrow-start)"
                      />
                    ) : null}

                    {isSelected ? (
                      <circle
                        cx={state.x}
                        cy={state.y}
                        r={NODE_RADIUS + 5}
                        fill="none"
                        stroke={stroke}
                        stroke-width="1.8"
                        stroke-dasharray="4 3"
                      />
                    ) : null}

                    <circle
                      cx={state.x}
                      cy={state.y}
                      r={NODE_RADIUS}
                      fill={fill}
                      stroke={stroke}
                      stroke-width={isActive || isSelected ? "3" : "2"}
                    />

                    {state.isAccepting ? (
                      <circle
                        cx={state.x}
                        cy={state.y}
                        r={ACCEPT_INNER_RADIUS}
                        fill="none"
                        stroke={stroke}
                        stroke-width="1.6"
                      />
                    ) : null}

                    <text
                      x={state.x}
                      y={state.y + 4}
                      text-anchor="middle"
                      fill="var(--oide-fg, #0f172a)"
                      font-size={state.label.length > 6 ? "10" : "12.5"}
                      font-weight="700"
                      font-family="var(--oide-font-mono, monospace)"
                    >
                      {state.label}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </DiagramViewport>
      </div>

      {/* Inline quick transition creator — collapsible & always reachable in landscape (#105) */}
      {!readOnly ? (
        <div
          class="oide-toolbar oide-toolbar--footer"
          style={{ fontSize: "0.84rem", flexShrink: 0 }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-expanded={transitionFormOpen}
            aria-controls="oide-automata-transition-form"
            onClick={() => setTransitionFormOpen((prev) => !prev)}
          >
            {transitionFormOpen ? "Übergang ausblenden" : "+ Übergang anlegen"}
          </button>
          {transitionFormOpen ? (
            <div
              id="oide-automata-transition-form"
              style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}
            >
              <span>Übergang:</span>
              <select
                aria-label="Von Zustand"
                class="oide-select oide-toolbar-select"
                value={newFrom}
                onChange={(e) => setNewFrom(e.currentTarget.value)}
              >
                {doc.states.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
              <span>—</span>
              <input
                type="text"
                aria-label="Übergangssymbol (leer oder ε für Epsilon)"
                placeholder={doc.kind === "nfa" ? "a oder ε" : "a"}
                class="oide-toolbar-input"
                value={newSymbol}
                onInput={(e) => setNewSymbol(e.currentTarget.value)}
                style={{ width: "74px" }}
              />
              <span>→</span>
              <select
                aria-label="Nach Zustand"
                class="oide-select oide-toolbar-select"
                value={newTo}
                onChange={(e) => setNewTo(e.currentTarget.value)}
              >
                {doc.states.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleAddTransition}
              >
                + Hinzufügen
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Validation diagnostics bar */}
      {diagnostics.length > 0 ? (
        <div
          role="status"
          aria-label="Automaten-Diagnose"
          style={{
            maxHeight: "96px",
            overflowY: "auto",
            overflowWrap: "anywhere",
            padding: "6px 8px",
            borderTop: "1px solid var(--oide-border)",
            background: "var(--oide-surface-sunken)",
            fontSize: "0.82rem",
          }}
        >
          {diagnostics.map((d) => (
            <div
              key={d.id}
              style={{
                color: d.severity === "error" ? "var(--oide-danger)" : "var(--oide-warning)",
              }}
            >
              [{d.severity === "error" ? "Fehler" : "Hinweis"}] {d.messageDe}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <div class="oide-workspace-pane">
      {/* Top control bar — Responsive Wrapping Toolbar */}
      <div
        role="toolbar"
        aria-label="Automaten-Steuerung"
        class="oide-toolbar oide-toolbar--bar"
      >
        <div
          class="oide-segmented"
          role="group"
          aria-label="Automatentyp"
          style={{ width: "auto", flexShrink: 0 }}
        >
          <button
            type="button"
            class="oide-tab"
            aria-selected={doc.kind === "dfa"}
            aria-pressed={doc.kind === "dfa"}
            disabled={readOnly}
            style={{ minHeight: "26px", padding: "0 10px", fontSize: "12px" }}
            onClick={() => handleKindChange("dfa")}
          >
            DEA
          </button>
          <button
            type="button"
            class="oide-tab"
            aria-selected={doc.kind === "nfa"}
            aria-pressed={doc.kind === "nfa"}
            disabled={readOnly}
            style={{ minHeight: "26px", padding: "0 10px", fontSize: "12px" }}
            onClick={() => handleKindChange("nfa")}
          >
            NEA
          </button>
        </div>

        <select
          aria-label="Beispiel-Automat laden"
          class="oide-select oide-toolbar-select"
          value={selectedPresetId}
          disabled={readOnly}
          onChange={(e) => handleSelectPreset(e.currentTarget.value as AutomataPresetId)}
        >
          {AUTOMATA_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.titleDe}
            </option>
          ))}
        </select>

        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            fontSize: "12px",
            color: "var(--oide-fg-muted)",
            flexShrink: 0,
          }}
        >
          <span>Σ:</span>
          <input
            type="text"
            aria-label="Alphabet"
            class="oide-toolbar-input"
            value={alphabetInput}
            disabled={readOnly}
            onInput={(e) => setAlphabetInput(e.currentTarget.value)}
            onBlur={handleApplyAlphabet}
            style={{ width: "76px" }}
          />
        </label>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={readOnly}
          onClick={handleAddState}
        >
          + Zustand
        </button>

        {selectedState !== null ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              paddingLeft: "6px",
              borderLeft: "1px solid var(--oide-border)",
              flexShrink: 0,
            }}
          >
            <strong style={{ fontSize: "12.5px" }}>{selectedState.label}:</strong>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${selectedState.isStart ? " oide-btn--primary" : ""}`}
              disabled={readOnly}
              onClick={() => handleToggleStart(selectedState.id)}
            >
              Start
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${selectedState.isAccepting ? " oide-btn--primary" : ""}`}
              disabled={readOnly}
              onClick={() => handleToggleAccepting(selectedState.id)}
            >
              Akzeptierend
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              disabled={readOnly}
              onClick={() => handleDeleteState(selectedState.id)}
            >
              Löschen
            </button>
          </div>
        ) : null}

        {selectedEdge !== null ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              paddingLeft: "6px",
              borderLeft: "1px solid var(--oide-border)",
              fontSize: "12px",
              flexShrink: 0,
            }}
          >
            <span style={{ whiteSpace: "nowrap" }}>
              Kante {stateById.get(selectedEdge.from)?.label ?? selectedEdge.from} →{" "}
              {stateById.get(selectedEdge.to)?.label ?? selectedEdge.to}:
            </span>
            {selectedEdge.transitions.map((t) => (
              <button
                key={t.id}
                type="button"
                class="oide-btn oide-btn--compact"
                disabled={readOnly}
                title="Übergang löschen"
                onClick={() => handleDeleteTransition(t.id)}
              >
                <CloseIcon size={11} />
                <span>{formatTransitionSymbol(t.symbol)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Split-Slot Mode: Full-Height Interactive Automaton Canvas in Zone C */}
      {isSplitSlot ? (
        canvasPane
      ) : (
        /* Standalone Backwards-Compatible Layout */
        <div
          class="oide-workspace-pane--standalone-grid"
          style={{ gap: "8px", padding: "8px", flex: 1, minHeight: 0 }}
        >
          {canvasPane}

          <div
            class="oide-workspace-pane"
            style={{
              border: "1px solid var(--oide-border)",
              borderRadius: "var(--oide-radius-sm)",
            }}
          >
            <div class="oide-tabbar-strip">
              <AdaptiveTabBar
                items={standaloneTabItems}
                activeId={activeTab}
                onSelect={(id) => setActiveTab(id as AutomataInspectorTab)}
                ariaLabel="Automaten-Inspektor"
                variant="segmented"
              />
            </div>

            <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
              {activeTab === "simulator" ? renderSimulatorTab() : null}
              {activeTab === "table" ? renderTableTab() : null}
              {activeTab === "transform" ? renderTransformTab() : null}
              {activeTab === "grammar" ? renderGrammarTab() : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
