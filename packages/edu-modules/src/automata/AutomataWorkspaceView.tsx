import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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
  EMPTY_HISTORY,
  MAX_UNDO_STEPS,
  countSteps,
  endStep,
  recordStep,
  travel,
  type HistoryDirection,
} from "../blocks/history.js";
import {
  EPSILON,
  checkEquivalence,
  evaluateWordTests,
  findSizeLimitError,
  formatTransitionSymbol,
  minimizeDfa,
  nfaToDfa,
  normalizeTransitionSymbol,
  openAutomatonDocument,
  serializeAutomatonDocument,
  simulateWord,
  validateAutomatonDocument,
  type AutomatonDocument,
  type AutomatonKind,
  type AutomatonState,
  type EquivalenceCheckResult,
  type SimulationTrace,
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
import {
  NODE_RADIUS,
  computeAutomatonViewBox,
  layoutEdges,
  type GraphEdge,
  type Point,
} from "./graph-geometry.js";
import { EMPTY_AUTOMATON } from "../meta/index.js";

export type AutomataInspectorTab = "simulator" | "table" | "transform" | "grammar";

export interface AutomataWorkspaceViewProps {
  readonly source: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  /** Leaves out everything that would solve a typical exam task: conversions and examples. */
  readonly examMode?: boolean;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Simulator/Table/Transform/Grammar into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

const ACCEPT_INNER_RADIUS = 22;
/** Smaller pointer movements (screen pixels) on a state are a click, not a drag. */
const DRAG_THRESHOLD_PX = 4;

/** Width of the area around an arrow that a finger or the mouse can hit, in diagram units. */
const EDGE_HIT_WIDTH = 24;
/** Distance an arrow key moves a state, in diagram units. */
const KEY_MOVE_STEP = 10;
const KEY_MOVES: Readonly<Record<string, Point>> = {
  ArrowUp: { x: 0, y: -KEY_MOVE_STEP },
  ArrowDown: { x: 0, y: KEY_MOVE_STEP },
  ArrowLeft: { x: -KEY_MOVE_STEP, y: 0 },
  ArrowRight: { x: KEY_MOVE_STEP, y: 0 },
};

/** Marks the drawing and its inspector tabs: undo keys work while the focus is in one of them. */
const UNDO_AREA = { "data-automata-area": "" };

/** Loading an example also changes the tests, so undoing that step has to change them back. */
interface PresetSwitch {
  readonly before: string;
  readonly after: string;
  readonly from: AutomataPresetId | null;
  readonly to: AutomataPresetId;
}

/** Results and messages describe one automaton and are only shown as long as it is drawn. */
interface Results {
  readonly behavior: string;
  readonly batchReport: WordTestBatchReport | null;
  readonly equivalence: EquivalenceCheckResult | null;
  readonly partition: readonly (readonly string[])[] | null;
  readonly message: string | null;
  readonly error: string | null;
}

const NO_RESULTS: Results = {
  behavior: "",
  batchReport: null,
  equivalence: null,
  partition: null,
  message: null,
  error: null,
};

/** Everything that decides how the automaton works, so not where its states are drawn. */
function describeBehavior({ kind, alphabet, states, transitions }: AutomatonDocument): string {
  return JSON.stringify([
    kind,
    alphabet,
    states.map((s) => [s.id, s.label, s.isStart, s.isAccepting]),
    transitions.map((t) => [t.from, t.to, t.symbol]),
  ]);
}

/** Conversions keep the text a learner wrote. */
function withGrammarOf(before: AutomatonDocument, next: AutomatonDocument): AutomatonDocument {
  return before.grammarText === undefined ? next : { ...next, grammarText: before.grammarText };
}

const SIMULATION_ERRORS_DE: Readonly<Record<NonNullable<SimulationTrace["error"]>, string>> = {
  invalid_automaton: "Startzustand fehlt",
  state_limit_exceeded: "Zu viele Zustände",
  word_length_exceeded: "Wort ist zu lang",
};

function getHistoryShortcut(event: KeyboardEvent): HistoryDirection | null {
  if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) {
    return null;
  }
  const key = event.key.toLowerCase();
  if (key === "z") {
    return event.shiftKey ? "redo" : "undo";
  }
  return key === "y" && event.ctrlKey ? "redo" : null;
}

function HistoryButton({
  labelDe,
  shortcutDe,
  iconPath,
  isEnabled,
  onClick,
}: {
  readonly labelDe: string;
  readonly shortcutDe: string;
  readonly iconPath: string;
  readonly isEnabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      class="oide-btn oide-btn--compact oide-btn--icon"
      aria-label={labelDe}
      title={`${labelDe} (${shortcutDe})`}
      // Stays focusable, so that the last step does not throw keyboard users out of the bar
      aria-disabled={!isEnabled}
      style={isEnabled ? undefined : { opacity: 0.45, cursor: "default" }}
      onClick={() => {
        if (isEnabled) {
          onClick();
        }
      }}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d={iconPath} />
      </svg>
    </button>
  );
}

function UnreadableNotice({
  detail,
  onStartOver,
}: {
  readonly detail: string;
  readonly onStartOver: (() => void) | null;
}) {
  return (
    <div role="alert" class="oide-card oide-card--error" style={{ margin: "16px" }}>
      <p>
        <strong>Diese Datei enthält keinen lesbaren Automaten.</strong>
      </p>
      <p>
        Sie bleibt unverändert, solange du nicht neu beginnst. Zeige diese Meldung deiner Lehrkraft:{" "}
        <span style={{ overflowWrap: "anywhere" }}>{detail}</span>
      </p>
      {onStartOver !== null ? (
        <button type="button" class="oide-btn" onClick={onStartOver}>
          Datei ersetzen und neu beginnen
        </button>
      ) : null}
    </div>
  );
}

/**
 * The tabs are drawn by the shell, which gets a new text a moment after the editor. Until then the
 * field shows what was typed; the older text would move the cursor to the end. After that the file
 * decides, even if it did not take the typed text.
 */
function GrammarField({
  text,
  readOnly,
  onType,
  onBlur,
}: {
  readonly text: string;
  readonly readOnly: boolean;
  readonly onType: (text: string) => void;
  readonly onBlur: () => void;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  useLayoutEffect(() => setTyped(null), [text, readOnly]);
  return (
    <textarea
      aria-label="Rechtslineare reguläre Grammatik"
      class="oide-code"
      rows={8}
      value={typed ?? text}
      readOnly={readOnly}
      onInput={(e) => {
        setTyped(e.currentTarget.value);
        onType(e.currentTarget.value);
      }}
      onBlur={onBlur}
      style={{
        width: "100%",
        resize: "vertical",
        padding: "8px",
        borderRadius: "var(--oide-radius-sm)",
        border: "1px solid var(--oide-border)",
        background: "var(--oide-editor-bg)",
      }}
    />
  );
}

/**
 * Interactive Q1/Q2 Automata & Regular Grammar Workbench (`@oide/edu-modules/automata`).
 * Zero `innerHTML`, zero external CDNs, zero local browser storage.
 */
export function AutomataWorkspaceView({
  source,
  readOnly: isLocked = false,
  examMode = false,
  onChange,
  onSecondarySlotChange,
}: AutomataWorkspaceViewProps) {
  const opened = useMemo(() => openAutomatonDocument(source), [source]);
  const doc = opened.ok ? opened.doc : opened.fallback;
  const readOnly = isLocked || !opened.ok;

  const [activeTab, setActiveTab] = useState<AutomataInspectorTab>("simulator");
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback((tab: AutomataInspectorTab, revealOnCompact = true) => {
    setActiveTab(tab);
    focusSeqRef.current += 1;
    setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
  }, []);
  const [selectedPresetId, setSelectedPresetId] = useState<AutomataPresetId | null>(null);
  const [selectedStateId, setSelectedStateId] = useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);

  // Word simulator state
  const [inputWord, setInputWord] = useState<string>("101101");
  const [stepIndex, setStepIndex] = useState<number>(0);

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

  // Transformation, proof & test feedback
  const behavior = useMemo(() => describeBehavior(doc), [doc]);
  const [latestResults, setLatestResults] = useState<Results>(NO_RESULTS);
  const results =
    !examMode && latestResults.behavior === behavior ? latestResults : NO_RESULTS;
  /** Adds to what is already known about `target`. */
  const showResults = useCallback((target: AutomatonDocument, found: Partial<Results>) => {
    const targetBehavior = describeBehavior(target);
    setLatestResults((prev) => ({
      ...(prev.behavior === targetBehavior ? prev : NO_RESULTS),
      ...found,
      behavior: targetBehavior,
    }));
  }, []);

  const hasOwnGrammar = doc.grammarText !== undefined;
  /** Without a text of its own the document shows the grammar of the automaton. */
  const grammarText = useMemo(
    () =>
      doc.grammarText ?? (examMode || doc.states.length === 0 ? "" : automatonToGrammar(doc)),
    [doc, examMode],
  );

  /** Why the last change was not made. Shown until another change works. */
  const [refusal, setRefusal] = useState<string | null>(null);
  useLayoutEffect(() => setRefusal(null), [source]);

  const [history, setHistory] = useState(EMPTY_HISTORY);
  const presetSwitchesRef = useRef<readonly PresetSwitch[]>([]);

  // Drag state for repositioning SVG state circles
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragStateRef = useRef<{
    readonly stateId: string;
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    /** From the pointer to the center of the state, in diagram units. */
    readonly grabOffset: Point;
    /** Where the state is now; null until the pointer has really moved. */
    position: Point | null;
  } | null>(null);
  /** The document only changes when the state is dropped. Until then the viewBox stands still. */
  const [dragged, setDragged] = useState<{
    readonly stateId: string;
    readonly position: Point;
  } | null>(null);
  // Undo or delete can take the state away below the pointer, which then never reports its release.
  useLayoutEffect(() => {
    dragStateRef.current = null;
    setDragged(null);
  }, [doc]);

  useEffect(() => {
    setAlphabetInput(doc.alphabet.join(", "));
    if (doc.states.length > 0) {
      setNewFrom((prev) => (doc.states.some((s) => s.id === prev) ? prev : doc.states[0]!.id));
      setNewTo((prev) => (doc.states.some((s) => s.id === prev) ? prev : doc.states[0]!.id));
    }
  }, [doc]);

  /**
   * The only way to change the file, apart from undo. Steps in a row with one key are one step.
   * Returns the text of the file, or `null` if `next` was refused.
   */
  const emitDoc = useCallback(
    (next: AutomatonDocument, mergeKey: string | null = null): string | null => {
      const nextSource = serializeAutomatonDocument(next);
      if (readOnly) {
        return null;
      }
      if (nextSource === serializeAutomatonDocument(doc)) {
        return source;
      }
      const sizeError = findSizeLimitError(next);
      if (sizeError !== null) {
        setRefusal(`Änderung nicht übernommen: ${sizeError}`);
        return null;
      }
      setHistory((prev) => recordStep(prev, source, nextSource, mergeKey));
      onChange?.(nextSource);
      return nextSource;
    },
    [doc, onChange, readOnly, source],
  );

  /** The only way to replace a file that cannot be read. */
  const handleStartOver = useCallback(() => {
    const nextSource = serializeAutomatonDocument(EMPTY_AUTOMATON);
    setHistory((prev) => recordStep(prev, source, nextSource));
    onChange?.(nextSource);
  }, [onChange, source]);

  // Always the current document, although the shell can hold on to an older field for a moment
  const typeGrammarRef = useRef<(text: string) => void>(() => {});
  typeGrammarRef.current = (text) => emitDoc({ ...doc, grammarText: text }, "grammar");
  const handleTypeGrammar = useCallback((text: string) => typeGrammarRef.current(text), []);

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

  const shownStates = useMemo(
    () =>
      dragged === null
        ? doc.states
        : doc.states.map((s) => (s.id === dragged.stateId ? { ...s, ...dragged.position } : s)),
    [doc.states, dragged],
  );
  const graphEdges = useMemo(
    () => layoutEdges(shownStates, doc.transitions),
    [doc.transitions, shownStates],
  );

  const parsedGrammar = useMemo(
    () => parseRegularGrammar(grammarText),
    [grammarText],
  );

  const activePreset = useMemo(
    () =>
      examMode || selectedPresetId === null ? null : getAutomataPreset(selectedPresetId),
    [examMode, selectedPresetId],
  );

  const svgViewBox = useMemo(
    () => computeAutomatonViewBox(doc.states, doc.transitions),
    [doc.states, doc.transitions],
  );

  const selectState = useCallback((stateId: string) => {
    setSelectedStateId(stateId);
    setSelectedEdgeKey(null);
  }, []);

  const selectEdge = useCallback((edgeKey: string) => {
    setSelectedEdgeKey(edgeKey);
    setSelectedStateId(null);
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedStateId(null);
    setSelectedEdgeKey(null);
  }, []);

  // Graph editing actions
  const handleSelectPreset = useCallback(
    (presetId: AutomataPresetId) => {
      const preset = getAutomataPreset(presetId);
      setSelectedPresetId(presetId);
      setInputWord(preset.sampleWord);
      setStepIndex(0);
      setLatestResults(NO_RESULTS);
      setSelectedStateId(null);
      setSelectedEdgeKey(null);
      const preservedOptOut = doc.meta?.showcaseOptOut;
      const after = emitDoc({
        ...preset.document,
        meta: {
          ...(preset.document.meta ?? {}),
          ...(preservedOptOut !== undefined ? { showcaseOptOut: preservedOptOut } : {}),
        },
      });
      if (after !== null) {
        presetSwitchesRef.current = [
          ...presetSwitchesRef.current,
          { before: source, after, from: selectedPresetId, to: presetId },
        ].slice(-MAX_UNDO_STEPS);
      }
    },
    [doc.meta?.showcaseOptOut, emitDoc, selectedPresetId, source],
  );

  const travelHistory = useCallback(
    (direction: HistoryDirection) => {
      const next = isLocked ? null : travel(history, source, direction);
      if (next === null) {
        return;
      }
      setHistory(next);
      const [before, after] =
        direction === "undo" ? [next.present, source] : [source, next.present];
      const presetSwitch = presetSwitchesRef.current.findLast(
        (s) => s.before === before && s.after === after,
      );
      if (presetSwitch !== undefined) {
        setSelectedPresetId(direction === "undo" ? presetSwitch.from : presetSwitch.to);
        setLatestResults(NO_RESULTS);
      }
      onChange?.(next.present);
    },
    [history, isLocked, onChange, source],
  );

  // On the document, because the focus is nowhere after some taps and clicks.
  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const direction = getHistoryShortcut(event);
      const target = event.target as Element;
      if (
        direction === null ||
        (target !== document.body && target.closest("[data-automata-area]") === null) ||
        target.matches("input, textarea") // these undo what was typed in them
      ) {
        return;
      }
      event.preventDefault();
      travelHistory(direction);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [travelHistory]);

  /** Deleting takes the focused element away; the next Tab should start at the diagram again. */
  const focusDiagram = useCallback(() => {
    svgRef.current
      ?.closest<HTMLElement>(".oide-diagram-viewport")
      ?.focus({ preventScroll: true });
  }, []);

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
    selectState(id);
  }, [doc, emitDoc, selectState]);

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
      focusDiagram();
    },
    [doc, emitDoc, focusDiagram],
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

  const handleDeleteTransitions = useCallback(
    (edge: GraphEdge, transitionIds: readonly string[]) => {
      emitDoc({
        ...doc,
        transitions: doc.transitions.filter((t) => !transitionIds.includes(t.id)),
      });
      if (transitionIds.length === edge.transitions.length) {
        setSelectedEdgeKey(null);
      }
      focusDiagram();
    },
    [doc, emitDoc, focusDiagram],
  );

  const moveState = useCallback(
    (stateId: string, position: Point, mergeKey: string | null = null) => {
      emitDoc(
        {
          ...doc,
          states: doc.states.map((s) => (s.id === stateId ? { ...s, ...position } : s)),
        },
        mergeKey,
      );
    },
    [doc, emitDoc],
  );

  const handleStateKeyDown = (event: KeyboardEvent, state: AutomatonState) => {
    const move = KEY_MOVES[event.key];
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      selectState(state.id);
    } else if (!readOnly && (event.key === "Delete" || event.key === "Backspace")) {
      handleDeleteState(state.id);
    } else if (!readOnly && move !== undefined) {
      selectState(state.id);
      moveState(state.id, { x: state.x + move.x, y: state.y + move.y }, `move:${state.id}`);
    } else {
      return; // zooming and moving the view
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const handleEdgeKeyDown = (event: KeyboardEvent, edge: GraphEdge) => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      selectEdge(edge.key);
    } else if (!readOnly && (event.key === "Delete" || event.key === "Backspace")) {
      handleDeleteTransitions(edge, edge.transitions.map((t) => t.id));
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  /** Keys in a row are one step, but only until the focus leaves the state or the text. */
  const handleBlur = useCallback(() => setHistory(endStep), []);

  const toDiagramPoint = useCallback((event: PointerEvent): Point | null => {
    const ctm = svgRef.current?.getScreenCTM() ?? null;
    return ctm === null
      ? null
      : new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  }, []);

  // Pointer drag handlers for SVG state circles (coordinate-mapped via CTM)
  const handleNodePointerDown = useCallback(
    (state: AutomatonState, event: PointerEvent) => {
      event.stopPropagation();
      const pointer = toDiagramPoint(event);
      if (readOnly || pointer === null || event.button !== 0) {
        return;
      }
      dragStateRef.current = {
        stateId: state.id,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        grabOffset: { x: state.x - pointer.x, y: state.y - pointer.y },
        position: null,
      };
      const target = event.currentTarget as SVGGElement | null;
      if (target !== null && typeof target.setPointerCapture === "function") {
        target.setPointerCapture(event.pointerId);
      }
    },
    [readOnly, toDiagramPoint],
  );

  const handleNodePointerMove = useCallback(
    (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) {
        return;
      }
      event.stopPropagation();
      if (
        drag.position === null &&
        Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD_PX
      ) {
        return;
      }
      const pointer = toDiagramPoint(event);
      if (pointer === null) {
        return;
      }
      drag.position = {
        x: Math.round(pointer.x + drag.grabOffset.x),
        y: Math.round(pointer.y + drag.grabOffset.y),
      };
      setDragged({ stateId: drag.stateId, position: drag.position });
    },
    [toDiagramPoint],
  );

  /**
   * Ends the drag; a drag that the browser breaks off leaves the state where it was.
   * The state is not selected before: its tool row would shift the diagram below the pointer.
   */
  const endDrag = useCallback(
    (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) {
        return;
      }
      event.stopPropagation();
      dragStateRef.current = null;
      setDragged(null);
      if (event.type === "pointerup" && drag.position !== null) {
        selectState(drag.stateId);
        moveState(drag.stateId, drag.position);
      }
    },
    [moveState, selectState],
  );

  // Transformation & proof actions
  const handleNfaToDfa = useCallback(() => {
    const res = nfaToDfa(doc);
    if (!res.ok) {
      showResults(doc, { message: null, error: res.messageDe });
      return;
    }
    if (emitDoc(withGrammarOf(doc, res.dfa)) === null) {
      return;
    }
    showResults(res.dfa, {
      partition: null,
      message: `Potenzmengenkonstruktion erfolgreich: ${res.dfa.states.length} DEA-Zustände erzeugt.`,
      error: null,
    });
  }, [doc, emitDoc, showResults]);

  const handleMinimizeDfa = useCallback(() => {
    const res = minimizeDfa(doc);
    if (!res.ok) {
      showResults(doc, { message: null, error: res.messageDe });
      return;
    }
    if (emitDoc(withGrammarOf(doc, res.dfa)) === null) {
      return;
    }
    showResults(res.dfa, {
      partition: res.partitionLabels,
      message: `Hopcroft-Minimierung erfolgreich: ${res.dfa.states.length} minimale Äquivalenzklassen.`,
      error: null,
    });
  }, [doc, emitDoc, showResults]);

  const handleCheckEquivalence = useCallback(() => {
    if (activePreset !== null) {
      const equivalence = checkEquivalence(doc, activePreset.referenceDocument);
      showResults(doc, { equivalence, error: null });
    }
  }, [activePreset, doc, showResults]);

  const handleAutomatonToGrammar = useCallback(() => {
    emitDoc({ ...doc, grammarText: automatonToGrammar(doc) });
    requestPanelTab("grammar");
    showResults(doc, {
      message: "Rechtslineare Grammatik (Typ 3) aus dem aktuellen Automaten erzeugt.",
    });
  }, [doc, emitDoc, requestPanelTab, showResults]);

  const handleGrammarToAutomaton = useCallback(() => {
    if (!parsedGrammar.isValid) {
      return;
    }
    try {
      const generatedNfa = grammarToNfa(parsedGrammar);
      const preservedOptOut = doc.meta?.showcaseOptOut;
      const emitted = emitDoc({
        ...generatedNfa,
        grammarText,
        meta: {
          ...(generatedNfa.meta ?? {}),
          ...(preservedOptOut !== undefined ? { showcaseOptOut: preservedOptOut } : {}),
        },
      });
      if (emitted === null) {
        return;
      }
      setStepIndex(0);
      showResults(generatedNfa, {
        message: `ε-NEA mit ${generatedNfa.states.length} Zuständen aus der Grammatik erzeugt.`,
        error: null,
      });
    } catch (err) {
      showResults(doc, { error: err instanceof Error ? err.message : String(err) });
    }
  }, [doc, emitDoc, grammarText, parsedGrammar, showResults]);

  const handleRunBatchTests = useCallback(() => {
    if (activePreset !== null) {
      showResults(doc, { batchReport: evaluateWordTests(doc, activePreset.tests) });
    }
  }, [activePreset, doc, showResults]);

  const selectedState = selectedStateId !== null ? (stateById.get(selectedStateId) ?? null) : null;
  const selectedEdge =
    selectedEdgeKey !== null
      ? (graphEdges.find((e) => e.key === selectedEdgeKey) ?? null)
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
      <div class="oide-stack" {...UNDO_AREA}>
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
            class={`oide-status-pill${trace.accepted ? " oide-status-pill--ok" : trace.error ? "" : " oide-status-pill--error"}`}
          >
            {trace.error ? (
              SIMULATION_ERRORS_DE[trace.error]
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
          {activePreset !== null ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              style={{ marginLeft: "auto" }}
              onClick={handleRunBatchTests}
            >
              Beispielwörter testen
            </button>
          ) : null}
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

        {results.batchReport !== null && activePreset !== null ? (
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
              Wörter zum Beispiel „{activePreset.titleDe}“: {results.batchReport.passed} /{" "}
              {results.batchReport.total} bestanden
            </strong>
            {results.batchReport.results.map((r) => (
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
    [
      activePreset,
      clampedStepIndex,
      currentStep,
      handleRunBatchTests,
      inputWord,
      results,
      stateById,
      trace,
      wordChars,
    ],
  );

  const renderTableTab = useCallback(
    () => (
      <div class="oide-stack" {...UNDO_AREA}>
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

  /** Why a conversion did not work, next to the buttons that start one. */
  const failures = useMemo(
    () =>
      [results.error, refusal].map((error) =>
        error !== null ? (
          <div
            key={error}
            role="alert"
            class="oide-card oide-card--error"
            style={{ display: "flex", alignItems: "center", gap: "6px" }}
          >
            <CloseIcon size={13} />
            <span>{error}</span>
          </div>
        ) : null,
      ),
    [refusal, results.error],
  );

  const renderTransformTab = useCallback(
    () => (
      <div class="oide-stack" {...UNDO_AREA}>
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
          {activePreset !== null ? (
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              onClick={handleCheckEquivalence}
            >
              Mit Beispiel „{activePreset.titleDe}“ vergleichen (Äquivalenz)
            </button>
          ) : (
            <span style={{ fontSize: "0.85rem", color: "var(--oide-fg-muted)" }}>
              Lade oben ein Beispiel. Dann kannst du es verändern und mit dem Original vergleichen.
            </span>
          )}
          <button
            type="button"
            class="oide-btn"
            disabled={readOnly}
            onClick={handleAutomatonToGrammar}
          >
            Automat → Reguläre Grammatik (Typ 3)
          </button>
        </div>

        {results.message !== null ? (
          <div role="status" class="oide-card oide-card--ok" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <CheckIcon size={13} />
            <span>{results.message}</span>
          </div>
        ) : null}

        {failures}

        {results.partition !== null ? (
          <div style={{ fontSize: "0.84rem" }}>
            <strong>Äquivalenzklassen:</strong>
            <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
              {results.partition.map((cls, i) => (
                <li key={i} class="oide-code">
                  q{i} = &#123;{cls.join(", ")}&#125;
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {results.equivalence !== null ? (
          <div
            role="status"
            class={`oide-card ${results.equivalence.equivalent ? "oide-card--ok" : "oide-card--error"}`}
          >
            {results.equivalence.equivalent ? (
              <>
                <strong style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <CheckIcon size={13} />
                  <span>Äquivalenz bewiesen: L(A) = L(B)</span>
                </strong>
                <div>
                  Produktautomat vollständig geprüft ({results.equivalence.checkedPairs} Zustandspaare, Σ ={" "}
                  &#123;{results.equivalence.unifiedAlphabet.join(", ")}&#125;).
                </div>
              </>
            ) : "error" in results.equivalence ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                <CloseIcon size={13} />
                <span>{results.equivalence.messageDe}</span>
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
                    {results.equivalence.counterexample.length === 0
                      ? "ε (leeres Wort)"
                      : results.equivalence.counterexample}
                  </code>
                </div>
                <div>
                  Dein Automat: {results.equivalence.studentAccepts ? "akzeptiert" : "abgelehnt"} ·
                  Beispiel: {results.equivalence.referenceAccepts ? "akzeptiert" : "abgelehnt"}
                </div>
              </>
            )}
          </div>
        ) : null}
      </div>
    ),
    [
      activePreset,
      failures,
      handleAutomatonToGrammar,
      handleCheckEquivalence,
      handleMinimizeDfa,
      handleNfaToDfa,
      readOnly,
      results,
    ],
  );

  const renderGrammarTab = useCallback(
    () => (
      <div class="oide-stack" style={{ flex: 1 }} {...UNDO_AREA}>
        <p style={{ margin: 0, fontSize: "0.83rem", color: "var(--oide-fg-muted)" }}>
          Rechtslineare Produktionen (z. B. <code class="oide-code">S -&gt; a A | b | ε</code>).
          Kommentare mit <code class="oide-code">#</code> oder <code class="oide-code">//</code>.
        </p>

        <GrammarField
          text={grammarText}
          readOnly={readOnly}
          onType={handleTypeGrammar}
          onBlur={handleBlur}
        />

        {!examMode ? (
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
        ) : null}

        {failures}

        {hasOwnGrammar ? (
          <p style={{ margin: 0, fontSize: "0.83rem", color: "var(--oide-fg-muted)" }}>
            Dieser Text ist mit in der Datei gespeichert. Er bleibt gleich, wenn du den Automaten
            änderst.
          </p>
        ) : null}

        {grammarText.trim() === "" ? null : parsedGrammar.isValid ? (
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
    [
      examMode,
      failures,
      grammarText,
      handleAutomatonToGrammar,
      handleBlur,
      handleGrammarToAutomaton,
      handleTypeGrammar,
      hasOwnGrammar,
      parsedGrammar,
      readOnly,
    ],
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
      ...(examMode
        ? []
        : [
            {
              id: "transform",
              labelDe: "Umwandlung",
              shortLabelDe: "Umw.",
              render: renderTransformTab,
            },
          ]),
      {
        id: "grammar",
        labelDe: "Grammatik",
        render: renderGrammarTab,
      },
    ],
    [examMode, renderGrammarTab, renderSimulatorTab, renderTableTab, renderTransformTab],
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

  // Before the next key press, so that no tab works with an older document
  useLayoutEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: "simulator",
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [focusTabRequest, onSecondarySlotChange, secondaryTabs]);

  useLayoutEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    return () => {
      onSecondarySlotChange(null);
    };
  }, [onSecondarySlotChange]);

  // The open tab can disappear when the task becomes an exam
  const standaloneTab = secondaryTabs.find((t) => t.id === activeTab) ?? secondaryTabs[0]!;

  const isSplitSlot = onSecondarySlotChange !== undefined;

  const canvasPane = !opened.ok ? (
    <div class="oide-workspace-editor-slot" style={{ minHeight: 0, overflowY: "auto" }}>
      <UnreadableNotice detail={opened.error} onStartOver={isLocked ? null : handleStartOver} />
    </div>
  ) : (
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
          {/* Empty area around the drawing, which fills only a part of the viewport */}
          <div
            aria-hidden="true"
            style={{ position: "absolute", inset: "-1000%", zIndex: -1 }}
            onClick={clearSelection}
          />
          <svg
            ref={svgRef}
            width="100%"
            height="100%"
            viewBox={`${svgViewBox.minX} ${svgViewBox.minY} ${svgViewBox.width} ${svgViewBox.height}`}
            preserveAspectRatio="xMidYMid meet"
            role="group"
            aria-label={`Automat (${doc.kind.toUpperCase()}) mit ${doc.states.length} Zuständen`}
            style={{
              display: "block",
              width: "100%",
              height: "100%",
              userSelect: "none",
              overflow: "visible", // a state can be dragged out of the viewBox
            }}
            onClick={clearSelection}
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
              {graphEdges.map((edge) => {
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
                    role="button"
                    tabindex={0}
                    aria-label={`Übergang von ${stateById.get(edge.from)?.label} nach ${stateById.get(edge.to)?.label} mit ${edge.label}`}
                    aria-pressed={isSelected}
                    style={{ cursor: "pointer", outline: "none" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectEdge(edge.key);
                    }}
                    onKeyDown={(e) => handleEdgeKeyDown(e, edge)}
                  >
                    <path
                      class="oide-diagram-focus-ring"
                      d={edge.pathD}
                      stroke-opacity="0.35"
                      stroke-width={EDGE_HIT_WIDTH}
                    />
                    {/* Wide invisible line that fingers can hit */}
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke="transparent"
                      stroke-width={EDGE_HIT_WIDTH}
                      pointer-events="stroke"
                    />
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke={strokeColor}
                      stroke-width={isTraversed || isSelected ? "3" : "2"}
                      marker-end={
                        isTraversed
                          ? "url(#oide-aut-arrow-active)"
                          : "url(#oide-aut-arrow)"
                      }
                    />
                    {/* The outline in the background color keeps labels readable on crossing lines */}
                    <text
                      x={edge.labelX}
                      y={edge.labelY}
                      text-anchor="middle"
                      dominant-baseline="central"
                      fill={strokeColor}
                      stroke="var(--oide-surface-sunken)"
                      stroke-width="4"
                      stroke-linejoin="round"
                      paint-order="stroke"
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
              {shownStates.map((state) => {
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
                    tabindex={0}
                    aria-label={`Zustand ${state.label}${state.isStart ? ", Startzustand" : ""}${state.isAccepting ? ", akzeptierend" : ""}${isSelected ? ", ausgewählt" : ""}`}
                    aria-pressed={isSelected}
                    style={{ cursor: readOnly ? "pointer" : "grab", outline: "none" }}
                    onPointerDown={(e) => handleNodePointerDown(state, e)}
                    onPointerMove={handleNodePointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    onLostPointerCapture={endDrag}
                    onKeyDown={(e) => handleStateKeyDown(e, state)}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectState(state.id);
                    }}
                    onBlur={handleBlur}
                  >
                    <circle
                      class="oide-diagram-focus-ring"
                      cx={state.x}
                      cy={state.y}
                      r={NODE_RADIUS + 9}
                      stroke-width="3"
                    />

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
      {!readOnly && doc.states.length > 0 ? (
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
      {diagnostics.length > 0 || refusal !== null ? (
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
          {refusal !== null ? <div style={{ color: "var(--oide-danger)" }}>{refusal}</div> : null}
          {doc.states.length === 0
            ? "Noch leer. Lege mit „+ Zustand“ den ersten Zustand an."
            : diagnostics.map((d) => (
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
    <div class="oide-workspace-pane" {...UNDO_AREA}>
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

        {!examMode ? (
          <select
            aria-label="Beispiel-Automat laden"
            class="oide-select oide-toolbar-select"
            value={selectedPresetId ?? ""}
            disabled={readOnly}
            onChange={(e) => handleSelectPreset(e.currentTarget.value as AutomataPresetId)}
          >
            <option value="" disabled>
              Beispiel laden…
            </option>
            {AUTOMATA_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.titleDe}
              </option>
            ))}
          </select>
        ) : null}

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

        <div
          role="group"
          aria-label="Verlauf"
          style={{ display: "inline-flex", gap: "4px", flexShrink: 0 }}
        >
          <HistoryButton
            labelDe="Rückgängig"
            shortcutDe="Strg+Z"
            iconPath="M8 4L3 9l5 5M3 9h11a6 6 0 0 1 0 12h-4"
            isEnabled={!isLocked && countSteps(history, source, "undo") > 0}
            onClick={() => travelHistory("undo")}
          />
          <HistoryButton
            labelDe="Wiederholen"
            shortcutDe="Strg+Umschalt+Z"
            iconPath="M16 4l5 5-5 5M21 9H10a6 6 0 0 0 0 12h4"
            isEnabled={!isLocked && countSteps(history, source, "redo") > 0}
            onClick={() => travelHistory("redo")}
          />
        </div>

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
                onClick={() => handleDeleteTransitions(selectedEdge, [t.id])}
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
                activeId={standaloneTab.id}
                onSelect={(id) => setActiveTab(id as AutomataInspectorTab)}
                ariaLabel="Automaten-Inspektor"
                variant="segmented"
              />
            </div>

            <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
              {standaloneTab.render()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
