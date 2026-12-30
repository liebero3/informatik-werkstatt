import type { BlockFiber, BlockNode, BlockProgramDocument } from "./ast.js";
import { isForeignBlock } from "./python-scope.js";
import { DEFAULT_GRID_MAP } from "./vm.js";
import { emitBlocksToPython, LEVEL_FILE_NAME } from "./xray.js";

/**
 * Pure, Node-isomorphic one-way handoff builder from Blocks to a runnable Python project.
 * Produces `main.py` (via `emitBlocksToPython`) plus `level.grid.json` when `doc.mode === "grid"`,
 * together with honest German warnings whenever constructs are only approximated in Python.
 * Zero DOM, zero Preact, zero `node:*`.
 */

export interface BlocksPythonHandoffFile {
  readonly path: string;
  readonly content: string;
}

export type BlocksPythonHandoffWarningKind =
  | "key_events"
  | "parallel_start_fibers"
  | "broadcast_interleaving"
  | "foreign_blocks"
  | "paused_blocks";

export interface BlocksPythonHandoffWarning {
  readonly kind: BlocksPythonHandoffWarningKind;
  readonly messageDe: string;
}

export interface BlocksPythonHandoffBundle {
  readonly entryFilePath: "main.py";
  readonly mainPy: string;
  /** Auxiliary files needed by `GridWorld.load(...)` next to `main.py`. */
  readonly dataFiles: Readonly<Record<string, string>>;
  /** Ordered list of all generated files (`main.py`, plus `level.grid.json` for grid mode). */
  readonly files: readonly BlocksPythonHandoffFile[];
  readonly titleDe: string;
  readonly mode: BlockProgramDocument["mode"];
  /** True when the generated Python executes 1:1 identically without concurrency/event caveats. */
  readonly isExact: boolean;
  readonly warnings: readonly BlocksPythonHandoffWarning[];
}

interface HandoffScan {
  hasForeignBlock: boolean;
  hasPausedBlock: boolean;
  hasBroadcastInterleaving: boolean;
}

function activeBlocks(blocks: readonly BlockNode[]): readonly BlockNode[] {
  return blocks.filter((block) => block.disabled !== true);
}

function runnableBlocks(
  blocks: readonly BlockNode[],
  mode: BlockProgramDocument["mode"],
): readonly BlockNode[] {
  return blocks.filter((block) => block.disabled !== true && !isForeignBlock(block, mode));
}

function isCompoundOrBroadcastBlock(block: BlockNode): boolean {
  return (
    block.kind === "repeat" ||
    block.kind === "while_do" ||
    block.kind === "if_else" ||
    block.kind === "turtle_fill" ||
    block.kind === "broadcast"
  );
}

/** True when a receiver fiber takes more than a single cooperative VM step. */
function isMultiStepReceiver(
  blocks: readonly BlockNode[],
  mode: BlockProgramDocument["mode"],
): boolean {
  const runnable = runnableBlocks(blocks, mode);
  if (runnable.length > 1) {
    return true;
  }
  return runnable.length === 1 && isCompoundOrBroadcastBlock(runnable[0]!);
}

function scanBlocks(
  blocks: readonly BlockNode[],
  mode: BlockProgramDocument["mode"],
  receiversByEvent: ReadonlyMap<string, readonly BlockFiber[]>,
  scan: HandoffScan,
  hasFollowingExecution = false,
): void {
  const runnable = runnableBlocks(blocks, mode);
  let runnableIndex = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.disabled === true) {
      scan.hasPausedBlock = true;
      continue;
    }
    if (isForeignBlock(block, mode)) {
      scan.hasForeignBlock = true;
      continue;
    }
    const hasAfterThisBlock = hasFollowingExecution || runnableIndex < runnable.length - 1;
    runnableIndex += 1;
    if (block.kind === "broadcast") {
      const receivers = receiversByEvent.get(block.eventName) ?? [];
      const multiStepReceiver = receivers.some((r) => isMultiStepReceiver(r.blocks, mode));
      if (
        receivers.length > 1 ||
        (receivers.length > 0 && hasAfterThisBlock && multiStepReceiver)
      ) {
        scan.hasBroadcastInterleaving = true;
      }
    } else if (block.kind === "repeat" || block.kind === "while_do") {
      // Loop bodies can execute subsequent iterations after a broadcast, so follow-up work may exist.
      const mayRepeat =
        block.kind === "while_do" ||
        block.times.kind !== "number" ||
        block.times.value > 1;
      scanBlocks(block.body, mode, receiversByEvent, scan, hasAfterThisBlock || mayRepeat);
    } else if (block.kind === "turtle_fill") {
      // Blocks VM pushes a trailing `fill_end` frame after the body, interleaving with multi-step receivers.
      scanBlocks(block.body, mode, receiversByEvent, scan, true);
    } else if (block.kind === "if_else") {
      scanBlocks(block.thenBody, mode, receiversByEvent, scan, hasAfterThisBlock);
      scanBlocks(block.elseBody, mode, receiversByEvent, scan, hasAfterThisBlock);
    }
  }
}

/**
 * Builds an immutable, self-contained Python handoff bundle from `doc` without mutating `doc`.
 */
export function buildBlocksToPythonHandoff(
  doc: BlockProgramDocument,
): BlocksPythonHandoffBundle {
  const emission = emitBlocksToPython(doc);
  const mainPy = emission.code;

  const dataFiles: Record<string, string> = {};
  const files: BlocksPythonHandoffFile[] = [{ path: "main.py", content: mainPy }];
  if (doc.mode === "grid") {
    const levelJson = `${JSON.stringify(doc.gridMap ?? DEFAULT_GRID_MAP, null, 2)}\n`;
    dataFiles[LEVEL_FILE_NAME] = levelJson;
    files.push({ path: LEVEL_FILE_NAME, content: levelJson });
  }

  const receiversByEvent = new Map<string, BlockFiber[]>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_broadcast") {
      const eventName = fiber.eventName ?? fiber.id;
      receiversByEvent.set(eventName, [...(receiversByEvent.get(eventName) ?? []), fiber]);
    }
  }

  const warnings: BlocksPythonHandoffWarning[] = [];
  const hasKeyEvents = doc.fibers.some((fiber) => fiber.trigger === "on_key_pressed");
  if (hasKeyEvents) {
    warnings.push({
      kind: "key_events",
      messageDe:
        "Tasten-Ereignisse („Wenn Taste … gedrückt“) werden als Python-Funktionen übernommen, laufen beim Start aber nicht automatisch ab (sinngemäß / noch nicht direkt 1:1 übertragbar).",
    });
  }

  const activeStartFibers = doc.fibers.filter(
    (fiber) => fiber.trigger === "on_start" && activeBlocks(fiber.blocks).length > 0,
  );
  if (activeStartFibers.length > 1) {
    warnings.push({
      kind: "parallel_start_fibers",
      messageDe:
        "Mehrere Start-Stränge laufen im Blockprogramm gleichzeitig verzahnt, in Python aber nacheinander ab (sinngemäß übertragbar).",
    });
  }

  const scan: HandoffScan = {
    hasForeignBlock: false,
    hasPausedBlock: false,
    hasBroadcastInterleaving: false,
  };
  for (const fiber of doc.fibers) {
    scanBlocks(fiber.blocks, doc.mode, receiversByEvent, scan);
  }

  if (scan.hasBroadcastInterleaving) {
    warnings.push({
      kind: "broadcast_interleaving",
      messageDe:
        "Mehrere Signal-Empfänger laufen in Python als Funktionsaufrufe nacheinander statt verzahnt ab (sinngemäß übertragbar).",
    });
  }

  if (scan.hasForeignBlock) {
    warnings.push({
      kind: "foreign_blocks",
      messageDe:
        "Bausteine der anderen Bühne wirken hier nicht und wurden als Platzhalter („pass“) übernommen.",
    });
  }

  if (scan.hasPausedBlock) {
    warnings.push({
      kind: "paused_blocks",
      messageDe: "Pausierte Bausteine wurden als auskommentierte Zeilen (# …) übernommen.",
    });
  }

  const isExact = !warnings.some(
    (warning) =>
      warning.kind === "key_events" ||
      warning.kind === "parallel_start_fibers" ||
      warning.kind === "broadcast_interleaving",
  );

  const rawTitle = doc.meta?.title?.trim();
  const titleDe =
    rawTitle !== undefined && rawTitle.length > 0
      ? rawTitle
      : doc.mode === "grid"
        ? "Gitterwelt-Programm"
        : "Turtle-Programm";

  return {
    entryFilePath: "main.py",
    mainPy,
    dataFiles,
    files,
    titleDe,
    mode: doc.mode,
    isExact,
    warnings,
  };
}
