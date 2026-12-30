import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { isProgramFile, type ThemeId } from "@oide/contracts";
import type { SourceAnchor } from "@oide/contracts/stage-protocol";
import type { StageHitTestResult } from "@oide/stage/renderer";
import {
  AdaptiveTabBar,
  PlayIcon,
  StageIcon,
  type AdaptiveTabItem,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import type { BlockProgramDocument } from "./ast.js";
import { BlockActionBar, HistoryButtons } from "./BlockActionBar.js";
import { BlockPalette, PaletteButton } from "./BlockPalette.js";
import { describeInsertionPointDe, getBlockTextDe } from "./block-registry.js";
import {
  StageHudOverlay,
  StagePanel,
  TimeTravelBar,
  VariablesPanel,
  XRayPanel,
} from "./BlocksInspectorPanels.js";
import {
  BlockPicture,
  BlockTreeView,
  type BlockLiveBadges,
  type BlockLiveVarChip,
  type MarkVisibility,
} from "./BlockTreeView.js";
import { analyzeBlocksDiagnostics, type BlocksDiagnosticItem } from "./error-detective.js";
import { BLOCKS_PRESETS } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { ReplaceProgramDialog } from "./ReplaceProgramDialog.js";
import { findBlockPath, flattenBlockIds } from "./selection.js";
import {
  clampTimelineCursor,
  collectBlockVarNames,
  findTraceStepForStageHit,
  getFrameAtCursor,
  getStageSeqForCursor,
  playbackIntervalMs,
  type BlocksExecutionMode,
  type BlocksPlaybackSpeed,
} from "./timeline.js";
import { useBlockDrag } from "./use-block-drag.js";
import { useBlockEditor, type WrapperKind } from "./use-block-editor.js";
import {
  createInitialStagePackets,
  diffFrameVars,
  runBlocksProgram,
  type BlocksRunResult,
} from "./vm.js";
import { emitBlocksToJava, emitBlocksToPython } from "./xray.js";

export interface BlocksWorkspaceViewProps {
  readonly source: string;
  /** Name of the shown file; notes and other texts are not opened as blocks. */
  readonly filePath?: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/X-Ray/Variables into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

type InspectorTab = "stage" | "xray" | "vars";

interface CachedBlocksRun {
  readonly source: string;
  readonly doc: BlockProgramDocument;
  readonly run: BlocksRunResult;
}

const PALETTE_ID = "oide-blocks-palette-drawer";

/** Returns true when viewport height is tight (e.g. phone/tablet landscape <= 520px, Issue #104). */
export function isShortViewportHeight(heightPx: number): boolean {
  return heightPx > 0 && heightPx <= 520;
}

/** Palette starts closed on short screens and closes when rotating into one (#104). */
function usePaletteOpen() {
  const [isOpen, setOpen] = useState<boolean>(() => !isShortViewportHeight(window.innerHeight));
  useEffect(() => {
    let wasShort = isShortViewportHeight(window.innerHeight);
    const handleResize = () => {
      const isShort = isShortViewportHeight(window.innerHeight);
      if (isShort && !wasShort) {
        setOpen(false);
      }
      wasShort = isShort;
    };
    window.addEventListener("resize", handleResize, { passive: true });
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return [isOpen, setOpen] as const;
}

function UnreadableProgramNotice({ detail }: { readonly detail: string }) {
  return (
    <div role="alert" class="oide-blk-unreadable oide-card oide-card--error">
      <p>
        <strong>Programm konnte nicht gelesen werden — bitte Seite neu laden.</strong>
      </p>
      <p>
        Deine Datei bleibt unverändert: Solange dieser Hinweis da ist, wird hier nichts
        gespeichert. Hilft das Neuladen nicht, zeige diese Meldung deiner Lehrkraft.
      </p>
      <details>
        <summary>Technische Einzelheiten</summary>
        <code>{detail}</code>
      </details>
    </div>
  );
}

/** Asks what goes into the new bracket and which one it is. */
function WrapCard({
  count,
  onWrap,
  onCancel,
}: {
  readonly count: number;
  readonly onWrap: (kind: WrapperKind) => void;
  readonly onCancel: () => void;
}) {
  return (
    <div
      class="oide-blk-card"
      role="group"
      aria-label="Blöcke umschließen"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <span>
        <strong>{count === 1 ? "1 Block markiert." : `${count} Blöcke markiert.`}</strong> Tippe auf
        weitere, die mit hinein sollen.
      </span>
      <button type="button" class="oide-btn" onClick={() => onWrap("repeat")}>
        In „Wiederhole“
      </button>
      <button type="button" class="oide-btn" onClick={() => onWrap("if_else")}>
        In „Wenn“
      </button>
      <button type="button" class="oide-btn" onClick={onCancel}>
        Abbrechen
      </button>
    </div>
  );
}

/** A file next to the program, e.g. notes of the teacher. */
function TextFilePane({
  filePath,
  text,
  onSecondarySlotChange,
}: {
  readonly filePath: string;
  readonly text: string;
  readonly onSecondarySlotChange: BlocksWorkspaceViewProps["onSecondarySlotChange"];
}) {
  useEffect(() => {
    onSecondarySlotChange?.({ tabs: [] });
    return () => onSecondarySlotChange?.(null);
  }, [onSecondarySlotChange]);
  return (
    <section class="oide-workspace-pane oide-blk-textfile" aria-label={`Textdatei ${filePath}`}>
      <p>
        „{filePath}“ enthält Text und keine Blöcke. Du kannst die Datei hier lesen. Dein Programm
        findest du unter „Projektdateien“.
      </p>
      <pre tabIndex={0}>{text}</pre>
    </section>
  );
}

export function BlocksWorkspaceView(props: BlocksWorkspaceViewProps) {
  const { filePath, source, onSecondarySlotChange } = props;
  return filePath !== undefined && !isProgramFile("blocks", filePath) ? (
    <TextFilePane
      key={filePath}
      filePath={filePath}
      text={source}
      onSecondarySlotChange={onSecondarySlotChange}
    />
  ) : (
    <BlocksEditor {...props} />
  );
}

/**
 * Kl. 6 touch-friendly blocks workspace: tap an insertion mark, tap a building block; or drag
 * blocks by their grip, or use the keyboard. Drives a single O(1) timeline across blocks, stage,
 * X-Ray, live variables and Error Detective (#151).
 */
function BlocksEditor({
  source,
  readOnly = false,
  onChange,
  onSecondarySlotChange,
}: BlocksWorkspaceViewProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("stage");
  const [xrayLang, setXrayLang] = useState<"python" | "java">("python");
  const [mode, setMode] = useState<BlocksExecutionMode>("inspect");
  const [playbackSpeed, setPlaybackSpeed] = useState<BlocksPlaybackSpeed>(1);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [cursor, setCursor] = useState<number>(0);
  const [showGhostPath, setShowGhostPath] = useState<boolean>(false);
  const [showProtractor, setShowProtractor] = useState<boolean>(false);
  const [pinStageHud, setPinStageHud] = useState<boolean>(false);
  const [executedRun, setExecutedRun] = useState<CachedBlocksRun | null>(null);
  const [backJumpLabelDe, setBackJumpLabelDe] = useState<string | null>(null);
  const [markVisibility, setMarkVisibility] = useState<MarkVisibility>("visible");
  const [paletteOpen, setPaletteOpen] = usePaletteOpen();
  const [focusTabRequest, setFocusTabRequest] = useState<WorkbenchSecondaryTabFocusRequest | null>(
    null,
  );

  const pausePlayback = useCallback(() => setIsPlaying(false), []);
  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);
  const editor = useBlockEditor({
    source,
    readOnly,
    onChange,
    onInteract: pausePlayback,
    onOpenPalette: openPalette,
  });
  const { opened, doc, canEdit, selectedBlock, revealBlock } = editor;
  const { drag, pictureRef, startDrag } = useBlockDrag({
    paneRef: editor.paneRef,
    source,
    isEnabled: canEdit,
    onDrop: editor.dropBlock,
  });
  const isOverBin = (bin: "button" | "palette"): boolean | null =>
    drag === null ? null : drag.target?.kind === "bin" && drag.target.bin === bin;
  const paletteItems = useMemo(() => getPaletteItems(doc.mode), [doc.mode]);

  const gridMapKey = useMemo(
    () => (doc.gridMap !== undefined ? JSON.stringify(doc.gridMap) : ""),
    [doc.gridMap],
  );

  // Initial empty stage before explicit start (0 VM block steps executed, 0 PRIMM spoiler)
  const initialStage = useMemo(
    () =>
      createInitialStagePackets({
        mode: doc.mode,
        ...(doc.gridMap !== undefined ? { gridMap: doc.gridMap } : {}),
      }),
    [doc.mode, gridMapKey],
  );

  const resetRunState = useCallback(() => {
    setExecutedRun(null);
    setCursor(0);
    setMode("inspect");
    setIsPlaying(false);
    setShowGhostPath(false);
    setBackJumpLabelDe(null);
  }, []);

  // Stop playback when the user edits without auto-rerunning the VM
  useEffect(() => {
    setIsPlaying(false);
    setBackJumpLabelDe(null);
  }, [source]);

  // Reset cached run when switching stage mode or grid level (e.g. loading another template)
  useEffect(() => {
    resetRunState();
  }, [doc.mode, gridMapKey, resetRunState]);

  const isStale = executedRun !== null && executedRun.source !== source;
  const freshRun = executedRun !== null && !isStale ? executedRun.run : null;
  const hasRun = executedRun !== null;
  const stepCount = freshRun?.trace.length ?? 0;

  const ensureFreshRun = useCallback((): { readonly run: BlocksRunResult; readonly wasStale: boolean } => {
    if (executedRun !== null && executedRun.source === source) {
      return { run: executedRun.run, wasStale: false };
    }
    const run = runBlocksProgram(doc);
    setExecutedRun({ source, doc, run });
    return { run, wasStale: true };
  }, [doc, executedRun, source]);

  // Playback timer: advances cached cursor in O(1) with ZERO VM re-runs
  useEffect(() => {
    if (!isPlaying || freshRun === null || stepCount === 0) {
      return;
    }
    const interval = window.setInterval(() => {
      setCursor((prev) => {
        const next = prev + 1;
        if (next >= stepCount) {
          setIsPlaying(false);
          return stepCount;
        }
        return next;
      });
    }, playbackIntervalMs(playbackSpeed));
    return () => window.clearInterval(interval);
  }, [freshRun, isPlaying, playbackSpeed, stepCount]);

  const handleSelectMode = useCallback(
    (nextMode: BlocksExecutionMode) => {
      if (opened.status === "unreadable") {
        return;
      }
      setBackJumpLabelDe(null);
      if (nextMode === "inspect") {
        ensureFreshRun();
        setMode("inspect");
        setIsPlaying(false);
        setShowGhostPath(false);
        setCursor(0);
        return;
      }
      if (nextMode === "play") {
        const { run, wasStale } = ensureFreshRun();
        setMode("play");
        setShowGhostPath(false);
        if (wasStale || cursor >= run.trace.length) {
          setCursor(0);
        }
        setIsPlaying(run.trace.length > 0);
        return;
      }
      const { run } = ensureFreshRun();
      setMode("instant");
      setIsPlaying(false);
      setShowGhostPath(true);
      setCursor(run.trace.length);
    },
    [cursor, ensureFreshRun, opened.status],
  );

  const handleExplicitRun = useCallback(() => {
    if (opened.status === "unreadable") {
      return;
    }
    const run = runBlocksProgram(doc);
    setExecutedRun({ source, doc, run });
    setBackJumpLabelDe(null);
    setInspectorTab("stage");
    setFocusTabRequest((prev) => ({
      tabId: "stage",
      seq: (prev?.seq ?? 0) + 1,
      revealOnCompact: true,
    }));
    if (mode === "instant") {
      setIsPlaying(false);
      setShowGhostPath(true);
      setCursor(run.trace.length);
      return;
    }
    // From PRIMM inspect start state or play mode, explicit "Ausführen" plays visibly step-by-step
    setMode("play");
    setShowGhostPath(false);
    setCursor(0);
    setIsPlaying(run.trace.length > 0);
  }, [doc, mode, opened.status, source]);

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (opened.status === "unreadable") {
      return;
    }
    setBackJumpLabelDe(null);
    const { run, wasStale } = ensureFreshRun();
    if (wasStale || cursor >= run.trace.length) {
      setCursor(0);
    }
    setIsPlaying(run.trace.length > 0);
  }, [cursor, ensureFreshRun, isPlaying, opened.status]);

  const handleStepBack = useCallback(() => {
    setIsPlaying(false);
    setBackJumpLabelDe(null);
    setCursor((prev) => Math.max(0, prev - 1));
  }, []);

  const handleStepForward = useCallback(() => {
    if (opened.status === "unreadable") {
      return;
    }
    const { run, wasStale } = ensureFreshRun();
    setIsPlaying(false);
    setBackJumpLabelDe(null);
    if (wasStale) {
      if (mode === "instant") {
        setMode("inspect");
        setShowGhostPath(false);
      }
      setCursor(run.trace.length > 0 ? 1 : 0);
      return;
    }
    setCursor((prev) => Math.min(run.trace.length, prev + 1));
  }, [ensureFreshRun, mode, opened.status]);

  const handleSeekCursor = useCallback(
    (nextCursor: number) => {
      setIsPlaying(false);
      setBackJumpLabelDe(null);
      setCursor(clampTimelineCursor(nextCursor, stepCount));
    },
    [stepCount],
  );

  const activeFrame = useMemo(() => getFrameAtCursor(freshRun, cursor), [cursor, freshRun]);
  const varDiffs = useMemo(() => diffFrameVars(activeFrame), [activeFrame]);
  const diagnostics = useMemo(
    () =>
      executedRun !== null && !isStale
        ? analyzeBlocksDiagnostics(executedRun.doc, executedRun.run)
        : [],
    [executedRun, isStale],
  );

  // Stage renders from cached packets & exact encoder seq — ZERO VM re-runs when scrubbing!
  const stagePackets =
    executedRun !== null ? executedRun.run.packets : initialStage.packets;
  const stageSeekSeq =
    executedRun !== null
      ? getStageSeqForCursor(executedRun.run, executedRun.run.initSeq, cursor)
      : initialStage.initSeq;

  const activeBlockId = activeFrame?.blockId ?? null;
  const highlightedBlockId = activeBlockId ?? selectedBlock?.id ?? null;

  const liveBadges = useMemo((): BlockLiveBadges | undefined => {
    if (freshRun === null) {
      return undefined;
    }
    const diagnosticBlockIds =
      diagnostics.length > 0 ? new Set(diagnostics.map((item) => item.blockId)) : undefined;

    let varChips: BlockLiveBadges["varChips"] = null;
    if (activeFrame !== null && varDiffs.length > 0) {
      const activeNode = findBlockPath(doc, activeFrame.blockId)?.block;
      const names = new Set<string>(activeNode !== undefined ? collectBlockVarNames(activeNode) : []);
      for (const changedName of activeFrame.changedVars ?? []) {
        names.add(changedName);
      }
      const diffByName = new Map(varDiffs.map((v) => [v.name, v]));
      const chips: BlockLiveVarChip[] = [];
      for (const varName of names) {
        const diff = diffByName.get(varName);
        if (diff === undefined) {
          continue;
        }
        chips.push({
          name: diff.name,
          textDe: diff.formattedDe,
          changed: diff.changed,
        });
      }
      if (chips.length > 0) {
        varChips = { blockId: activeFrame.blockId, chips };
      }
    }

    const branchDecision =
      activeFrame !== null && activeFrame.branchTaken !== undefined
        ? { blockId: activeFrame.blockId, taken: activeFrame.branchTaken }
        : null;

    if (
      activeFrame?.activeLoops === undefined &&
      branchDecision === null &&
      varChips === null &&
      diagnosticBlockIds === undefined
    ) {
      return undefined;
    }
    return {
      ...(activeFrame?.activeLoops !== undefined ? { loops: activeFrame.activeLoops } : {}),
      ...(branchDecision !== null ? { branchDecision } : {}),
      ...(varChips !== null ? { varChips } : {}),
      ...(diagnosticBlockIds !== undefined ? { diagnosticBlockIds } : {}),
    };
  }, [activeFrame, diagnostics, doc, freshRun, varDiffs]);

  const xrayEmission = useMemo(
    () => (xrayLang === "python" ? emitBlocksToPython(doc) : emitBlocksToJava(doc)),
    [doc, xrayLang],
  );

  const handleStageAnchor = useCallback(
    (anchor: SourceAnchor, detail?: StageHitTestResult) => {
      if (freshRun !== null) {
        const match = findTraceStepForStageHit(freshRun, anchor, detail?.seq, cursor);
        if (match !== null) {
          setIsPlaying(false);
          setCursor(match.cursor);
          revealBlock(match.blockId);
          const blockNode = findBlockPath(doc, match.blockId)?.block;
          const blockLabel = blockNode !== undefined ? `„${getBlockTextDe(blockNode)}“` : match.blockId;
          const iterLabel =
            match.loopProgress !== undefined
              ? match.loopProgress.total !== undefined
                ? ` · Durchlauf ${match.loopProgress.current} / ${match.loopProgress.total}`
                : ` · Durchlauf ${match.loopProgress.current}`
              : "";
          setBackJumpLabelDe(`${blockLabel} · Schritt ${match.cursor}${iterLabel}`);
          return;
        }
      }
      if (anchor.blockId !== undefined) {
        revealBlock(anchor.blockId);
      }
    },
    [cursor, doc, freshRun, revealBlock],
  );

  const handleJumpToDiagnostic = useCallback(
    (item: BlocksDiagnosticItem) => {
      setIsPlaying(false);
      setBackJumpLabelDe(null);
      if (item.stepIndex !== null && freshRun !== null) {
        setMode("inspect");
        setCursor(clampTimelineCursor(item.stepIndex + 1, freshRun.trace.length));
      }
      revealBlock(item.blockId);
    },
    [freshRun, revealBlock],
  );

  const togglePinStageHud = useCallback(() => setPinStageHud((prev) => !prev), []);
  const dismissBackJump = useCallback(() => setBackJumpLabelDe(null), []);

  const secondaryTabs = useMemo((): readonly WorkbenchInspectorTab[] => {
    const footer = (
      <TimeTravelBar
        mode={mode}
        onSelectMode={handleSelectMode}
        speed={playbackSpeed}
        onSelectSpeed={setPlaybackSpeed}
        isPlaying={isPlaying}
        onTogglePlay={handleTogglePlay}
        cursor={cursor}
        stepCount={stepCount}
        hasRun={hasRun}
        isStale={isStale}
        activeFrame={activeFrame}
        varDiffs={varDiffs}
        pinStageHud={pinStageHud}
        onTogglePinStageHud={togglePinStageHud}
        backJumpLabelDe={backJumpLabelDe}
        onDismissBackJump={dismissBackJump}
        onStepBack={handleStepBack}
        onStepForward={handleStepForward}
        onSeekCursor={handleSeekCursor}
        onRunNow={handleExplicitRun}
      />
    );
    const hudOverlay = pinStageHud ? (
      <StageHudOverlay
        cursor={cursor}
        stepCount={stepCount}
        hasRun={hasRun}
        isStale={isStale}
        activeFrame={activeFrame}
        varDiffs={varDiffs}
      />
    ) : null;
    return [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: () => (
          <StagePanel
            packets={stagePackets}
            seekSeq={stageSeekSeq}
            showGhostPath={showGhostPath}
            onShowGhostPathChange={setShowGhostPath}
            showProtractor={showProtractor}
            onShowProtractorChange={setShowProtractor}
            hudOverlay={hudOverlay}
            diagnostics={diagnostics}
            {...(freshRun?.error !== undefined ? { runtimeError: freshRun.error } : {})}
            onJumpToDiagnostic={handleJumpToDiagnostic}
            onSelectSourceAnchor={handleStageAnchor}
            footer={footer}
          />
        ),
      },
      {
        id: "xray",
        labelDe: "Code (X-Ray)",
        shortLabelDe: "Code",
        render: () => (
          <XRayPanel
            emission={xrayEmission}
            highlightedBlockId={highlightedBlockId}
            onSelectLanguage={setXrayLang}
            onSelectBlock={revealBlock}
            footer={footer}
          />
        ),
      },
      {
        id: "vars",
        labelDe: "Variablen",
        render: () => (
          <VariablesPanel
            run={freshRun}
            frame={activeFrame}
            cursor={cursor}
            varDiffs={varDiffs}
            diagnostics={diagnostics}
            pinStageHud={pinStageHud}
            onTogglePinStageHud={togglePinStageHud}
            onJumpToDiagnostic={handleJumpToDiagnostic}
            footer={footer}
          />
        ),
      },
    ];
  }, [
    activeFrame,
    backJumpLabelDe,
    cursor,
    diagnostics,
    dismissBackJump,
    freshRun,
    handleExplicitRun,
    handleJumpToDiagnostic,
    handleSeekCursor,
    handleSelectMode,
    handleStageAnchor,
    handleStepBack,
    handleStepForward,
    handleTogglePlay,
    hasRun,
    highlightedBlockId,
    isPlaying,
    isStale,
    mode,
    pinStageHud,
    playbackSpeed,
    revealBlock,
    showGhostPath,
    showProtractor,
    stagePackets,
    stageSeekSeq,
    stepCount,
    togglePinStageHud,
    varDiffs,
    xrayEmission,
  ]);

  useEffect(() => {
    onSecondarySlotChange?.({
      tabs: secondaryTabs,
      defaultTabId: "stage",
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [focusTabRequest, onSecondarySlotChange, secondaryTabs]);
  useEffect(() => () => onSecondarySlotChange?.(null), [onSecondarySlotChange]);

  const paletteToggleDe = paletteOpen ? "Bausteine ausblenden" : "+ Bausteine einfügen";
  const markPlaceDe = describeInsertionPointDe(doc, editor.insertionPoint);
  const presetId = BLOCKS_PRESETS.find((p) => p.document.meta?.title === doc.meta?.title)?.id ?? "";
  const isSplitSlot = onSecondarySlotChange !== undefined;
  const runMetaDe =
    freshRun !== null
      ? `${freshRun.stepsExecuted} Schritte`
      : isStale
        ? "Geändert"
        : "Bereit";

  const editorPane = (
    <div
      ref={editor.paneRef}
      class="oide-workspace-pane oide-blk-editor"
      data-standalone={!isSplitSlot}
      data-dragging={drag !== null}
    >
      <div role="toolbar" aria-label="Blöcke-Steuerung" class="oide-toolbar oide-toolbar--bar">
        <button
          type="button"
          class="oide-btn oide-btn--primary"
          disabled={opened.status === "unreadable"}
          onClick={handleExplicitRun}
        >
          <PlayIcon size={16} />
          <span>Ausführen</span>
        </button>
        <select
          aria-label="Block-Vorlage auswählen"
          class="oide-select oide-toolbar-select"
          disabled={!canEdit}
          value={presetId}
          onChange={(e) => {
            const preset = BLOCKS_PRESETS.find(({ id }) => id === e.currentTarget.value);
            e.currentTarget.value = presetId; // names the loaded template, not the wish
            if (preset !== undefined) {
              if (flattenBlockIds(doc).length === 0) {
                resetRunState();
              }
              editor.requestTemplate(preset);
            }
          }}
        >
          <option value="">Vorlage laden…</option>
          {BLOCKS_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.labelDe}
            </option>
          ))}
        </select>
        {canEdit ? (
          <HistoryButtons
            canUndo={editor.canUndo}
            canRedo={editor.canRedo}
            onTravel={(direction) => editor.travelHistory(direction, false)}
          />
        ) : null}
        <span class="oide-toolbar-meta">
          {doc.mode === "turtle" ? "Turtle" : "GridWorld"} · {runMetaDe}
        </span>
      </div>

      {canEdit ? (
        <div class="oide-blk-toolrow">
          <button
            type="button"
            class="oide-btn"
            aria-expanded={paletteOpen}
            aria-controls={PALETTE_ID}
            aria-label={paletteToggleDe}
            onClick={() => setPaletteOpen((prev) => !prev)}
          >
            <span class="oide-blk-plus" aria-hidden="true" />
            <span class="oide-blk-toggle-text">{paletteToggleDe}</span>
          </button>
          <BlockActionBar
            selectedTextDe={selectedBlock === null ? null : getBlockTextDe(selectedBlock)}
            isEnabled={editor.canApplyAction}
            pressedActions={[
              ...(selectedBlock?.disabled === true ? (["pause"] as const) : []),
              ...(editor.wrapIds.length > 0 ? (["wrap"] as const) : []),
            ]}
            isOverBin={isOverBin("button")}
            onAction={(action) =>
              selectedBlock !== null && editor.applyAction(action, selectedBlock.id)
            }
          />
          {!paletteOpen && editor.recentItems.length > 0 ? (
            <div class="oide-blk-recent" role="group" aria-label="Zuletzt benutzte Bausteine">
              {editor.recentItems.map((item) => (
                <PaletteButton key={item.labelDe} item={item} onInsert={editor.insertItem} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {editor.notice !== null ? (
        <p role="alert" class="oide-blk-notice oide-card oide-card--warning">
          {editor.notice}
        </p>
      ) : null}
      <p role="status" class="oide-sr-only">
        {editor.announcement}
      </p>

      {opened.status === "unreadable" ? (
        <UnreadableProgramNotice detail={opened.detail} />
      ) : (
        <div class="oide-blk-body">
          {canEdit && paletteOpen ? (
            <BlockPalette
              id={PALETTE_ID}
              items={paletteItems}
              onInsert={editor.insertItem}
              onLeave={editor.leavePalette}
              isOverBin={isOverBin("palette")}
            />
          ) : null}
          <div class="oide-blk-viewport">
            <BlockTreeView
              doc={doc}
              readOnly={!canEdit}
              selectedBlockId={selectedBlock?.id ?? null}
              activeBlockId={activeBlockId}
              {...(liveBadges !== undefined ? { liveBadges } : {})}
              insertionPoint={editor.insertionPoint}
              markedBlockIds={editor.wrapIds}
              onSelectBlock={editor.selectBlock}
              onSelectInsertionPoint={editor.selectInsertionPoint}
              onMarkVisibilityChange={setMarkVisibility}
              onUpdateBlock={editor.replaceBlock}
              onValueLeft={editor.endTyping}
              revision={editor.revision}
              {...(canEdit
                ? {
                    onBlockKeyDown: editor.handleBlockKeyDown,
                    onInsertionKeyDown: editor.handleInsertionKeyDown,
                    onGripPointerDown: startDrag,
                  }
                : {})}
              {...(drag !== null
                ? {
                    draggedBlockId: drag.blockId,
                    dropPoint: drag.target?.kind === "place" ? drag.target.point : null,
                  }
                : {})}
            />
            {editor.wrapIds.length > 0 ? (
              <WrapCard
                count={editor.wrapIds.length}
                onWrap={editor.wrapBlocks}
                onCancel={editor.cancelWrap}
              />
            ) : editor.deletedTextDe !== null && editor.canUndo ? (
              <div class="oide-blk-card">
                <span>{editor.deletedTextDe}</span>
                <button
                  type="button"
                  class="oide-btn"
                  onClick={() => editor.travelHistory("undo", true)}
                >
                  Rückgängig
                </button>
              </div>
            ) : null}
            {canEdit && drag === null && markVisibility !== "visible" ? (
              <button
                type="button"
                class="oide-btn oide-blk-mark-hint"
                data-side={markVisibility}
                aria-label={`Einfügestelle zeigen: ${markPlaceDe}`}
                onClick={editor.revealInsertionPoint}
              >
                <span class="oide-blk-plus" aria-hidden="true" />
                <span>
                  {markVisibility === "above" ? "↑ " : markVisibility === "below" ? "↓ " : ""}
                  Einfügen {markPlaceDe}
                </span>
              </button>
            ) : null}
          </div>
        </div>
      )}
      {drag !== null ? (
        <div class="oide-blk-drag-layer" aria-hidden="true">
          <div ref={pictureRef}>
            <BlockPicture doc={doc} blockId={drag.blockId} />
          </div>
        </div>
      ) : null}
      {editor.pendingTemplate !== null ? (
        <ReplaceProgramDialog
          templateLabelDe={editor.pendingTemplate.labelDe}
          onCancel={editor.cancelTemplate}
          onConfirm={() => {
            if (editor.pendingTemplate !== null) {
              resetRunState();
              editor.replaceProgram(editor.pendingTemplate);
            }
          }}
        />
      ) : null}
    </div>
  );

  if (isSplitSlot) {
    return editorPane;
  }

  const standaloneTabItems: readonly AdaptiveTabItem[] = secondaryTabs.map((tab) => ({
    id: tab.id,
    label: tab.labelDe,
    ...(tab.shortLabelDe !== undefined ? { shortLabel: tab.shortLabelDe } : {}),
    ...(tab.icon !== undefined ? { icon: tab.icon } : {}),
  }));
  return (
    <div class="oide-workspace-pane--standalone-grid">
      {editorPane}
      <div class="oide-workspace-pane" style={{ minHeight: 0 }}>
        <div class="oide-tabbar-strip">
          <AdaptiveTabBar
            items={standaloneTabItems}
            activeId={inspectorTab}
            onSelect={(id) => setInspectorTab(id as InspectorTab)}
            ariaLabel="Bühne und Röntgenblick"
            variant="segmented"
          />
        </div>
        <div style={{ flex: "1 1 auto", overflow: "auto", minHeight: 0, minWidth: 0 }}>
          {secondaryTabs.find((tab) => tab.id === inspectorTab)?.render()}
        </div>
      </div>
    </div>
  );
}
