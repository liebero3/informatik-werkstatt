import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BlockNode, BlockProgramDocument, BlockProgramMode } from "./ast.js";
import type { BlockAction } from "./BlockActionBar.js";
import { describeInsertionPointDe, getBlockTextDe } from "./block-registry.js";
import type { DropTarget } from "./drag-controller.js";
import {
  countSteps,
  EMPTY_HISTORY,
  endStep,
  recordStep,
  travel,
  type HistoryDirection,
} from "./history.js";
import {
  countProgramVariableReferences,
  duplicateBlock,
  insertAt,
  listProgramVariables,
  mergeVariableNames,
  moveBlock,
  removeById,
  renameVariable,
  toggleDisabled,
  updateBlock,
  validateVariableNameDe,
  wrapRange,
} from "./operations.js";
import { inferProgramVariableTypes } from "./expr-types.js";
import { getPaletteItems, type PaletteItem } from "./palette-items.js";
import { openBlockProgram, prepareBlockEdit } from "./program-source.js";
import {
  findBlockPath,
  flattenBlockIds,
  followChange,
  getBlockRange,
  getBlocksAt,
  getFiberEndPoint,
  getMoveTarget,
  getPointAfter,
  getPointBefore,
  getPointBelow,
  isValidInsertionPoint,
  stepRangeEnd,
  type EditingPlace,
  type InsertionPoint,
} from "./selection.js";

const ACTIVE_SEAM = ".oide-blk-seam[data-active=true]";
const FIRST_PALETTE_ITEM = ".oide-blk-palette .oide-blocks-palette-btn";
const SLOT = ".oide-blk-slot";
const FIRST_WRAP_BUTTON = ".oide-blk-card button";

/** Brackets that can be put around existing blocks. */
export type WrapperKind = "repeat" | "if_else";

export interface BlockTemplate {
  readonly labelDe: string;
  readonly document: BlockProgramDocument;
}

function rowSelector(blockId: string): string {
  return `[data-block-id="${CSS.escape(blockId)}"] > .oide-blk-row`;
}

function nameSelector(blockId: string): string {
  return `${rowSelector(blockId)} .oide-blk-name`;
}

export function getHistoryShortcut(event: KeyboardEvent): HistoryDirection | null {
  if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) {
    return null;
  }
  switch (event.key.toLowerCase()) {
    case "z":
      return event.shiftKey ? "redo" : "undo";
    case "y":
      return event.ctrlKey ? "redo" : null;
    default:
      return null;
  }
}

/** Blocks being chosen for a new bracket: everything from the first to the last tapped one. */
interface WrapChoice {
  readonly fromId: string;
  readonly toId: string;
}

const countBlocksDe = (count: number): string => `${count} ${count === 1 ? "Block" : "Blöcke"}`;

/** Turtle and GridWorld have different blocks, so the list only counts in the mode it is from. */
interface RecentItems {
  readonly mode: BlockProgramMode;
  readonly items: readonly PaletteItem[];
}

export interface UseBlockEditorOptions {
  readonly source: string;
  readonly readOnly: boolean;
  /** Policy toggle (#152): blocks variable creation/renaming when `false`. @default true */
  readonly allowVariables?: boolean;
  readonly onChange: ((nextSource: string) => void) | undefined;
  /** Called whenever the user turns to the program itself (edit or selection). */
  readonly onInteract: () => void;
  /** The keyboard asks for the palette, which may be closed. */
  readonly onOpenPalette: () => void;
}

/**
 * Editing state of the workspace: selected block, insertion mark and every change to the file.
 * The document itself stays in `source`; all edits go through `commit`.
 */
export function useBlockEditor({
  source,
  readOnly,
  allowVariables = true,
  onChange,
  onInteract,
  onOpenPalette,
}: UseBlockEditorOptions) {
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [mark, setMark] = useState<InsertionPoint | null>(null);
  const [recent, setRecent] = useState<RecentItems>({ mode: "turtle", items: [] });
  const [declaredVars, setDeclaredVars] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingTemplate, setPendingTemplate] = useState<BlockTemplate | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [history, setHistory] = useState(EMPTY_HISTORY);
  const [wrapChoice, setWrapChoice] = useState<WrapChoice | null>(null);
  /** Names what was just deleted, as long as nothing else has happened since. */
  const [deletedTextDe, setDeletedTextDe] = useState<string | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef({
    /** What the file is now. Handlers of parts that just disappeared may know older content. */
    latest: source,
    isClosed: readOnly,
    shown: source,
    /** What the last edit here has written, until it is shown. */
    edited: null as string | null,
    revision: 0,
  });
  const file = fileRef.current;
  if (source !== file.shown) {
    // Not our own edit: undo, a partner, an older version. Nothing typed belongs to it.
    if (source !== file.edited) {
      file.revision += 1;
    }
    file.shown = source;
    file.edited = null;
  }
  file.latest = source;
  file.isClosed = readOnly;
  const { revision } = file;
  const pendingFocusRef = useRef<string | null>(null);
  /** The keyboard went from the program to the palette and wants to go back after inserting. */
  const returnsToProgramRef = useRef(false);

  const opened = useMemo(() => openBlockProgram(source), [source]);
  const { doc } = opened;
  const programVariables = useMemo(() => listProgramVariables(doc), [doc]);
  const availableVariables = useMemo(
    () =>
      allowVariables
        ? mergeVariableNames(programVariables, declaredVars)
        : programVariables,
    [allowVariables, declaredVars, programVariables],
  );
  const variableReferenceCounts = useMemo(() => countProgramVariableReferences(doc), [doc]);
  const variableTypes = useMemo(() => inferProgramVariableTypes(doc), [doc]);
  const recentItems = useMemo(() => {
    const items = recent.mode === doc.mode ? recent.items : [];
    return allowVariables
      ? items
      : items.filter((item) => item.block.kind !== "set_var" && item.block.kind !== "change_var");
  }, [allowVariables, doc.mode, recent]);
  const selectedBlock =
    selectedBlockId === null ? null : (findBlockPath(doc, selectedBlockId)?.block ?? null);
  const insertionPoint = useMemo(
    () =>
      mark !== null && isValidInsertionPoint(doc, mark) ? mark : getFiberEndPoint(doc.fibers[0]!),
    [doc, mark],
  );
  const wrapIds = useMemo(
    () =>
      wrapChoice === null || readOnly ? [] : getBlockRange(doc, wrapChoice.fromId, wrapChoice.toId),
    [doc, readOnly, wrapChoice],
  );
  const isWrapping = wrapIds.length > 0;

  const goTo = useCallback((place: EditingPlace) => {
    setSelectedBlockId(place.selectedBlockId);
    setMark(place.mark);
  }, []);

  // The program can change from outside at any time. After own steps this changes nothing.
  const shownDocRef = useRef(doc);
  useLayoutEffect(() => {
    goTo(followChange(shownDocRef.current, doc, { selectedBlockId, mark }));
    shownDocRef.current = doc;
  }, [doc]);

  // A choice that ended (block gone, program frozen) must not come back by itself.
  useLayoutEffect(() => {
    if (!isWrapping) {
      setWrapChoice(null);
    }
  }, [isWrapping]);

  /** Scrolls once the pending render is on screen; the last selector matters most. */
  const scrollIntoView = useCallback((...selectors: readonly string[]) => {
    requestAnimationFrame(() => {
      for (const selector of selectors) {
        paneRef.current?.querySelector(selector)?.scrollIntoView({ block: "nearest" });
      }
    });
  }, []);

  const applyPendingFocus = useCallback(() => {
    const selector = pendingFocusRef.current;
    const target =
      selector === null ? null : paneRef.current?.querySelector<HTMLElement>(selector);
    if (target != null) {
      pendingFocusRef.current = null;
      target.focus({ preventScroll: true });
    }
  }, []);

  // Moved, deleted and unfolded parts take the focused button with them: put the focus back.
  useLayoutEffect(applyPendingFocus, [applyPendingFocus, doc, insertionPoint]);

  /**
   * Focuses a part of the pane with the next render, or one later if a script unfolds first. If
   * it cannot be seen even then, the request ends: it must not take the focus away later.
   */
  const requestFocus = useCallback(
    (selector: string) => {
      pendingFocusRef.current = selector;
      requestAnimationFrame(() => {
        applyPendingFocus();
        if (pendingFocusRef.current === selector) {
          pendingFocusRef.current = null;
        }
      });
    },
    [applyPendingFocus],
  );

  /** Hints about the previous step end with the next one, and so does the way back. */
  const clearHints = useCallback(() => {
    returnsToProgramRef.current = false;
    setWrapChoice(null);
    setDeletedTextDe(null);
  }, []);

  const startInteraction = useCallback(() => {
    onInteract();
    clearHints();
  }, [clearHints, onInteract]);

  // Fields report being left while they are removed. By then another file may be open.
  useLayoutEffect(
    () => () => {
      fileRef.current.isClosed = true;
    },
    [],
  );

  const canWrite = useCallback(
    () => !fileRef.current.isClosed && fileRef.current.latest === source,
    [source],
  );
  /** From here on, nothing that still knows the old content can write any more. */
  const write = useCallback(
    (next: string) => {
      fileRef.current.latest = next;
      onChange?.(next);
    },
    [onChange],
  );

  /** The only way to change the file, apart from undo. Returns false when nothing was saved. */
  const commit = useCallback(
    (nextDoc: BlockProgramDocument, mergeKey: string | null = null): boolean => {
      if (!canWrite()) {
        return false;
      }
      const result = prepareBlockEdit(opened, nextDoc);
      setNotice(result.status === "refused" ? result.reasonDe : null);
      if (result.status !== "saved") {
        return false;
      }
      startInteraction();
      setHistory(recordStep(history, source, result.source, mergeKey));
      fileRef.current.edited = result.source;
      write(result.source);
      return true;
    },
    [canWrite, history, opened, source, startInteraction, write],
  );

  const selectIn = useCallback(
    (targetDoc: BlockProgramDocument, blockId: string, point?: InsertionPoint) => {
      startInteraction();
      setSelectedBlockId(blockId);
      setMark(point ?? getPointBelow(targetDoc, blockId));
    },
    [startInteraction],
  );

  /** Extends the blocks for a new bracket up to `toId`. */
  const extendWrap = useCallback(
    (fromId: string, toId: string) => {
      const count = getBlockRange(doc, fromId, toId).length;
      if (count === 0) {
        setAnnouncement("Nur Blöcke aus demselben Skript lassen sich zusammen umschließen.");
        return;
      }
      setDeletedTextDe(null);
      setSelectedBlockId(fromId);
      setWrapChoice({ fromId, toId });
      setAnnouncement(`${countBlocksDe(count)} zum Umschließen markiert.`);
      scrollIntoView(rowSelector(toId));
    },
    [doc, scrollIntoView],
  );

  const selectBlock = useCallback(
    (blockId: string, below?: InsertionPoint) => {
      requestFocus(nameSelector(blockId)); // Safari gives tapped buttons no focus, the keys need it
      if (isWrapping && wrapChoice !== null) {
        extendWrap(wrapChoice.fromId, blockId);
      } else {
        selectIn(doc, blockId, below);
      }
    },
    [doc, extendWrap, isWrapping, requestFocus, selectIn, wrapChoice],
  );

  /** Placing the mark ends the selection: the bin must never hit a block out of sight. */
  const selectInsertionPoint = useCallback(
    (point: InsertionPoint) => {
      clearHints();
      setSelectedBlockId(null);
      setMark(point);
      requestFocus(`${ACTIVE_SEAM} button`); // "+ Sonst" disappears when it is used
    },
    [clearHints, requestFocus],
  );

  const revealInsertionPoint = useCallback(() => {
    setMark({ ...insertionPoint }); // a new object also unfolds the script around it
    scrollIntoView(ACTIVE_SEAM);
    requestFocus(`${ACTIVE_SEAM} button`);
  }, [insertionPoint, requestFocus, scrollIntoView]);

  /** Puts the focus back into the program. A new mark object unfolds the script around it. */
  const returnToProgram = useCallback(
    (blockId: string | null) => {
      setMark({ ...insertionPoint });
      requestFocus(blockId === null ? `${ACTIVE_SEAM} button` : nameSelector(blockId));
    },
    [insertionPoint, requestFocus],
  );

  /** Selects a block from outside the tree (stage, code) and brings it into view. */
  const revealBlock = useCallback(
    (blockId: string) => {
      selectIn(doc, blockId);
      scrollIntoView(rowSelector(blockId));
    },
    [doc, scrollIntoView, selectIn],
  );

  const insertItem = useCallback(
    (item: PaletteItem) => {
      if (
        !allowVariables &&
        (item.block.kind === "set_var" || item.block.kind === "change_var")
      ) {
        return;
      }
      const nextDoc = insertAt(doc, insertionPoint, item.block);
      const inserted = getBlocksAt(nextDoc, insertionPoint)?.[insertionPoint.index];
      const returnsToProgram = returnsToProgramRef.current;
      if (inserted === undefined || !commit(nextDoc)) {
        return;
      }
      selectIn(nextDoc, inserted.id);
      // Known items keep their place, so a second tap on the same spot repeats the block.
      if (!recentItems.some(({ labelDe }) => labelDe === item.labelDe)) {
        setRecent({ mode: doc.mode, items: [item, ...recentItems].slice(0, 2) });
      }
      setAnnouncement(`${item.labelDe} eingefügt ${describeInsertionPointDe(doc, insertionPoint)}.`);
      scrollIntoView(ACTIVE_SEAM, rowSelector(inserted.id));
      if (returnsToProgram) {
        requestFocus(nameSelector(inserted.id));
      }
    },
    [allowVariables, commit, doc, insertionPoint, recentItems, requestFocus, scrollIntoView, selectIn],
  );

  const openPalette = useCallback(() => {
    returnsToProgramRef.current = true;
    onOpenPalette();
    requestFocus(FIRST_PALETTE_ITEM);
  }, [onOpenPalette, requestFocus]);

  const leavePalette = useCallback(() => {
    returnsToProgramRef.current = false;
    returnToProgram(selectedBlock?.id ?? null);
  }, [returnToProgram, selectedBlock]);

  const replaceBlock = useCallback(
    (block: BlockNode, isValue: boolean) => {
      commit(updateBlock(doc, block.id, () => block), isValue ? block.id : null);
    },
    [commit, doc],
  );

  /** Called when a value is left: completes the step made of everything that was typed there. */
  const endTyping = useCallback(() => setHistory(endStep), []);

  const replaceProgram = useCallback(
    (template: BlockTemplate) => {
      setPendingTemplate(null);
      if (commit(template.document)) {
        fileRef.current.edited = null; // another program, even if its blocks have the same ids
        setDeclaredVars([]);
        setSelectedBlockId(null);
        setMark(null);
      }
    },
    [commit],
  );

  const createVariable = useCallback(
    (rawName: string): string | null => {
      if (readOnly || !allowVariables || opened.status !== "ready") {
        return "In dieser Aufgabe können keine neuen Variablen angelegt werden.";
      }
      const err = validateVariableNameDe(rawName, availableVariables);
      if (err !== null) {
        return err;
      }
      const trimmed = rawName.trim();
      setDeclaredVars((prev) => mergeVariableNames(prev, [trimmed]));
      setAnnouncement(`Variable „${trimmed}“ angelegt.`);
      return null;
    },
    [allowVariables, availableVariables, opened.status, readOnly],
  );

  const renameProgramVariable = useCallback(
    (oldName: string, rawNewName: string): string | null => {
      if (readOnly || !allowVariables || opened.status !== "ready") {
        return "In dieser Aufgabe können Variablen nicht umbenannt werden.";
      }
      const trimmedOld = oldName.trim();
      const err = validateVariableNameDe(rawNewName, availableVariables, trimmedOld);
      if (err !== null) {
        return err;
      }
      const trimmedNew = rawNewName.trim();
      if (trimmedNew === trimmedOld) {
        return null;
      }
      const usedCount = Object.hasOwn(variableReferenceCounts, trimmedOld)
        ? (variableReferenceCounts[trimmedOld] ?? 0)
        : 0;
      if (usedCount > 0) {
        const nextDoc = renameVariable(doc, trimmedOld, trimmedNew);
        if (nextDoc === doc || !commit(nextDoc)) {
          return "Die Variable konnte nicht umbenannt werden.";
        }
        // Drop the old name from RAM-only declarations; the new name now lives in `doc`.
        setDeclaredVars((prev) => prev.filter((name) => name !== trimmedOld));
      } else {
        setDeclaredVars((prev) =>
          mergeVariableNames(
            prev.filter((name) => name !== trimmedOld),
            [trimmedNew],
          ),
        );
      }
      setRecent((prev) => {
        const seenLabels = new Set<string>();
        const updated: PaletteItem[] = [];
        for (const item of prev.items) {
          let nextItem = item;
          if (
            (item.block.kind === "set_var" || item.block.kind === "change_var") &&
            item.block.name === trimmedOld
          ) {
            const nextBlock = { ...item.block, name: trimmedNew };
            const nextLabelDe =
              item.labelDe === `Setze ${trimmedOld} auf 0`
                ? `Setze ${trimmedNew} auf 0`
                : item.labelDe === `Ändere ${trimmedOld} um 1`
                  ? `Ändere ${trimmedNew} um 1`
                  : item.labelDe;
            nextItem = { ...item, labelDe: nextLabelDe, block: nextBlock };
          }
          if (!seenLabels.has(nextItem.labelDe)) {
            seenLabels.add(nextItem.labelDe);
            updated.push(nextItem);
          }
        }
        return { ...prev, items: updated };
      });
      setAnnouncement(`Variable „${trimmedOld}“ in „${trimmedNew}“ umbenannt.`);
      return null;
    },
    [allowVariables, availableVariables, commit, doc, opened.status, readOnly, variableReferenceCounts],
  );

  const removeUnusedVariable = useCallback(
    (name: string) => {
      const trimmed = name.trim();
      const usedCount = Object.hasOwn(variableReferenceCounts, trimmed)
        ? (variableReferenceCounts[trimmed] ?? 0)
        : 0;
      if (usedCount > 0) {
        return;
      }
      setDeclaredVars((prev) => prev.filter((item) => item !== trimmed));
      setAnnouncement(`Unbenutzte Variable „${trimmed}“ entfernt.`);
    },
    [variableReferenceCounts],
  );

  const insertVariableBlock = useCallback(
    (kind: "set_var" | "change_var", name: string) => {
      if (readOnly || !allowVariables || opened.status !== "ready") {
        return;
      }
      const block: BlockNode =
        kind === "set_var"
          ? { id: "set_var-1", kind: "set_var", name, value: { kind: "number", value: 0 } }
          : { id: "change_var-1", kind: "change_var", name, delta: { kind: "number", value: 1 } };
      const labelDe = kind === "set_var" ? `Setze ${name} auf 0` : `Ändere ${name} um 1`;
      insertItem({ labelDe, category: "vars", block });
    },
    [allowVariables, insertItem, opened.status, readOnly],
  );

  const cancelTemplate = useCallback(() => setPendingTemplate(null), []);

  /** Loads a template; asks first when that would delete blocks. */
  const requestTemplate = useCallback(
    (template: BlockTemplate) => {
      if (flattenBlockIds(doc).length === 0) {
        replaceProgram(template);
      } else {
        setPendingTemplate(template);
      }
    },
    [doc, replaceProgram],
  );

  const deleteBlock = useCallback(
    (block: BlockNode) => {
      const nextDoc = removeById(doc, block.id);
      if (commit(nextDoc)) {
        // Nothing stays selected, so a second tap on the bin cannot delete the next block too.
        setSelectedBlockId(null);
        setMark(getPointBefore(doc, block.id));
        requestFocus(`${ACTIVE_SEAM} button`);
        const inside = flattenBlockIds(doc).length - flattenBlockIds(nextDoc).length - 1;
        const contentDe = inside > 0 ? ` samt Inhalt (${countBlocksDe(inside)})` : "";
        const textDe = `„${getBlockTextDe(block)}“${contentDe} gelöscht.`;
        setDeletedTextDe(textDe);
        setAnnouncement(textDe);
        scrollIntoView(ACTIVE_SEAM);
      }
    },
    [commit, doc, requestFocus, scrollIntoView],
  );

  const copyBlock = useCallback(
    (block: BlockNode) => {
      const nextDoc = duplicateBlock(doc, block.id);
      const point = getPointAfter(doc, block.id);
      const copy = point === null ? undefined : getBlocksAt(nextDoc, point)?.[point.index];
      if (copy !== undefined && commit(nextDoc)) {
        selectIn(nextDoc, copy.id);
        setAnnouncement(`${getBlockTextDe(block)} verdoppelt.`);
        scrollIntoView(rowSelector(copy.id));
      }
    },
    [commit, doc, scrollIntoView, selectIn],
  );

  const moveTo = useCallback(
    (block: BlockNode, target: InsertionPoint, keepFocusOnBlock: boolean) => {
      const nextDoc = moveBlock(doc, block.id, target);
      if (commit(nextDoc)) {
        selectIn(nextDoc, block.id);
        if (keepFocusOnBlock) {
          requestFocus(nameSelector(block.id));
        }
        setAnnouncement(
          `${getBlockTextDe(block)} verschoben ${describeInsertionPointDe(doc, target)}.`,
        );
        scrollIntoView(rowSelector(block.id));
      }
    },
    [commit, doc, requestFocus, scrollIntoView, selectIn],
  );

  const dropBlock = useCallback(
    (blockId: string, target: DropTarget) => {
      const block = findBlockPath(doc, blockId)?.block;
      if (block === undefined) {
        return;
      }
      if (target.kind === "bin") {
        deleteBlock(block);
      } else {
        moveTo(block, target.point, true);
      }
    },
    [deleteBlock, doc, moveTo],
  );

  const pauseBlock = useCallback(
    (block: BlockNode) => {
      if (commit(toggleDisabled(doc, block.id))) {
        setAnnouncement(
          block.disabled === true
            ? `${getBlockTextDe(block)} läuft wieder mit.`
            : `${getBlockTextDe(block)} pausiert. Das Programm überspringt den Block.`,
        );
      }
    },
    [commit, doc],
  );

  /** Leaves the choice of blocks without a new bracket. */
  const cancelWrap = useCallback(() => {
    setWrapChoice(null);
    if (wrapChoice !== null) {
      returnToProgram(wrapChoice.fromId);
    }
  }, [returnToProgram, wrapChoice]);

  const wrapBlocks = useCallback(
    (kind: WrapperKind) => {
      const wrapper = getPaletteItems(doc.mode).find((item) => item.block.kind === kind)?.block;
      const point = wrapIds[0] === undefined ? null : getPointBefore(doc, wrapIds[0]);
      if (wrapper === undefined || point === null) {
        return;
      }
      const nextDoc = wrapRange(doc, wrapIds, wrapper);
      const bracket = getBlocksAt(nextDoc, point)?.[point.index];
      if (bracket !== undefined && commit(nextDoc)) {
        selectIn(nextDoc, bracket.id);
        requestFocus(nameSelector(bracket.id));
        setAnnouncement(`${countBlocksDe(wrapIds.length)} umschlossen mit ${getBlockTextDe(bracket)}.`);
        scrollIntoView(rowSelector(bracket.id));
      }
    },
    [commit, doc, requestFocus, scrollIntoView, selectIn, wrapIds],
  );

  /**
   * Goes one step back or forward and shows blocks that come back. With `focusProgram` the focus
   * follows into the program, because the button that was used disappears.
   */
  const travelHistory = useCallback(
    (direction: HistoryDirection, focusProgram: boolean) => {
      const next = canWrite() ? travel(history, source, direction) : null;
      if (next === null) {
        return;
      }
      const focused = document.activeElement;
      startInteraction();
      setNotice(null);
      setHistory(next);
      write(next.present);

      const nextDoc = openBlockProgram(next.present).doc;
      const known = new Set(flattenBlockIds(doc));
      const nextIds = flattenBlockIds(nextDoc);
      const returned = nextIds.find((id) => !known.has(id));
      if (returned !== undefined) {
        selectIn(nextDoc, returned);
        scrollIntoView(rowSelector(returned));
      } else {
        goTo(followChange(doc, nextDoc, { selectedBlockId, mark }));
      }
      if (focusProgram) {
        const target =
          returned ?? focused?.closest("[data-block-id]")?.getAttribute("data-block-id");
        const isKept = target != null && nextIds.includes(target);
        // A value keeps the focus by itself.
        if (!isKept || returned !== undefined || focused?.closest(SLOT) == null) {
          requestFocus(isKept ? nameSelector(target) : `${ACTIVE_SEAM} button`);
        }
      }
      const stepsLeft = countSteps(next, next.present, direction);
      setAnnouncement(
        `${direction === "undo" ? "Rückgängig gemacht" : "Wiederholt"}, ${stepsLeft} weitere Schritte möglich.`,
      );
    },
    [
      canWrite,
      doc,
      goTo,
      history,
      mark,
      requestFocus,
      scrollIntoView,
      selectIn,
      selectedBlockId,
      source,
      startInteraction,
      write,
    ],
  );

  // On the document, because the focus is nowhere after some taps and clicks.
  // Attached before the next key can arrive: an undo must know what the last key has changed.
  const isDialogOpen = pendingTemplate !== null;
  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const direction = getHistoryShortcut(event);
      const target = event.target as Element;
      const pane = paneRef.current;
      if (
        direction === null ||
        isDialogOpen ||
        (target !== document.body && pane?.contains(target) !== true) ||
        // Text fields undo what was typed in them. Number spinbuttons also change without typing.
        target.matches('input:not([role="spinbutton"])')
      ) {
        return;
      }
      event.preventDefault();
      const isInProgram = target.closest(".oide-blk-tree, .oide-blk-card") !== null;
      travelHistory(direction, isInProgram);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isDialogOpen, travelHistory]);

  const applyAction = useCallback(
    (action: BlockAction, blockId: string, keepFocusOnBlock = false) => {
      const block = findBlockPath(doc, blockId)?.block;
      if (block === undefined) {
        return;
      }
      switch (action) {
        case "up":
        case "down": {
          const target = getMoveTarget(doc, block.id, action);
          return target === null ? undefined : moveTo(block, target, keepFocusOnBlock);
        }
        case "duplicate":
          return copyBlock(block);
        case "pause":
          return pauseBlock(block);
        case "wrap":
          return isWrapping ? cancelWrap() : extendWrap(block.id, block.id);
        case "delete":
          return deleteBlock(block);
      }
    },
    [cancelWrap, copyBlock, deleteBlock, doc, extendWrap, isWrapping, moveTo, pauseBlock],
  );

  const canApplyAction = (action: BlockAction): boolean =>
    selectedBlock !== null &&
    ((action !== "up" && action !== "down") ||
      getMoveTarget(doc, selectedBlock.id, action) !== null);

  /** Editing keys on a block. Moving the focus with arrow keys works in `BlockTreeView`. */
  const handleBlockKeyDown = useCallback(
    (blockId: string, event: KeyboardEvent) => {
      const run = (effect: () => void) => {
        event.preventDefault();
        effect();
      };
      const isArrow = event.key === "ArrowUp" || event.key === "ArrowDown";
      const direction = event.key === "ArrowUp" ? "up" : "down";
      if (event.ctrlKey || event.metaKey) {
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        run(() => applyAction("delete", blockId, true));
      } else if (event.altKey && isArrow) {
        run(() => applyAction(direction, blockId, true));
      } else if (event.shiftKey && isArrow) {
        const { fromId, toId } =
          isWrapping && wrapChoice !== null ? wrapChoice : { fromId: blockId, toId: blockId };
        run(() => extendWrap(fromId, stepRangeEnd(doc, fromId, toId, direction)));
      } else if (event.key === "Escape" && isWrapping) {
        run(cancelWrap);
      } else if (event.key === "Enter" && isWrapping) {
        run(() => requestFocus(FIRST_WRAP_BUTTON));
      } else if (event.key === "+" || (event.key === "Enter" && blockId === selectedBlockId)) {
        run(() => {
          if (event.repeat) {
            return; // a key held too long must not insert anything
          }
          if (blockId !== selectedBlockId) {
            selectIn(doc, blockId);
          }
          openPalette();
        });
      }
    },
    [
      applyAction,
      cancelWrap,
      doc,
      extendWrap,
      isWrapping,
      openPalette,
      requestFocus,
      selectIn,
      selectedBlockId,
      wrapChoice,
    ],
  );

  /** Enter on an insertion point goes on to the palette; the space bar only places the mark. */
  const handleInsertionKeyDown = useCallback(
    (point: InsertionPoint, event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === "+") {
        event.preventDefault();
        selectInsertionPoint(point);
        openPalette();
      }
    },
    [openPalette, selectInsertionPoint],
  );

  return {
    paneRef,
    opened,
    doc,
    canEdit: !readOnly && opened.status === "ready",
    selectedBlock,
    insertionPoint,
    recentItems,
    notice,
    announcement,
    selectBlock,
    revealBlock,
    selectInsertionPoint,
    revealInsertionPoint,
    insertItem,
    replaceBlock,
    pendingTemplate,
    requestTemplate,
    replaceProgram,
    cancelTemplate,
    applyAction,
    canApplyAction,
    handleBlockKeyDown,
    handleInsertionKeyDown,
    dropBlock,
    leavePalette,
    endTyping,
    revision,
    travelHistory,
    canUndo: !readOnly && countSteps(history, source, "undo") > 0,
    canRedo: !readOnly && countSteps(history, source, "redo") > 0,
    deletedTextDe,
    wrapIds,
    wrapBlocks,
    cancelWrap,
    availableVariables,
    variableReferenceCounts,
    variableTypes,
    createVariable,
    renameProgramVariable,
    removeUnusedVariable,
    insertVariableBlock,
  };
}
