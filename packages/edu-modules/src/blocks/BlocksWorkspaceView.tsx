import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { isProgramFile, type ThemeId } from "@oide/contracts";
import type { SourceAnchor } from "@oide/contracts/stage-protocol";
import {
  AdaptiveTabBar,
  CompressIcon,
  ExpandIcon,
  EyeIcon,
  EyeOffIcon,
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
  BlocksStruktogrammPanel,
  StagePanel,
  TimeTravelBar,
  VariablesPanel,
  XRayPanel,
} from "./BlocksInspectorPanels.js";
import { BlockPicture, BlockTreeView, type MarkVisibility } from "./BlockTreeView.js";
import { BLOCKS_PRESETS } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { ReplaceProgramDialog } from "./ReplaceProgramDialog.js";
import { useBlockDrag } from "./use-block-drag.js";
import { useBlockEditor, type WrapperKind } from "./use-block-editor.js";
import { runBlocksProgram } from "./vm.js";
import { emitBlocksToJava, emitBlocksToPython } from "./xray.js";

export interface BlocksWorkspaceViewProps {
  readonly source: string;
  /** Name of the shown file; notes and other texts are not opened as blocks. */
  readonly filePath?: string;
  readonly theme?: ThemeId;
  readonly readOnly?: boolean;
  /** Optional lesson-specific PRIMM prediction question shown on the Vorhersage-Stopp curtain (#158). */
  readonly predictQuestionDe?: string;
  readonly onChange?: (nextSource: string) => void;
  /** Optional WorkbenchShell split-slot callback to project Stage/X-Ray/Variables/Struktogramm into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

type InspectorTab = "stage" | "xray" | "vars" | "struktogramm";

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
 * blocks by their grip, or use the keyboard. This shell only connects editing
 * (`use-block-editor.ts`), dragging, tree, palette and the views next to them.
 */
function BlocksEditor({
  source,
  theme = "light",
  readOnly = false,
  predictQuestionDe,
  onChange,
  onSecondarySlotChange,
}: BlocksWorkspaceViewProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("stage");
  const [xrayLang, setXrayLang] = useState<"python" | "java">("python");
  const [scrubStep, setScrubStep] = useState<number | null>(null);
  const [markVisibility, setMarkVisibility] = useState<MarkVisibility>("visible");
  const [paletteOpen, setPaletteOpen] = usePaletteOpen();
  const [boardMode, setBoardMode] = useState<boolean>(false);
  const [stageCovered, setStageCovered] = useState<boolean>(false);
  const [focusTabRequest, setFocusTabRequest] = useState<WorkbenchSecondaryTabFocusRequest | null>(
    null,
  );
  const leaveTimeTravel = useCallback(() => setScrubStep(null), []);
  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);
  const editor = useBlockEditor({
    source,
    readOnly: readOnly || boardMode,
    onChange,
    onInteract: leaveTimeTravel,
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

  const toggleStageCovered = useCallback(() => {
    setStageCovered((prev) => !prev);
  }, []);

  const liveVars = activeFrame?.vars ?? fullRun.finalVars;

  const secondaryTabs = useMemo((): readonly WorkbenchInspectorTab[] => {
    const footer = (
      <TimeTravelBar stepIndex={stepIndex} stepCount={stepCount} onSeek={setScrubStep} />
    );
    return [
      {
        id: "stage",
        labelDe: "Bühne",
        icon: <StageIcon size={14} />,
        render: () => (
          <StagePanel
            packets={stagePackets}
            onSelectSourceAnchor={handleStageAnchor}
            boardMode={boardMode}
            stageCovered={stageCovered}
            predictQuestionDe={predictQuestionDe}
            liveVars={liveVars}
            onToggleStageCovered={toggleStageCovered}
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
      {
        id: "struktogramm",
        labelDe: "Struktogramm",
        render: () => <BlocksStruktogrammPanel doc={doc} theme={theme} />,
      },
    ];
  }, [
    activeFrame,
    boardMode,
    doc,
    fullRun,
    handleStageAnchor,
    highlightedBlockId,
    liveVars,
    predictQuestionDe,
    revealBlock,
    stageCovered,
    stagePackets,
    stepCount,
    stepIndex,
    theme,
    toggleStageCovered,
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
      data-board-mode={boardMode ? "true" : undefined}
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
        <button
          type="button"
          class={`oide-btn${boardMode ? " oide-btn--primary" : ""}`}
          aria-pressed={boardMode}
          aria-label={
            boardMode
              ? "Tafelmodus beenden"
              : "Tafelmodus aktivieren (125 % Präsentationsansicht)"
          }
          onClick={() => {
            setBoardMode((prev) => {
              const next = !prev;
              if (!next) {
                setStageCovered(false);
              } else {
                editor.cancelWrap();
                editor.cancelTemplate();
                setInspectorTab("stage");
                setFocusTabRequest((req) => ({
                  tabId: "stage",
                  seq: (req?.seq ?? 0) + 1,
                  revealOnCompact: true,
                }));
              }
              return next;
            });
          }}
        >
          {boardMode ? <CompressIcon size={16} /> : <ExpandIcon size={16} />}
          <span>{boardMode ? "Tafelmodus beenden" : "Tafelmodus"}</span>
        </button>
        {boardMode ? (
          <button
            type="button"
            class={`oide-btn${stageCovered ? " oide-btn--primary" : ""}`}
            aria-pressed={stageCovered}
            aria-label={
              stageCovered
                ? "Bühne aufdecken (Vorhersage prüfen)"
                : "Bühne verdecken (PRIMM Vorhersage-Stopp)"
            }
            onClick={() => {
              setStageCovered((prev) => !prev);
              setInspectorTab("stage");
              setFocusTabRequest((req) => ({
                tabId: "stage",
                seq: (req?.seq ?? 0) + 1,
                revealOnCompact: true,
              }));
            }}
          >
            {stageCovered ? <EyeIcon size={16} /> : <EyeOffIcon size={16} />}
            <span>{stageCovered ? "Bühne aufdecken" : "Bühne verdecken"}</span>
          </button>
        ) : null}
        {!boardMode ? (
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
        ) : null}
        {canEdit && !boardMode ? (
          <HistoryButtons
            canUndo={editor.canUndo}
            canRedo={editor.canRedo}
            onTravel={(direction) => editor.travelHistory(direction, false)}
          />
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
              insertionPoint={canEdit ? editor.insertionPoint : null}
              markedBlockIds={canEdit ? editor.wrapIds : []}
              onSelectBlock={editor.selectBlock}
              {...(canEdit
                ? {
                    onSelectInsertionPoint: editor.selectInsertionPoint,
                    onMarkVisibilityChange: setMarkVisibility,
                    onUpdateBlock: editor.replaceBlock,
                    onValueLeft: editor.endTyping,
                    onBlockKeyDown: editor.handleBlockKeyDown,
                    onInsertionKeyDown: editor.handleInsertionKeyDown,
                    onGripPointerDown: startDrag,
                  }
                : {})}
              revision={editor.revision}
              {...(drag !== null
                ? {
                    draggedBlockId: drag.blockId,
                    dropPoint: drag.target?.kind === "place" ? drag.target.point : null,
                  }
                : {})}
            />
            {canEdit && editor.wrapIds.length > 0 ? (
              <WrapCard
                count={editor.wrapIds.length}
                onWrap={editor.wrapBlocks}
                onCancel={editor.cancelWrap}
              />
            ) : canEdit && editor.deletedTextDe !== null && editor.canUndo ? (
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
    <div
      class="oide-workspace-pane--standalone-grid"
      data-board-mode={boardMode ? "true" : undefined}
    >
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
