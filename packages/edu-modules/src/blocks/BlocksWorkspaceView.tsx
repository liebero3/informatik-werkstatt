import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { isProgramFile, type ThemeId, type UiProfileId } from "@oide/contracts";
import type { SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  AdaptiveTabBar,
  PlayIcon,
  StageIcon,
  type AdaptiveTabItem,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import { BlockActionBar, HistoryButtons } from "./BlockActionBar.js";
import { BlockPalette, PaletteButton } from "./BlockPalette.js";
import { describeInsertionPointDe, getBlockTextDe } from "./block-registry.js";
import { BlocksParsonsDialog, BlocksPythonHandoffDialog } from "./BlocksBridgeDialogs.js";
import {
  StagePanel,
  TimeTravelBar,
  VariablesPanel,
  XRayPanel,
} from "./BlocksInspectorPanels.js";
import { BlockPicture, BlockTreeView, type MarkVisibility } from "./BlockTreeView.js";
import { BLOCKS_PRESETS } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { ReplaceProgramDialog } from "./ReplaceProgramDialog.js";
import type { BlockSyntaxMode } from "./syntax-labels.js";
import { blocksToParsons, type AutoParsonsResult } from "./to-parsons.js";
import {
  buildBlocksToPythonHandoff,
  type BlocksPythonHandoffBundle,
} from "./to-python-handoff.js";
import { useBlockDrag } from "./use-block-drag.js";
import { useBlockEditor, type WrapperKind } from "./use-block-editor.js";
import { runBlocksProgram } from "./vm.js";
import { computeChangedLineNumbers, emitBlocksToJava, emitBlocksToPython } from "./xray.js";

export interface BlocksWorkspaceViewProps {
  readonly source: string;
  /** Name of the shown file; notes and other texts are not opened as blocks. */
  readonly filePath?: string;
  readonly theme?: ThemeId;
  /** Age profile (`explorer` hides the code bridge by default; only `sek2` shows Java X-Ray). */
  readonly profile?: UiProfileId;
  readonly readOnly?: boolean;
  /** Controls visibility of the Auto-Parsons code puzzle practice button (false in exams or when help is disabled). */
  readonly canPracticeParsons?: boolean;
  /** Controls visibility of the one-way "In Python weiterbearbeiten" handoff (false in exams, watching mode, or topic focus). */
  readonly canHandoffToPython?: boolean;
  /** Optional title of a matching `continueFromSlug` Python follow-up assignment. */
  readonly pythonFollowUpTitleDe?: string;
  /** Called once the learner confirms handing off the current block program into Python. */
  readonly onHandoffToPython?: (bundle: BlocksPythonHandoffBundle) => void;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/X-Ray/Variables into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

export interface BlocksBridgePolicy {
  readonly showXrayTab: boolean;
  readonly showSyntaxToggle: boolean;
  readonly allowJavaXray: boolean;
  readonly showExplorerToggle: boolean;
}

/**
 * Pure profile policy for the Kl.-6 protection (#160):
 * - `explorer` (Kl. 6): code tab & syntax lens hidden by default, opt-in via a discreet toggle.
 * - `workshop` (Kl. 7-10): Python X-Ray & Deutsch|Python lens active; Java X-Ray stays hidden.
 * - `sek2` (EF-Q2): Python X-Ray & Deutsch|Python lens active plus optional Java X-Ray.
 */
export function resolveBlocksBridgePolicy(
  profile: UiProfileId,
  explorerCodeBridgeEnabled: boolean,
): BlocksBridgePolicy {
  const isExplorer = profile === "explorer";
  const bridgeVisible = !isExplorer || explorerCodeBridgeEnabled;
  return {
    showXrayTab: bridgeVisible,
    showSyntaxToggle: bridgeVisible,
    allowJavaXray: profile === "sek2",
    showExplorerToggle: isExplorer,
  };
}

type InspectorTab = "stage" | "xray" | "vars";

const PALETTE_ID = "oide-blocks-palette-drawer";
const XRAY_FLASH_DURATION_MS = 1500;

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
 * blocks by their grip, or use the keyboard. This shell only connects editing
 * (`use-block-editor.ts`), dragging, tree, palette and the views next to them.
 */
function BlocksEditor({
  source,
  profile = "workshop",
  readOnly = false,
  canPracticeParsons = true,
  canHandoffToPython = false,
  pythonFollowUpTitleDe,
  onHandoffToPython,
  onChange,
  onSecondarySlotChange,
}: BlocksWorkspaceViewProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("stage");
  const [xrayLang, setXrayLang] = useState<"python" | "java">("python");
  const [syntaxMode, setSyntaxMode] = useState<BlockSyntaxMode>("de");
  const [explorerCodeBridgeOpen, setExplorerCodeBridgeOpen] = useState<boolean>(false);
  const [hoveredBlockId, setHoveredBlockId] = useState<string | null>(null);
  const [flashedLines, setFlashedLines] = useState<ReadonlySet<number>>(() => new Set());
  const [parsonsResult, setParsonsResult] = useState<AutoParsonsResult | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<BlocksPythonHandoffBundle | null>(null);
  const [scrubStep, setScrubStep] = useState<number | null>(null);
  const [markVisibility, setMarkVisibility] = useState<MarkVisibility>("visible");
  const [paletteOpen, setPaletteOpen] = usePaletteOpen();
  const [focusTabRequest, setFocusTabRequest] = useState<WorkbenchSecondaryTabFocusRequest | null>(
    null,
  );
  const prevEmissionRef = useRef<{ readonly language: "python" | "java"; readonly code: string } | null>(
    null,
  );
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bridgePolicy = resolveBlocksBridgePolicy(profile, explorerCodeBridgeOpen);
  const effectiveSyntaxMode: BlockSyntaxMode = bridgePolicy.showSyntaxToggle ? syntaxMode : "de";
  const effectiveXrayLang: "python" | "java" = bridgePolicy.allowJavaXray ? xrayLang : "python";

  const leaveTimeTravel = useCallback(() => setScrubStep(null), []);
  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);
  const editor = useBlockEditor({
    source,
    readOnly,
    onChange,
    onInteract: leaveTimeTravel,
    onOpenPalette: openPalette,
    isExternalDialogOpen: parsonsResult !== null || pendingHandoff !== null,
  });
  const { opened, doc, canEdit, selectedBlock, revealBlock } = editor;
  const showParsonsPractice = canPracticeParsons === true && opened.status !== "unreadable";
  const showPythonHandoff =
    canHandoffToPython === true &&
    onHandoffToPython !== undefined &&
    opened.status !== "unreadable";

  useEffect(() => {
    if (!bridgePolicy.showXrayTab && inspectorTab === "xray") {
      setInspectorTab("stage");
    }
  }, [bridgePolicy.showXrayTab, inspectorTab]);

  useEffect(() => {
    if (!showParsonsPractice && parsonsResult !== null) {
      setParsonsResult(null);
    }
  }, [parsonsResult, showParsonsPractice]);

  useEffect(() => {
    if (!showPythonHandoff && pendingHandoff !== null) {
      setPendingHandoff(null);
    }
  }, [pendingHandoff, showPythonHandoff]);

  const { drag, pictureRef, startDrag } = useBlockDrag({
    paneRef: editor.paneRef,
    source,
    isEnabled: canEdit,
    onDrop: editor.dropBlock,
  });
  const isOverBin = (bin: "button" | "palette"): boolean | null =>
    drag === null ? null : drag.target?.kind === "bin" && drag.target.bin === bin;
  const paletteItems = useMemo(() => getPaletteItems(doc.mode), [doc.mode]);

  const fullRun = useMemo(() => runBlocksProgram(doc), [doc]);
  const stepCount = fullRun.trace.length;
  const stepIndex = scrubStep === null ? stepCount - 1 : Math.min(stepCount - 1, scrubStep);
  const activeFrame = fullRun.trace[stepIndex] ?? null;
  const stagePackets = useMemo(
    () =>
      stepIndex < 0 || stepIndex >= stepCount - 1
        ? fullRun.packets
        : runBlocksProgram(doc, { maxSteps: stepIndex + 1 }).packets,
    [doc, fullRun.packets, stepCount, stepIndex],
  );
  const activeBlockId = scrubStep === null ? null : (activeFrame?.blockId ?? null);
  const highlightedBlockId = activeBlockId ?? selectedBlock?.id ?? null;
  const xrayEmission = useMemo(
    () => (effectiveXrayLang === "python" ? emitBlocksToPython(doc) : emitBlocksToJava(doc)),
    [doc, effectiveXrayLang],
  );

  // Brief ~1.5 s line flash on edited lines (pure line comparison, zero diff library).
  useEffect(() => {
    const prev = prevEmissionRef.current;
    if (prev === null) {
      prevEmissionRef.current = { language: xrayEmission.language, code: xrayEmission.code };
      return;
    }
    if (prev.language !== xrayEmission.language) {
      prevEmissionRef.current = { language: xrayEmission.language, code: xrayEmission.code };
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      setFlashedLines(new Set());
      return;
    }
    if (prev.code === xrayEmission.code) {
      return;
    }
    const changed = computeChangedLineNumbers(prev.code, xrayEmission.code);
    prevEmissionRef.current = { language: xrayEmission.language, code: xrayEmission.code };
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (changed.length === 0) {
      setFlashedLines(new Set());
      return;
    }
    setFlashedLines(new Set(changed));
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setFlashedLines(new Set());
    }, XRAY_FLASH_DURATION_MS);
  }, [xrayEmission.code, xrayEmission.language]);

  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
    },
    [],
  );

  const openParsonsDialog = useCallback(() => {
    if (!showParsonsPractice) {
      return;
    }
    setParsonsResult(blocksToParsons(doc));
  }, [doc, showParsonsPractice]);

  const openPythonHandoffPreview = useCallback(() => {
    if (!showPythonHandoff) {
      return;
    }
    setPendingHandoff(buildBlocksToPythonHandoff(doc));
  }, [doc, showPythonHandoff]);

  const handleStageAnchor = useCallback(
    (anchor: SourceAnchor) => {
      if (anchor.blockId !== undefined) {
        revealBlock(anchor.blockId);
      }
    },
    [revealBlock],
  );

  const secondaryTabs = useMemo((): readonly WorkbenchInspectorTab[] => {
    const footer = (
      <TimeTravelBar stepIndex={stepIndex} stepCount={stepCount} onSeek={setScrubStep} />
    );
    const tabs: WorkbenchInspectorTab[] = [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: () => (
          <StagePanel
            packets={stagePackets}
            onSelectSourceAnchor={handleStageAnchor}
            footer={footer}
          />
        ),
      },
    ];
    if (bridgePolicy.showXrayTab) {
      tabs.push({
        id: "xray",
        labelDe: bridgePolicy.allowJavaXray ? "Code (X-Ray)" : "Python (X-Ray)",
        shortLabelDe: bridgePolicy.allowJavaXray ? "Code" : "Python",
        render: () => (
          <XRayPanel
            emission={xrayEmission}
            highlightedBlockId={highlightedBlockId}
            hoveredBlockId={hoveredBlockId}
            flashedLines={flashedLines}
            allowJava={bridgePolicy.allowJavaXray}
            onSelectLanguage={setXrayLang}
            onSelectBlock={revealBlock}
            onHoverBlock={setHoveredBlockId}
            footer={footer}
          />
        ),
      });
    }
    tabs.push({
      id: "vars",
      labelDe: "Variablen",
      render: () => (
        <VariablesPanel run={fullRun} frame={activeFrame} stepIndex={stepIndex} footer={footer} />
      ),
    });
    return tabs;
  }, [
    activeFrame,
    bridgePolicy.allowJavaXray,
    bridgePolicy.showXrayTab,
    flashedLines,
    fullRun,
    handleStageAnchor,
    highlightedBlockId,
    hoveredBlockId,
    revealBlock,
    stagePackets,
    stepCount,
    stepIndex,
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
          onClick={() => {
            setScrubStep(null);
            setInspectorTab("stage");
            setFocusTabRequest((prev) => ({
              tabId: "stage",
              seq: (prev?.seq ?? 0) + 1,
              revealOnCompact: true,
            }));
          }}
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
        {bridgePolicy.showExplorerToggle ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-pressed={explorerCodeBridgeOpen}
            onClick={() => setExplorerCodeBridgeOpen((prev) => !prev)}
          >
            {explorerCodeBridgeOpen ? "Python-Einblick ausblenden" : "Python-Einblick"}
          </button>
        ) : null}
        {bridgePolicy.showSyntaxToggle ? (
          <div
            class="oide-segmented oide-blk-syntax-toggle"
            role="group"
            aria-label="Block-Beschriftung"
          >
            <button
              type="button"
              class="oide-tab"
              aria-pressed={effectiveSyntaxMode === "de"}
              onClick={() => setSyntaxMode("de")}
            >
              Deutsch
            </button>
            <button
              type="button"
              class="oide-tab"
              aria-pressed={effectiveSyntaxMode === "python"}
              onClick={() => setSyntaxMode("python")}
            >
              Python
            </button>
          </div>
        ) : null}
        {bridgePolicy.showXrayTab && showParsonsPractice ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={openParsonsDialog}
          >
            Als Code-Puzzle üben
          </button>
        ) : null}
        {bridgePolicy.showXrayTab && showPythonHandoff ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={openPythonHandoffPreview}
          >
            In Python weiterbearbeiten
          </button>
        ) : null}
        <span class="oide-toolbar-meta">
          {doc.mode === "turtle" ? "Turtle" : "GridWorld"} · {fullRun.stepsExecuted} Schritte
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
              hoveredBlockId={hoveredBlockId}
              syntaxMode={effectiveSyntaxMode}
              insertionPoint={editor.insertionPoint}
              markedBlockIds={editor.wrapIds}
              onSelectBlock={editor.selectBlock}
              onHoverBlock={setHoveredBlockId}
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
            <BlockPicture doc={doc} blockId={drag.blockId} syntaxMode={effectiveSyntaxMode} />
          </div>
        </div>
      ) : null}
      {editor.pendingTemplate !== null ? (
        <ReplaceProgramDialog
          templateLabelDe={editor.pendingTemplate.labelDe}
          onCancel={editor.cancelTemplate}
          onConfirm={() => {
            if (editor.pendingTemplate !== null) {
              editor.replaceProgram(editor.pendingTemplate);
            }
          }}
        />
      ) : null}
      {parsonsResult !== null && showParsonsPractice ? (
        <BlocksParsonsDialog
          result={parsonsResult}
          {...(showPythonHandoff ? { onOpenInPython: openPythonHandoffPreview } : {})}
          onClose={() => setParsonsResult(null)}
        />
      ) : null}
      {pendingHandoff !== null && showPythonHandoff ? (
        <BlocksPythonHandoffDialog
          bundle={pendingHandoff}
          {...(pythonFollowUpTitleDe !== undefined
            ? { followUpTitleDe: pythonFollowUpTitleDe }
            : {})}
          onCancel={() => setPendingHandoff(null)}
          onConfirm={(bundle) => {
            setPendingHandoff(null);
            onHandoffToPython?.(bundle);
          }}
        />
      ) : null}
    </div>
  );

  if (isSplitSlot) {
    return editorPane;
  }

  const standaloneActiveTab = secondaryTabs.some((tab) => tab.id === inspectorTab)
    ? inspectorTab
    : "stage";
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
            activeId={standaloneActiveTab}
            onSelect={(id) => setInspectorTab(id as InspectorTab)}
            ariaLabel="Bühne und Röntgenblick"
            variant="segmented"
          />
        </div>
        <div style={{ flex: "1 1 auto", overflow: "auto", minHeight: 0, minWidth: 0 }}>
          {secondaryTabs.find((tab) => tab.id === standaloneActiveTab)?.render()}
        </div>
      </div>
    </div>
  );
}
