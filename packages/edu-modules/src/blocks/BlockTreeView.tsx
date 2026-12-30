import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ChevronDownIcon, PlayIcon } from "@oide/ui";
import type { BlockFiber, BlockNode, BlockProgramDocument } from "./ast.js";
import { BlockIcon, LoopBackIcon } from "./block-icons.js";
import {
  describeBlock,
  describeBranchDe,
  describePlaceDe,
  getBlockTextDe,
  getFiberTextDe,
  type BlockPart,
} from "./block-registry.js";
import { ExprSlot } from "./ExprSlot.js";
import {
  findBlockPath,
  getBlockBranches,
  getPointAfter,
  isSameInsertionPoint,
  type InsertionBranch,
  type InsertionPoint,
} from "./selection.js";
import { findNextStop } from "./tree-navigation.js";
import { preventTextSelection } from "./use-block-drag.js";
import type { BlocksLoopProgress } from "./vm.js";

/** `hidden`: not drawn at all, because its script is folded. */
export type MarkVisibility = "visible" | "above" | "below" | "hidden";

export interface BlockLiveVarChip {
  readonly name: string;
  readonly textDe: string;
  readonly changed: boolean;
}

export interface BlockLiveBadges {
  /** Active loop iteration counters keyed by loop blockId (supports nested loops). */
  readonly loops?: Readonly<Record<string, BlocksLoopProgress>>;
  /** Branch decision (`true` = JA, `false` = NEIN) for the active `if_else` or `while_do` block. */
  readonly branchDecision?: { readonly blockId: string; readonly taken: boolean } | null;
  /** Live variable chips for the active block (`44 → 52` or `20`). */
  readonly varChips?: {
    readonly blockId: string;
    readonly chips: readonly BlockLiveVarChip[];
  } | null;
  /** Block IDs flagged by the didactic Error Detective. */
  readonly diagnosticBlockIds?: ReadonlySet<string>;
}

/**
 * Only `doc` is required. Without callbacks the tree is a plain picture of the program: no
 * buttons, no fields, no insertion marks. It neither runs nor changes programs itself.
 */
export interface BlockTreeViewProps {
  readonly doc: BlockProgramDocument;
  readonly readOnly?: boolean;
  /** Block chosen by the user. */
  readonly selectedBlockId?: string | null;
  /** Block that belongs to the shown program step. */
  readonly activeBlockId?: string | null;
  /** Inline live debugger badges (loop counter, JA/NEIN branch, variable diffs, diagnostics). */
  readonly liveBadges?: BlockLiveBadges;
  readonly insertionPoint?: InsertionPoint | null;
  /** `below` is the position under the tapped row, when that is not the head of the block. */
  readonly onSelectBlock?: (blockId: string, below?: InsertionPoint) => void;
  readonly onSelectInsertionPoint?: (point: InsertionPoint) => void;
  /** Reports where the open mark is, so the editor can point to it when it is out of sight. */
  readonly onMarkVisibilityChange?: (visibility: MarkVisibility) => void;
  /** Changes in a row to one value count as one step, until `onValueLeft`. */
  readonly onUpdateBlock?: (block: BlockNode, isValue: boolean) => void;
  readonly onValueLeft?: () => void;
  /** Goes up whenever the program changes other than by an edit: drops what is typed or open. */
  readonly revision?: number;
  readonly onBlockKeyDown?: (blockId: string, event: KeyboardEvent) => void;
  readonly onInsertionKeyDown?: (point: InsertionPoint, event: KeyboardEvent) => void;
  /** Turns the pictograms into grips. The drag itself belongs to the caller. */
  readonly onGripPointerDown?: (blockId: string, event: PointerEvent) => void;
  readonly draggedBlockId?: string | null;
  /** While a block is dragged: where it would land. Replaces the insertion mark. */
  readonly dropPoint?: InsertionPoint | null;
  /** Blocks marked together, e.g. to put them into a new bracket. */
  readonly markedBlockIds?: readonly string[];
}

/** What every part of the tree gets to see. */
interface TreeProps extends BlockTreeViewProps {
  /** Conditions whose empty "Sonst" was opened; it stays open when the mark moves on. */
  readonly openElseIds: readonly string[];
}

function PartView({
  part,
  tree,
}: {
  readonly part: BlockPart;
  readonly tree: TreeProps;
}) {
  const { onUpdateBlock } = tree;
  const readOnly = tree.readOnly === true || onUpdateBlock === undefined;
  switch (part.type) {
    case "text":
      return <span class={part.text.startsWith("°") ? "oide-blk-unit" : ""}>{part.text}</span>;
    case "name":
      return (
        <span class="oide-blk-value" data-shape="pill">
          <span>{part.text}</span>
        </span>
      );
    case "slot":
      return (
        <ExprSlot
          slot={part}
          mode={tree.doc.mode}
          readOnly={readOnly}
          revision={tree.revision ?? 0}
          onChange={(expr) => onUpdateBlock?.(part.apply(expr), true)}
          onLeft={tree.onValueLeft}
        />
      );
    case "choice": {
      const current = part.options.find((option) => option.value === part.value);
      return (
        <span class="oide-blk-choice">
          {part.value.startsWith("#") ? (
            <span class="oide-blk-swatch" style={{ background: part.value }} />
          ) : null}
          {readOnly ? (
            <span class="oide-blk-value" data-shape="choice">
              <span>{current?.labelDe ?? part.value}</span>
            </span>
          ) : (
            <select
              class="oide-blk-field"
              aria-label={part.labelDe}
              value={part.value}
              onChange={(e) => onUpdateBlock(part.apply(e.currentTarget.value), false)}
            >
              {part.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.labelDe}
                </option>
              ))}
            </select>
          )}
        </span>
      );
    }
  }
}

/** Head row of a block. Tapping it selects the block, except for its fields: they only edit. */
function BlockRow({
  block,
  tree,
}: {
  readonly block: BlockNode;
  readonly tree: TreeProps;
}) {
  const { onSelectBlock, onBlockKeyDown, onGripPointerDown, liveBadges } = tree;
  const [first, ...rest] = describeBlock(block).parts;
  const isPaused = block.disabled === true;
  const loopProgress =
    liveBadges?.loops !== undefined && Object.hasOwn(liveBadges.loops, block.id)
      ? liveBadges.loops[block.id]
      : undefined;
  const branchDecision =
    liveBadges?.branchDecision?.blockId === block.id ? liveBadges.branchDecision : null;
  const varChips =
    liveBadges?.varChips?.blockId === block.id ? liveBadges.varChips.chips : undefined;
  const hasDiagnostic = liveBadges?.diagnosticBlockIds?.has(block.id) === true;
  const hasLiveGroup =
    loopProgress !== undefined ||
    branchDecision !== null ||
    (varChips !== undefined && varChips.length > 0) ||
    hasDiagnostic;
  const name = (
    <>
      {onGripPointerDown === undefined ? <BlockIcon kind={block.kind} /> : null}
      <span>{first?.type === "text" ? first.text : ""}</span>
    </>
  );
  return (
    <div
      class="oide-blk-row"
      onClick={(e) => {
        if (!(e.target as Element).matches("input, select")) {
          onSelectBlock?.(block.id);
        }
      }}
    >
      {onGripPointerDown !== undefined ? (
        // Pointers only: the keyboard moves blocks with Alt and the arrow keys.
        <span
          class="oide-blk-grip"
          aria-hidden="true"
          onPointerDown={(e) => onGripPointerDown(block.id, e)}
          onMouseDown={preventTextSelection}
          onContextMenu={(e) => e.preventDefault()}
        >
          <BlockIcon kind={block.kind} />
        </span>
      ) : null}
      {onSelectBlock !== undefined ? (
        // The click bubbles to the row, so keyboard, screen reader and touch share one path.
        <button
          type="button"
          class="oide-blk-name"
          aria-label={`${getBlockTextDe(block)}${isPaused ? ", pausiert" : ""}`}
          aria-pressed={tree.selectedBlockId === block.id}
          onKeyDown={(e) => onBlockKeyDown?.(block.id, e)}
        >
          {name}
        </button>
      ) : (
        <span class="oide-blk-name">{name}</span>
      )}
      {rest.map((part, index) => (
        <PartView key={index} part={part} tree={tree} />
      ))}
      {hasLiveGroup ? (
        <span class="oide-blk-live-group">
          {loopProgress !== undefined ? (
            <span
              class="oide-blk-live oide-blk-live--loop"
              data-live-kind="loop"
              aria-label={
                loopProgress.total !== undefined
                  ? `Durchlauf ${loopProgress.current} von ${loopProgress.total}`
                  : `Durchlauf ${loopProgress.current}`
              }
            >
              {loopProgress.total !== undefined
                ? `${loopProgress.current} / ${loopProgress.total}`
                : `Durchlauf ${loopProgress.current}`}
            </span>
          ) : null}
          {branchDecision !== null ? (
            <span
              class={`oide-blk-live ${branchDecision.taken ? "oide-blk-live--yes" : "oide-blk-live--no"}`}
              data-live-kind="branch"
              data-branch={branchDecision.taken ? "yes" : "no"}
              aria-label={
                branchDecision.taken ? "Bedingung erfüllt: JA" : "Bedingung nicht erfüllt: NEIN"
              }
            >
              {branchDecision.taken ? "✓ JA" : "✗ NEIN"}
            </span>
          ) : null}
          {varChips?.map((chip) => (
            <span
              key={chip.name}
              class={`oide-blk-live oide-blk-live--var${chip.changed ? " oide-blk-live--changed" : ""}`}
              data-live-kind="var"
              data-changed={chip.changed}
              aria-label={
                chip.changed
                  ? `Variable ${chip.name} geändert: ${chip.textDe}`
                  : `Variable ${chip.name} ist ${chip.textDe}`
              }
            >
              {chip.changed ? `${chip.name}: ${chip.textDe}` : `${chip.name} = ${chip.textDe}`}
            </span>
          ))}
          {hasDiagnostic ? (
            <span
              class="oide-blk-live oide-blk-live--diag"
              data-live-kind="diagnostic"
              aria-label="Hinweis vom Fehlerdetektiv"
              title="Hinweis vom Fehlerdetektiv"
            >
              ⚠
            </span>
          ) : null}
        </span>
      ) : null}
      {isPaused ? <span class="oide-blk-badge">Pausiert</span> : null}
    </div>
  );
}

/**
 * One place where a block can be inserted: a "+" on the seam, or an open field in empty bodies
 * and at the end of a script. The active mark only changes colour. It never changes the height,
 * so nothing moves away under the finger.
 */
function InsertionSlot({
  point,
  placeDe,
  isEmptyList,
  isOpen,
  tree,
}: {
  readonly point: InsertionPoint;
  readonly placeDe: string;
  readonly isEmptyList: boolean;
  readonly isOpen: boolean;
  readonly tree: TreeProps;
}) {
  const { onSelectInsertionPoint } = tree;
  if (tree.readOnly === true || onSelectInsertionPoint === undefined) {
    return isEmptyList ? <p class="oide-blk-empty">noch leer</p> : null;
  }
  const isActive = isSameInsertionPoint(
    tree.dropPoint !== undefined ? tree.dropPoint : tree.insertionPoint,
    point,
  );
  return (
    <div
      class="oide-blk-seam"
      data-drop-point={JSON.stringify(point)}
      data-open={isOpen}
      data-active={isActive}
    >
      <button
        type="button"
        class="oide-blk-insert"
        aria-pressed={isActive}
        aria-label={`Hier einfügen: ${placeDe}`}
        onClick={() => onSelectInsertionPoint(point)}
        onKeyDown={(e) => tree.onInsertionKeyDown?.(point, e)}
      >
        <span class="oide-blk-plus" aria-hidden="true" />
        {isOpen ? <span>Hier einfügen</span> : null}
      </button>
    </div>
  );
}

function BlockList({
  blocks,
  fiber,
  container,
  branch,
  depth,
  tree,
}: {
  readonly blocks: readonly BlockNode[];
  readonly fiber: BlockFiber;
  readonly container?: BlockNode;
  readonly branch: InsertionBranch;
  readonly depth: number;
  readonly tree: TreeProps;
}) {
  const renderSlot = (index: number) => (
    <InsertionSlot
      point={{
        fiberId: fiber.id,
        ...(container !== undefined ? { containerBlockId: container.id } : {}),
        branch,
        index,
      }}
      placeDe={describePlaceDe({ fiber, previous: blocks[index - 1], container, branch })}
      isEmptyList={blocks.length === 0}
      isOpen={blocks.length === 0 || (container === undefined && index === blocks.length)}
      tree={tree}
    />
  );
  return (
    <>
      {renderSlot(0)}
      {blocks.map((block, index) => (
        <Fragment key={block.id}>
          <BlockView block={block} fiber={fiber} depth={depth} tree={tree} />
          {renderSlot(index + 1)}
        </Fragment>
      ))}
    </>
  );
}

function BlockView({
  block,
  fiber,
  depth,
  tree,
}: {
  readonly block: BlockNode;
  readonly fiber: BlockFiber;
  /** Number of enclosing brackets. */
  readonly depth: number;
  readonly tree: TreeProps;
}) {
  const branches = getBlockBranches(block);
  const { insertionPoint, onSelectBlock, onSelectInsertionPoint } = tree;
  const canInsert = tree.readOnly !== true && onSelectInsertionPoint !== undefined;
  const elseStart: InsertionPoint = {
    fiberId: fiber.id,
    containerBlockId: block.id,
    branch: "elseBody",
    index: 0,
  };
  // An unused "Sonst" stays folded until the insertion mark is placed there for the first time.
  const isElseFolded =
    block.kind === "if_else" &&
    block.elseBody.length === 0 &&
    !(
      canInsert &&
      (tree.openElseIds.includes(block.id) || isSameInsertionPoint(insertionPoint, elseStart))
    );

  return (
    <div
      class="oide-blk"
      data-block-id={block.id}
      data-category={describeBlock(block).category}
      data-bracket={branches.length > 0}
      data-level={depth % 2 === 0 ? "even" : "odd"}
      data-selected={tree.selectedBlockId === block.id}
      data-active={tree.activeBlockId === block.id}
      data-diagnostic={tree.liveBadges?.diagnosticBlockIds?.has(block.id) === true}
      data-paused={block.disabled === true}
      data-marked={tree.markedBlockIds?.includes(block.id) === true}
      data-dragged={tree.draggedBlockId === block.id}
      onClick={(e) => {
        // The coloured spine belongs to this block, everything else has its own handler.
        if (e.target === e.currentTarget) {
          onSelectBlock?.(block.id);
        }
      }}
    >
      <BlockRow block={block} tree={tree} />
      {branches
        .filter(({ branch }) => branch !== "elseBody" || !isElseFolded)
        .map(({ branch, blocks }) => (
          <Fragment key={branch}>
            {branch === "elseBody" ? (
              <div
                class="oide-blk-row oide-blk-else"
                onClick={() => onSelectBlock?.(block.id, elseStart)}
              >
                Sonst
              </div>
            ) : null}
            <div class="oide-blk-mouth" role="group" aria-label={describeBranchDe(block, branch)}>
              <BlockList
                blocks={blocks}
                fiber={fiber}
                container={block}
                branch={branch}
                depth={depth + 1}
                tree={tree}
              />
            </div>
          </Fragment>
        ))}
      {branches.length > 0 ? (
        <div
          class="oide-blk-foot"
          onClick={() => onSelectBlock?.(block.id, getPointAfter(tree.doc, block.id) ?? undefined)}
        >
          {block.kind === "repeat" || block.kind === "while_do" ? <LoopBackIcon /> : null}
          {isElseFolded && canInsert ? (
            <button
              type="button"
              class="oide-blk-add-else"
              aria-label={`+ Sonst-Teil öffnen bei „${getBlockTextDe(block)}“`}
              data-drop-point={JSON.stringify(elseStart)}
              data-drop-active={isSameInsertionPoint(tree.dropPoint ?? null, elseStart)}
              onClick={(e) => {
                e.stopPropagation();
                onSelectInsertionPoint(elseStart);
              }}
            >
              <span>+ Sonst</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FiberView({
  fiber,
  isFolded,
  onToggle,
  tree,
}: {
  readonly fiber: BlockFiber;
  readonly isFolded: boolean;
  /** Missing when the program has only one script; folding it would hide everything. */
  readonly onToggle: (() => void) | undefined;
  readonly tree: TreeProps;
}) {
  const label = getFiberTextDe(fiber);
  const start: InsertionPoint = { fiberId: fiber.id, branch: "blocks", index: 0 };
  return (
    <section class="oide-blk-script" aria-label={label}>
      <div
        class="oide-blk-hat"
        // A folded script has no seams, but still takes blocks.
        {...(isFolded ? { "data-drop-point": JSON.stringify(start) } : {})}
        data-drop-active={isFolded && isSameInsertionPoint(tree.dropPoint ?? null, start)}
      >
        {fiber.trigger === "on_start" ? <PlayIcon size={18} /> : null}
        <span>{label}</span>
        {onToggle !== undefined ? (
          <button
            type="button"
            class="oide-blk-fold"
            aria-expanded={!isFolded}
            aria-label={`Bausteine von „${label}“ ${isFolded ? "zeigen" : "einklappen"}`}
            onClick={onToggle}
          >
            <ChevronDownIcon size={20} />
          </button>
        ) : null}
      </div>
      {isFolded ? null : (
        <BlockList blocks={fiber.blocks} fiber={fiber} branch="blocks" depth={0} tree={tree} />
      )}
    </section>
  );
}

/** One block with its content as a plain picture, e.g. under the finger while it is dragged. */
export function BlockPicture({
  doc,
  blockId,
}: {
  readonly doc: BlockProgramDocument;
  readonly blockId: string;
}) {
  const path = findBlockPath(doc, blockId);
  const fiber = doc.fibers.find(({ id }) => id === path?.fiberId);
  return path === null || fiber === undefined ? null : (
    <div class="oide-blk-tree oide-blk-picture">
      <BlockView
        block={path.block}
        fiber={fiber}
        depth={path.ancestors.length}
        tree={{ doc, openElseIds: [] }}
      />
    </div>
  );
}

/**
 * Draws a block program as nested puzzle pieces: loops and conditions are real C and E brackets
 * whose coloured spine runs along everything they contain. Layout is plain DOM flow; all sizes
 * follow the font size, so the beamer can scale the whole tree (`blocks.css`).
 */
export function BlockTreeView(props: BlockTreeViewProps) {
  const {
    doc,
    insertionPoint,
    onSelectBlock,
    onSelectInsertionPoint,
    onMarkVisibilityChange,
  } = props;
  const [foldedIds, setFoldedIds] = useState<readonly string[]>([]);
  const [openElseIds, setOpenElseIds] = useState<readonly string[]>([]);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollBlockIdRef = useRef<string | null>(null);
  const isDragging = props.dropPoint !== undefined;
  const isEditable = props.readOnly !== true && onSelectInsertionPoint !== undefined;
  // A picture of a program (no callbacks) always shows everything.
  const canFold =
    doc.fibers.length > 1 && (onSelectBlock !== undefined || onSelectInsertionPoint !== undefined);

  // A new mark opens its script again, so inserted blocks never land out of sight.
  useLayoutEffect(() => {
    if (insertionPoint == null) {
      return;
    }
    const { fiberId, containerBlockId, branch } = insertionPoint;
    setFoldedIds((ids) => (ids.includes(fiberId) ? ids.filter((id) => id !== fiberId) : ids));
    if (branch === "elseBody" && containerBlockId !== undefined) {
      setOpenElseIds((ids) => (ids.includes(containerBlockId) ? ids : [...ids, containerBlockId]));
    }
  }, [insertionPoint]);

  useEffect(() => {
    if (isDragging) {
      return; // the drop point is shown instead of the mark
    }
    const seam = treeRef.current?.querySelector(".oide-blk-seam[data-active=true]");
    if (onMarkVisibilityChange === undefined || seam == null) {
      onMarkVisibilityChange?.("hidden");
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry !== undefined) {
          const isAbove = entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0);
          onMarkVisibilityChange(entry.isIntersecting ? "visible" : isAbove ? "above" : "below");
        }
      },
      { root: treeRef.current },
    );
    observer.observe(seam);
    return () => observer.disconnect();
    // `isEditable` decides whether the mark is drawn at all.
  }, [doc, foldedIds, insertionPoint, isDragging, isEditable, onMarkVisibilityChange]);

  // A new active step opens its script again and schedules a one-shot scroll into view (#151).
  useLayoutEffect(() => {
    const activeId = props.activeBlockId;
    if (activeId == null) {
      pendingScrollBlockIdRef.current = null;
      return;
    }
    const path = findBlockPath(doc, activeId);
    pendingScrollBlockIdRef.current = path !== null ? activeId : null;
    if (path !== null) {
      setFoldedIds((ids) =>
        ids.includes(path.fiberId) ? ids.filter((id) => id !== path.fiberId) : ids,
      );
    }
  }, [doc, props.activeBlockId]);

  // Fulfils the one-shot scroll once the active block's row is in the DOM (e.g. after unfolding).
  useEffect(() => {
    const activeId = pendingScrollBlockIdRef.current;
    if (activeId == null) {
      return;
    }
    const treeEl = treeRef.current;
    if (treeEl === null || typeof treeEl.querySelector !== "function") {
      return;
    }
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(activeId)
        : activeId.replaceAll('"', '\\"');
    const row = treeEl.querySelector(`[data-block-id="${escaped}"] > .oide-blk-row`);
    if (row !== null) {
      pendingScrollBlockIdRef.current = null;
      if (typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  });

  const tree: TreeProps = { ...props, openElseIds };
  return (
    <div
      ref={treeRef}
      class="oide-blk-tree"
      role="group"
      aria-label="Blockprogramm"
      data-editable={isEditable}
      onKeyDown={(e) => {
        const next = findNextStop(e);
        if (next !== null) {
          e.preventDefault();
          next.focus({ preventScroll: true });
          next.scrollIntoView({ block: "nearest" });
        }
      }}
    >
      {doc.fibers.map((fiber) => (
        <FiberView
          key={fiber.id}
          fiber={fiber}
          isFolded={canFold && foldedIds.includes(fiber.id)}
          onToggle={
            canFold
              ? () =>
                  setFoldedIds((ids) =>
                    ids.includes(fiber.id)
                      ? ids.filter((id) => id !== fiber.id)
                      : [...ids, fiber.id],
                  )
              : undefined
          }
          tree={tree}
        />
      ))}
    </div>
  );
}
