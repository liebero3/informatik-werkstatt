import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BlockNode, BlockProgramDocument } from "./ast.js";
import type { BlockAction } from "./BlockActionBar.js";
import { describeInsertionPointDe, getBlockTextDe } from "./block-registry.js";
import { duplicateBlock, insertAt, moveBlock, removeById, updateBlock } from "./operations.js";
import type { PaletteItem } from "./palette-items.js";
import { openBlockProgram, prepareBlockEdit } from "./program-source.js";
import {
  findBlockPath,
  flattenBlockIds,
  getBlocksAt,
  getFiberEndPoint,
  getMoveTarget,
  getPointAfter,
  getPointBefore,
  getPointBelow,
  isValidInsertionPoint,
  type InsertionPoint,
} from "./selection.js";

const ACTIVE_SEAM = ".oide-blk-seam[data-active=true]";

export interface BlockTemplate {
  readonly labelDe: string;
  readonly document: BlockProgramDocument;
}

function rowSelector(blockId: string): string {
  return `[data-block-id="${CSS.escape(blockId)}"] > .oide-blk-row`;
}

export interface UseBlockEditorOptions {
  readonly source: string;
  readonly readOnly: boolean;
  readonly onChange: ((nextSource: string) => void) | undefined;
  /** Called whenever the user turns to the program itself (edit or selection). */
  readonly onInteract: () => void;
}

/**
 * Editing state of the workspace: selected block, insertion mark and every change to the file.
 * The document itself stays in `source`; all edits go through `commit`.
 */
export function useBlockEditor({ source, readOnly, onChange, onInteract }: UseBlockEditorOptions) {
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [mark, setMark] = useState<InsertionPoint | null>(null);
  const [recentItems, setRecentItems] = useState<readonly PaletteItem[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingTemplate, setPendingTemplate] = useState<BlockTemplate | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const paneRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<string | null>(null);

  const opened = useMemo(() => openBlockProgram(source), [source]);
  const { doc } = opened;
  const selectedBlock =
    selectedBlockId === null ? null : (findBlockPath(doc, selectedBlockId)?.block ?? null);
  const insertionPoint = useMemo(
    () =>
      mark !== null && isValidInsertionPoint(doc, mark) ? mark : getFiberEndPoint(doc.fibers[0]!),
    [doc, mark],
  );

  /** Scrolls once the pending render is on screen; the last selector matters most. */
  const scrollIntoView = useCallback((...selectors: readonly string[]) => {
    requestAnimationFrame(() => {
      for (const selector of selectors) {
        paneRef.current?.querySelector(selector)?.scrollIntoView({ block: "nearest" });
      }
    });
  }, []);

  // Moved and deleted blocks take the focused button with them: put the focus back in place.
  useLayoutEffect(() => {
    const selector = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (selector !== null) {
      paneRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    }
  }, [doc]);

  /** The only way to change the file. Returns false when nothing was saved. */
  const commit = useCallback(
    (nextDoc: BlockProgramDocument): boolean => {
      if (readOnly) {
        return false;
      }
      const result = prepareBlockEdit(opened, nextDoc);
      setNotice(result.status === "refused" ? result.reasonDe : null);
      if (result.status !== "saved") {
        return false;
      }
      onInteract();
      onChange?.(result.source);
      return true;
    },
    [onChange, onInteract, opened, readOnly],
  );

  const selectIn = useCallback(
    (targetDoc: BlockProgramDocument, blockId: string, point?: InsertionPoint) => {
      onInteract();
      setSelectedBlockId(blockId);
      setMark(point ?? getPointBelow(targetDoc, blockId));
    },
    [onInteract],
  );

  const selectBlock = useCallback(
    (blockId: string, below?: InsertionPoint) => selectIn(doc, blockId, below),
    [doc, selectIn],
  );

  /** Placing the mark ends the selection: the bin must never hit a block out of sight. */
  const selectInsertionPoint = useCallback((point: InsertionPoint) => {
    setSelectedBlockId(null);
    setMark(point);
  }, []);

  const revealInsertionPoint = useCallback(() => {
    setMark({ ...insertionPoint }); // a new object also unfolds the script around it
    scrollIntoView(ACTIVE_SEAM);
    requestAnimationFrame(() => {
      paneRef.current
        ?.querySelector<HTMLElement>(`${ACTIVE_SEAM} button`)
        ?.focus({ preventScroll: true });
    });
  }, [insertionPoint, scrollIntoView]);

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
      const nextDoc = insertAt(doc, insertionPoint, item.block);
      const inserted = getBlocksAt(nextDoc, insertionPoint)?.[insertionPoint.index];
      if (inserted === undefined || !commit(nextDoc)) {
        return;
      }
      selectIn(nextDoc, inserted.id);
      // Known items keep their place, so a second tap on the same spot repeats the block.
      setRecentItems((prev) =>
        prev.some(({ labelDe }) => labelDe === item.labelDe) ? prev : [item, ...prev].slice(0, 2),
      );
      setAnnouncement(`${item.labelDe} eingefügt ${describeInsertionPointDe(doc, insertionPoint)}.`);
      scrollIntoView(ACTIVE_SEAM, rowSelector(inserted.id));
    },
    [commit, doc, insertionPoint, scrollIntoView, selectIn],
  );

  const replaceBlock = useCallback(
    (block: BlockNode) => {
      commit(updateBlock(doc, block.id, () => block));
    },
    [commit, doc],
  );

  const replaceProgram = useCallback(
    (template: BlockTemplate) => {
      setPendingTemplate(null);
      if (commit(template.document)) {
        setSelectedBlockId(null);
        setMark(null);
      }
    },
    [commit],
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
      if (commit(removeById(doc, block.id))) {
        // Nothing stays selected, so a second tap on the bin cannot delete the next block too.
        setSelectedBlockId(null);
        setMark(getPointBefore(doc, block.id));
        pendingFocusRef.current = `${ACTIVE_SEAM} button`;
        setAnnouncement(`${getBlockTextDe(block)} gelöscht.`);
        scrollIntoView(ACTIVE_SEAM);
      }
    },
    [commit, doc, scrollIntoView],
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

  const stepBlock = useCallback(
    (block: BlockNode, direction: "up" | "down", keepFocusOnBlock: boolean) => {
      const target = getMoveTarget(doc, block.id, direction);
      if (target === null) {
        return;
      }
      const nextDoc = moveBlock(doc, block.id, target);
      if (commit(nextDoc)) {
        selectIn(nextDoc, block.id);
        if (keepFocusOnBlock) {
          pendingFocusRef.current = `${rowSelector(block.id)} .oide-blk-name`;
        }
        setAnnouncement(
          `${getBlockTextDe(block)} verschoben ${describeInsertionPointDe(doc, target)}.`,
        );
        scrollIntoView(rowSelector(block.id));
      }
    },
    [commit, doc, scrollIntoView, selectIn],
  );

  const applyAction = useCallback(
    (action: BlockAction, blockId: string, keepFocusOnBlock = false) => {
      const block = findBlockPath(doc, blockId)?.block;
      if (block === undefined) {
        return;
      }
      switch (action) {
        case "up":
        case "down":
          return stepBlock(block, action, keepFocusOnBlock);
        case "duplicate":
          return copyBlock(block);
        case "delete":
          return deleteBlock(block);
      }
    },
    [copyBlock, deleteBlock, doc, stepBlock],
  );

  const canApplyAction = (action: BlockAction): boolean =>
    selectedBlock !== null &&
    ((action !== "up" && action !== "down") ||
      getMoveTarget(doc, selectedBlock.id, action) !== null);

  const handleBlockKeyDown = useCallback(
    (blockId: string, event: KeyboardEvent) => {
      const action: BlockAction | null =
        event.key === "Delete" || event.key === "Backspace"
          ? "delete"
          : event.altKey && event.key === "ArrowUp"
            ? "up"
            : event.altKey && event.key === "ArrowDown"
              ? "down"
              : null;
      if (action !== null) {
        event.preventDefault();
        applyAction(action, blockId, true);
      }
    },
    [applyAction],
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
  };
}
