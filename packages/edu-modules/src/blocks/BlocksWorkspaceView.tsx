import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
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
import {
  StagePanel,
  TimeTravelBar,
  VariablesPanel,
  XRayPanel,
} from "./BlocksInspectorPanels.js";
import { BlockPicture, BlockTreeView, type MarkVisibility } from "./BlockTreeView.js";
import { BLOCKS_PRESETS } from "./examples.js";
import { GridLevelEditorDialog } from "./GridLevelEditorDialog.js";
import {
  evaluateGridVariants,
  listGridMaps,
  PRIMARY_GRID_MAP_ID,
  type GridVariantsEvaluationResult,
} from "./grid-variants.js";
import { getPaletteItems } from "./palette-items.js";
import {
  canInsertBlockUnderPolicy,
  evaluateBlocksPolicy,
  filterPaletteItemsByPolicy,
  getAllowedConditionOperators,
  isBlocksPolicyActive,
  normalizeBlocksPolicy,
  type BlocksPolicyConfig,
} from "./policy.js";
import { ReplaceProgramDialog } from "./ReplaceProgramDialog.js";
import { openBlockProgram } from "./program-source.js";
import { useBlockDrag } from "./use-block-drag.js";
import { useBlockEditor, type WrapperKind } from "./use-block-editor.js";
import { DEFAULT_GRID_MAP, runBlocksProgram } from "./vm.js";
import { emitBlocksToJava, emitBlocksToPython } from "./xray.js";

export interface BlocksWorkspaceViewProps {
  readonly source: string;
  /** Name of the shown file; notes and other texts are not opened as blocks. */
  readonly filePath?: string;
  readonly theme?: ThemeId;
  readonly profile?: UiProfileId;
  readonly readOnly?: boolean;
  /** Optional task-level toolbox/quota/maxBlocks policy from `oide.yaml` (`runtime.blocks`). */
  readonly blocksPolicy?: BlocksPolicyConfig;
  /** True in locked exam mode: hides level editor and extra-blocks differentiation toggle. */
  readonly inExam?: boolean;
  /**
   * True when server-side grading uses canonical GridWorld maps (`hiddenSpec`):
   * hides „Level bearbeiten“ so learners never mistakenly think map edits alter grading (#153 M4).
   */
  readonly hasServerGridSpec?: boolean;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/X-Ray/Variables into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

type InspectorTab = "stage" | "xray" | "vars";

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
  canWrapRepeat,
  canWrapIfElse,
  onWrap,
  onCancel,
}: {
  readonly count: number;
  readonly canWrapRepeat: boolean;
  readonly canWrapIfElse: boolean;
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
      {canWrapRepeat ? (
        <button type="button" class="oide-btn" onClick={() => onWrap("repeat")}>
          In „Wiederhole“
        </button>
      ) : null}
      {canWrapIfElse ? (
        <button type="button" class="oide-btn" onClick={() => onWrap("if_else")}>
          In „Wenn“
        </button>
      ) : null}
      <button type="button" class="oide-btn" onClick={onCancel}>
        Abbrechen
      </button>
    </div>
  );
}

/** Compact multi-map pass/fail list with 1-click stage preview (#153). */
function GridVariantsBar({
  report,
  activeMapId,
  onSelectMap,
  onClose,
}: {
  readonly report: GridVariantsEvaluationResult;
  readonly activeMapId: string;
  readonly onSelectMap: (mapId: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <div
      class="oide-blk-variants"
      role="region"
      aria-label="Testergebnisse auf allen sichtbaren Karten"
    >
      <div class="oide-blk-variants-head">
        <strong>
          {report.passed
            ? `Alle ${report.totalMaps} Karten bestanden ✓`
            : `Karten-Test: ${report.passedMaps} von ${report.totalMaps} bestanden`}
        </strong>
        <button type="button" class="oide-btn oide-btn--compact" onClick={onClose}>
          Schließen
        </button>
      </div>
      <div class="oide-blk-variants-list" role="group" aria-label="Testkarten wählen">
        {report.maps.map((map) => (
          <button
            key={map.id}
            type="button"
            class="oide-btn oide-btn--compact oide-blk-variant-item"
            data-passed={map.passed}
            aria-pressed={activeMapId === map.id}
            onClick={() => onSelectMap(map.id)}
          >
            <span class="oide-blk-variant-mark" aria-hidden="true">
              {map.passed ? "✓" : "✗"}
            </span>
            <span>
              {map.title}
              {map.reasonDe !== undefined ? ` — ${map.reasonDe}` : ""}
            </span>
          </button>
        ))}
      </div>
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
 * blocks by their grip, or use the keyboard. This shell connects editing (`use-block-editor.ts`),
 * dragging, policy enforcement (#152), GridWorld level editor & multi-map tests (#153), tree,
 * palette and inspector views.
 */
function BlocksEditor({
  source,
  profile,
  readOnly = false,
  blocksPolicy,
  inExam = false,
  hasServerGridSpec = false,
  onChange,
  onSecondarySlotChange,
}: BlocksWorkspaceViewProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("stage");
  const [xrayLang, setXrayLang] = useState<"python" | "java">("python");
  const [scrubStep, setScrubStep] = useState<number | null>(null);
  const [markVisibility, setMarkVisibility] = useState<MarkVisibility>("visible");
  const [paletteOpen, setPaletteOpen] = usePaletteOpen();
  const [extraBlocksUnlocked, setExtraBlocksUnlocked] = useState<boolean>(false);
  const [levelEditorOpen, setLevelEditorOpen] = useState<boolean>(false);
  const [showVariantResults, setShowVariantResults] = useState<boolean>(false);
  const [previewMapId, setPreviewMapId] = useState<string | null>(null);
  const [focusTabRequest, setFocusTabRequest] = useState<WorkbenchSecondaryTabFocusRequest | null>(
    null,
  );
  const leaveTimeTravel = useCallback(() => setScrubStep(null), []);
  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);

  const metaPolicyFromSource = useMemo<BlocksPolicyConfig | undefined>(() => {
    if (blocksPolicy !== undefined) {
      return undefined;
    }
    const parsed = openBlockProgram(source);
    return parsed.status === "ready"
      ? normalizeBlocksPolicy(parsed.doc.meta?.blocksPolicy)
      : undefined;
  }, [blocksPolicy, source]);
  const activePolicy = blocksPolicy ?? metaPolicyFromSource;
  const canToggleExtraBlocks =
    !readOnly && !inExam && activePolicy?.allowExtraBlocksToggle === true;

  useEffect(() => {
    if (!canToggleExtraBlocks && extraBlocksUnlocked) {
      setExtraBlocksUnlocked(false);
    }
  }, [canToggleExtraBlocks, extraBlocksUnlocked]);

  const extraUnlockedActive = canToggleExtraBlocks && extraBlocksUnlocked;
  const editor = useBlockEditor({
    source,
    readOnly,
    policy: activePolicy,
    extraBlocksUnlocked: extraUnlockedActive,
    isModalOpen: levelEditorOpen,
    onChange,
    onInteract: leaveTimeTravel,
    onOpenPalette: openPalette,
  });
  const { opened, doc, canEdit, selectedBlock, revealBlock } = editor;

  const policyActive = isBlocksPolicyActive(activePolicy);
  const policyEval = useMemo(
    () => (policyActive ? evaluateBlocksPolicy(doc, activePolicy) : null),
    [activePolicy, doc, policyActive],
  );

  const { drag, pictureRef, startDrag } = useBlockDrag({
    paneRef: editor.paneRef,
    source,
    isEnabled: canEdit,
    onDrop: editor.dropBlock,
  });
  const isOverBin = (bin: "button" | "palette"): boolean | null =>
    drag === null ? null : drag.target?.kind === "bin" && drag.target.bin === bin;

  const basePaletteItems = useMemo(() => getPaletteItems(doc.mode), [doc.mode]);
  const paletteEntries = useMemo(
    () =>
      filterPaletteItemsByPolicy(basePaletteItems, doc, activePolicy, {
        extraBlocksUnlocked: extraUnlockedActive,
      }),
    [activePolicy, basePaletteItems, doc, extraUnlockedActive],
  );
  const allowedConditionOps = useMemo(
    () =>
      getAllowedConditionOperators(activePolicy, {
        extraBlocksUnlocked: extraUnlockedActive,
      }),
    [activePolicy, extraUnlockedActive],
  );

  const canWrapRepeat = useMemo(() => {
    const wrapper = basePaletteItems.find((item) => item.block.kind === "repeat")?.block;
    return (
      wrapper !== undefined &&
      canInsertBlockUnderPolicy(doc, wrapper, activePolicy, {
        extraBlocksUnlocked: extraUnlockedActive,
      }).allowed
    );
  }, [activePolicy, basePaletteItems, doc, extraUnlockedActive]);

  const canWrapIfElse = useMemo(() => {
    const wrapper = basePaletteItems.find((item) => item.block.kind === "if_else")?.block;
    return (
      wrapper !== undefined &&
      canInsertBlockUnderPolicy(doc, wrapper, activePolicy, {
        extraBlocksUnlocked: extraUnlockedActive,
      }).allowed
    );
  }, [activePolicy, basePaletteItems, doc, extraUnlockedActive]);

  // GridWorld direct level editor (M4 security guard: hidden in exams or server-graded grid tasks)
  const canEditGridLevel =
    doc.mode === "grid" && canEdit && !inExam && !hasServerGridSpec;
  useEffect(() => {
    if (!canEditGridLevel && levelEditorOpen) {
      setLevelEditorOpen(false);
    }
  }, [canEditGridLevel, levelEditorOpen]);

  // GridWorld multi-map testing (visible variants only in student UI, 100% serverless #153/#164)
  const visibleGridMaps = useMemo(
    () => (doc.mode === "grid" ? listGridMaps(doc, { includeHidden: false }) : []),
    [doc],
  );
  const hasVisibleVariants = doc.mode === "grid" && visibleGridMaps.length > 1;
  useEffect(() => {
    if (!hasVisibleVariants) {
      setShowVariantResults(false);
      setPreviewMapId(null);
    } else if (
      previewMapId !== null &&
      !visibleGridMaps.some((entry) => entry.id === previewMapId)
    ) {
      setPreviewMapId(null);
    }
  }, [hasVisibleVariants, previewMapId, visibleGridMaps]);

  const variantReport = useMemo(
    () =>
      showVariantResults && hasVisibleVariants
        ? evaluateGridVariants(doc, { includeHidden: false })
        : null,
    [doc, hasVisibleVariants, showVariantResults],
  );

  const previewMapEntry = useMemo(
    () =>
      previewMapId === null
        ? null
        : (visibleGridMaps.find((entry) => entry.id === previewMapId) ?? null),
    [previewMapId, visibleGridMaps],
  );
  const executionDoc = useMemo(
    () =>
      previewMapEntry !== null
        ? { ...doc, gridMap: previewMapEntry.gridMap }
        : doc,
    [doc, previewMapEntry],
  );

  const fullRun = useMemo(() => runBlocksProgram(executionDoc), [executionDoc]);
  const stepCount = fullRun.trace.length;
  const stepIndex = scrubStep === null ? stepCount - 1 : Math.min(stepCount - 1, scrubStep);
  const activeFrame = fullRun.trace[stepIndex] ?? null;
  const stagePackets = useMemo(
    () =>
      stepIndex < 0 || stepIndex >= stepCount - 1
        ? fullRun.packets
        : runBlocksProgram(executionDoc, { maxSteps: stepIndex + 1 }).packets,
    [executionDoc, fullRun.packets, stepCount, stepIndex],
  );
  const activeBlockId = scrubStep === null ? null : (activeFrame?.blockId ?? null);
  const highlightedBlockId = activeBlockId ?? selectedBlock?.id ?? null;
  const xrayEmission = useMemo(
    () => (xrayLang === "python" ? emitBlocksToPython(doc) : emitBlocksToJava(doc)),
    [doc, xrayLang],
  );
  const handleStageAnchor = useCallback(
    (anchor: SourceAnchor) => {
      if (anchor.blockId !== undefined) {
        revealBlock(anchor.blockId);
      }
    },
    [revealBlock],
  );

  const revealStage = useCallback(() => {
    setScrubStep(null);
    setInspectorTab("stage");
    setFocusTabRequest((prev) => ({
      tabId: "stage",
      seq: (prev?.seq ?? 0) + 1,
      revealOnCompact: true,
    }));
  }, []);

  const handleSelectPreviewMap = useCallback(
    (mapId: string) => {
      setPreviewMapId(mapId === PRIMARY_GRID_MAP_ID ? null : mapId);
      revealStage();
    },
    [revealStage],
  );

  const secondaryTabs = useMemo((): readonly WorkbenchInspectorTab[] => {
    const footer = (
      <TimeTravelBar stepIndex={stepIndex} stepCount={stepCount} onSeek={setScrubStep} />
    );
    const stageHeader =
      variantReport !== null ? (
        <GridVariantsBar
          report={variantReport}
          activeMapId={previewMapId ?? PRIMARY_GRID_MAP_ID}
          onSelectMap={handleSelectPreviewMap}
          onClose={() => {
            setShowVariantResults(false);
            setPreviewMapId(null);
          }}
        />
      ) : previewMapEntry !== null ? (
        <div class="oide-blk-variants oide-blk-variants--compact" role="status">
          <span>
            Vorschau: <strong>{previewMapEntry.title}</strong>
          </span>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={() => setPreviewMapId(null)}
          >
            Zur Hauptkarte
          </button>
        </div>
      ) : null;
    return [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: () => (
          <StagePanel
            packets={stagePackets}
            onSelectSourceAnchor={handleStageAnchor}
            header={stageHeader}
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
          <VariablesPanel run={fullRun} frame={activeFrame} stepIndex={stepIndex} footer={footer} />
        ),
      },
    ];
  }, [
    activeFrame,
    fullRun,
    handleSelectPreviewMap,
    handleStageAnchor,
    highlightedBlockId,
    previewMapEntry,
    previewMapId,
    revealBlock,
    stagePackets,
    stepCount,
    stepIndex,
    variantReport,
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
      data-profile={profile}
      data-dragging={drag !== null}
    >
      <div role="toolbar" aria-label="Blöcke-Steuerung" class="oide-toolbar oide-toolbar--bar">
        <button
          type="button"
          class="oide-btn oide-btn--primary"
          disabled={opened.status === "unreadable"}
          onClick={revealStage}
        >
          <PlayIcon size={16} />
          <span>Ausführen</span>
        </button>
        {canEditGridLevel ? (
          <button
            type="button"
            class="oide-btn"
            onClick={() => setLevelEditorOpen(true)}
          >
            Level bearbeiten
          </button>
        ) : null}
        {hasVisibleVariants ? (
          <button
            type="button"
            class="oide-btn"
            aria-pressed={showVariantResults}
            onClick={() => {
              setShowVariantResults(true);
              revealStage();
            }}
          >
            Auf allen Karten testen
          </button>
        ) : null}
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
        <span class="oide-toolbar-meta">
          {doc.mode === "turtle" ? "Turtle" : "GridWorld"} · {fullRun.stepsExecuted} Schritte
          {policyEval !== null && policyEval.maxBlocks !== null
            ? ` · Blöcke: ${policyEval.blockCount}/${policyEval.maxBlocks}`
            : ""}
          {extraUnlockedActive ? " · Zusatz-Bausteine aktiv" : ""}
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
      {policyEval !== null && !policyEval.passed && !extraUnlockedActive ? (
        <div role="status" class="oide-blk-policy-bar oide-card oide-card--warning">
          {policyEval.messagesDe.join(" ")}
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
              items={paletteEntries.map((entry) => entry.item)}
              policyEntries={paletteEntries}
              onInsert={editor.insertItem}
              onLeave={editor.leavePalette}
              isOverBin={isOverBin("palette")}
              canToggleExtraBlocks={canToggleExtraBlocks}
              extraBlocksUnlocked={extraUnlockedActive}
              onToggleExtraBlocks={() => setExtraBlocksUnlocked((prev) => !prev)}
            />
          ) : null}
          <div class="oide-blk-viewport">
            <BlockTreeView
              doc={doc}
              readOnly={!canEdit}
              selectedBlockId={selectedBlock?.id ?? null}
              activeBlockId={activeBlockId}
              insertionPoint={editor.insertionPoint}
              markedBlockIds={editor.wrapIds}
              allowNotOperator={allowedConditionOps.allowNot}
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
                canWrapRepeat={canWrapRepeat}
                canWrapIfElse={canWrapIfElse}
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
              editor.replaceProgram(editor.pendingTemplate);
            }
          }}
        />
      ) : null}
      {levelEditorOpen && canEditGridLevel ? (
        <GridLevelEditorDialog
          initialLevel={doc.gridMap ?? DEFAULT_GRID_MAP}
          onCancel={() => setLevelEditorOpen(false)}
          onSave={(nextLevel) => {
            editor.updateGridMap(nextLevel);
            setLevelEditorOpen(false);
            setPreviewMapId(null);
            revealStage();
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
