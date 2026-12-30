import type { BlockNode, BlockProgramDocument } from "./ast.js";
import { emitBlocksToPython } from "./xray.js";

/**
 * Pure, Node-isomorphic Auto-Parsons generator (`blocksToParsons`).
 * Turns a pupil's own block program into a 2D Python Parsons puzzle compatible with
 * `@oide/ui`'s `ParsonsWidget`, using deterministic didactic distractors (zero `Math.random()`).
 * Zero DOM, zero Preact, zero `@oide/ui`, zero `node:*`.
 */

export const AUTO_PARSONS_MIN_LINES = 3;
export const AUTO_PARSONS_MAX_LINES = 18;
export const AUTO_PARSONS_MAX_INDENT = 16;

/** Structurally identical to `ParsonsBlock` in `@oide/ui` while keeping `blocks/core` UI-free. */
export interface AutoParsonsBlock {
  readonly id: string;
  readonly code: string;
  readonly expectedIndent: number;
  readonly isDistractor?: boolean;
}

export interface AutoParsonsReadyResult {
  readonly ok: true;
  readonly titleDe: string;
  readonly blocks: readonly AutoParsonsBlock[];
  readonly initialOrder: readonly string[];
  readonly maxIndent: number;
  readonly truncated: boolean;
  readonly totalCodeLines: number;
  readonly noteDe?: string;
}

export interface AutoParsonsUnavailableResult {
  readonly ok: false;
  readonly reasonDe: string;
}

export type AutoParsonsResult = AutoParsonsReadyResult | AutoParsonsUnavailableResult;

interface CodeLine {
  readonly code: string;
  readonly indent: number;
}

interface DistractorCandidate {
  readonly category:
    | "turn"
    | "motion"
    | "condition"
    | "loop"
    | "operator"
    | "pen"
    | "fallback";
  readonly code: string;
  readonly expectedIndent: number;
}

/** Deterministic 32-bit FNV-1a hash (zero `Math.random()`). */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic Mulberry32 PRNG step returning a 32-bit unsigned integer. */
function nextPrng(state: { value: number }): number {
  state.value = (state.value + 0x6d2b79f5) | 0;
  let t = Math.imul(state.value ^ (state.value >>> 15), 1 | state.value);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (t ^ (t >>> 14)) >>> 0;
}

function hasAnyPausedBlock(blocks: readonly BlockNode[]): boolean {
  for (const block of blocks) {
    if (block.disabled === true) {
      return true;
    }
    if (block.kind === "repeat" || block.kind === "while_do" || block.kind === "turtle_fill") {
      if (hasAnyPausedBlock(block.body)) {
        return true;
      }
    } else if (block.kind === "if_else") {
      if (hasAnyPausedBlock(block.thenBody) || hasAnyPausedBlock(block.elseBody)) {
        return true;
      }
    }
  }
  return false;
}

function hasExecutableBlocks(blocks: readonly BlockNode[]): boolean {
  return blocks.some((block) => block.disabled !== true);
}

function isStageBoilerplateLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("from werkstatt import ") ||
    /^t = Turtle\(/.test(trimmed) ||
    /^world = GridWorld\.load\(/.test(trimmed) ||
    trimmed === "bot = world.robot()"
  );
}

function extractPuzzleLines(doc: BlockProgramDocument): readonly CodeLine[] {
  const emission = emitBlocksToPython(doc);
  const rawLines = emission.code.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const result: CodeLine[] = [];
  let inSetup = true;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNum = i + 1;
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const isMappedBlock = emission.lineToBlockId[lineNum] !== undefined;
    if (inSetup) {
      if (isMappedBlock) {
        inSetup = false;
      } else if (isStageBoilerplateLine(trimmed) || /^t\.set_width\(\d+\)$/.test(trimmed)) {
        continue;
      } else {
        // Auto-initialized `var = 0` before the start fiber: part of the executable program.
        inSetup = false;
      }
    }
    const leadingSpaces = raw.length - raw.trimStart().length;
    result.push({
      code: trimmed,
      indent: Math.floor(leadingSpaces / 4),
    });
  }

  return result;
}

function truncateCleanly(lines: readonly CodeLine[]): readonly CodeLine[] {
  if (lines.length <= AUTO_PARSONS_MAX_LINES) {
    return lines;
  }
  const sliced = lines.slice(0, AUTO_PARSONS_MAX_LINES);
  // Drop every dangling block header (`if ...:`, `for ...:`, `else:`) so truncation never
  // produces syntactically invalid Python without a loop/branch body.
  while (sliced.length > 0 && sliced[sliced.length - 1]!.code.endsWith(":")) {
    sliced.pop();
  }
  return sliced;
}

function collectDistractorCandidates(
  lines: readonly CodeLine[],
  mode: BlockProgramDocument["mode"],
): readonly DistractorCandidate[] {
  const existingCodes = new Set(lines.map((line) => line.code));
  const seenCandidates = new Set<string>();
  const candidates: DistractorCandidate[] = [];

  const add = (
    category: DistractorCandidate["category"],
    code: string,
    expectedIndent: number,
  ): void => {
    const normalized = code.trim();
    if (
      normalized.length === 0 ||
      existingCodes.has(normalized) ||
      seenCandidates.has(normalized)
    ) {
      return;
    }
    seenCandidates.add(normalized);
    candidates.push({ category, code: normalized, expectedIndent });
  };

  for (const { code, indent } of lines) {
    // 1. Wrong turn direction
    if (/^t\.left\((.+)\)$/.test(code)) {
      add("turn", code.replace(/^t\.left\(/, "t.right("), indent);
    } else if (/^t\.right\((.+)\)$/.test(code)) {
      add("turn", code.replace(/^t\.right\(/, "t.left("), indent);
    } else if (code === "bot.turn_left()") {
      add("turn", "bot.turn_right()", indent);
    } else if (code === "bot.turn_right()") {
      add("turn", "bot.turn_left()", indent);
    }

    // 2. Wrong movement / world action
    if (/^t\.forward\((.+)\)$/.test(code)) {
      add("motion", code.replace(/^t\.forward\(/, "t.backward("), indent);
    } else if (/^t\.backward\((.+)\)$/.test(code)) {
      add("motion", code.replace(/^t\.backward\(/, "t.forward("), indent);
    } else if (code === "bot.pick_up()") {
      add("motion", "bot.put_down()", indent);
    } else if (code === "bot.put_down()") {
      add("motion", "bot.pick_up()", indent);
    } else if (code === "bot.mark()") {
      add("motion", "bot.unmark()", indent);
    } else if (code === "bot.unmark()") {
      add("motion", "bot.mark()", indent);
    }

    // 3. Inverted condition or comparison operator
    const whileNot = /^while not (.+):$/.exec(code);
    if (whileNot !== null) {
      add("condition", `while ${whileNot[1]}:`, indent);
    } else if (/^while (.+):$/.test(code)) {
      add("condition", code.replace(/^while /, "while not "), indent);
    }
    const ifNot = /^if not (.+):$/.exec(code);
    if (ifNot !== null) {
      add("condition", `if ${ifNot[1]}:`, indent);
    } else if (/^if (.+):$/.test(code)) {
      add("condition", code.replace(/^if /, "if not "), indent);
    }
    if (code.includes(" == ")) {
      add("condition", code.replace(" == ", " != "), indent);
    } else if (code.includes(" != ")) {
      add("condition", code.replace(" != ", " == "), indent);
    } else if (code.includes(" < ")) {
      add("condition", code.replace(" < ", " > "), indent);
    } else if (code.includes(" > ")) {
      add("condition", code.replace(" > ", " < "), indent);
    } else if (code.includes(" <= ")) {
      add("condition", code.replace(" <= ", " >= "), indent);
    } else if (code.includes(" >= ")) {
      add("condition", code.replace(" >= ", " <= "), indent);
    }

    // 4. Loop count off-by-one
    const rangeMatch = /^for _ in range\((\d+)\):$/.exec(code);
    if (rangeMatch !== null) {
      const count = Number.parseInt(rangeMatch[1]!, 10);
      const wrongCount = count > 1 ? count - 1 : count + 1;
      add("loop", `for _ in range(${wrongCount}):`, indent);
    } else if (/^for _ in range\((.+)\):$/.test(code)) {
      add("loop", code.slice(0, -1), indent);
    }

    // 5. Variable update operator mistake
    if (/^[A-Za-z_][A-Za-z0-9_]* \+= /.test(code)) {
      add("operator", code.replace(" += ", " -= "), indent);
    }

    // 6. Pen state confusion
    if (code === "t.pen_down()") {
      add("pen", "t.pen_up()", indent);
    } else if (code === "t.pen_up()") {
      add("pen", "t.pen_down()", indent);
    }
  }

  // Safe didactic fallbacks if the program only uses assignments/print
  if (mode === "turtle") {
    add("fallback", "t.pen_up()", 0);
    add("fallback", "t.right(90)", 0);
  } else {
    add("fallback", "bot.turn_right()", 0);
    add("fallback", "bot.turn_left()", 0);
  }
  add("fallback", "pass", 0);

  return candidates;
}

function selectDistractors(
  candidates: readonly DistractorCandidate[],
  targetCount: number,
  seed: number,
): readonly DistractorCandidate[] {
  if (candidates.length === 0 || targetCount <= 0) {
    return [];
  }
  const primary = candidates.filter((c) => c.category !== "fallback");
  const fallbacks = candidates.filter((c) => c.category === "fallback");
  const chosen: DistractorCandidate[] = [];
  const usedCategories = new Set<DistractorCandidate["category"]>();

  if (primary.length > 0) {
    const start = seed % primary.length;
    // Pass 1: pick from distinct didactic categories for variety.
    for (let offset = 0; offset < primary.length && chosen.length < targetCount; offset += 1) {
      const candidate = primary[(start + offset) % primary.length]!;
      if (!usedCategories.has(candidate.category)) {
        usedCategories.add(candidate.category);
        chosen.push(candidate);
      }
    }
    // Pass 2: fill remaining slots with other primary candidates before any fallback.
    for (let offset = 0; offset < primary.length && chosen.length < targetCount; offset += 1) {
      const candidate = primary[(start + offset) % primary.length]!;
      if (!chosen.includes(candidate)) {
        chosen.push(candidate);
      }
    }
  }

  // Pass 3: fallbacks only if the program had fewer than `targetCount` specific candidates.
  for (let i = 0; i < fallbacks.length && chosen.length < targetCount; i += 1) {
    const candidate = fallbacks[(seed + i) % fallbacks.length]!;
    if (!chosen.includes(candidate)) {
      chosen.push(candidate);
    }
  }

  return chosen;
}

function buildShuffledOrder(
  blocks: readonly AutoParsonsBlock[],
  seed: number,
): readonly string[] {
  const ids = blocks.map((b) => b.id);
  const prng = { value: seed || 1 };
  for (let i = ids.length - 1; i > 0; i -= 1) {
    const j = nextPrng(prng) % (i + 1);
    const tmp = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = tmp;
  }

  // Guarantee the solution lines themselves never start already in solved order.
  const solutionBlocks = blocks.filter((b) => b.isDistractor !== true);
  const solutionIds = solutionBlocks.map((b) => b.id);
  const solutionIdSet = new Set(solutionIds);
  const codeById = new Map(blocks.map((b) => [b.id, b.code] as const));
  const orderedSolutionInShuffle = ids.filter((id) => solutionIdSet.has(id));
  const alreadyInSolutionOrder = orderedSolutionInShuffle.every(
    (id, index) => id === solutionIds[index] || codeById.get(id) === solutionBlocks[index]!.code,
  );
  if (alreadyInSolutionOrder && solutionIds.length >= 2) {
    const firstId = solutionIds[0]!;
    const secondId =
      solutionIds.find((id) => codeById.get(id) !== codeById.get(firstId)) ?? solutionIds[1]!;
    const firstPos = ids.indexOf(firstId);
    const secondPos = ids.indexOf(secondId);
    if (firstPos !== -1 && secondPos !== -1) {
      ids[firstPos] = secondId;
      ids[secondPos] = firstId;
    }
  }
  return ids;
}

/**
 * Converts a `BlockProgramDocument` into a self-contained, deterministic 2D Python Parsons puzzle.
 * Returns an honest German explanation (`reasonDe`) for programs that are too short (< 3 lines)
 * or rely on multi-fiber / event constructs that cannot be mapped 1:1.
 */
export function blocksToParsons(doc: BlockProgramDocument): AutoParsonsResult {
  const hasEventFibers = doc.fibers.some((fiber) => fiber.trigger !== "on_start");
  if (hasEventFibers) {
    return {
      ok: false,
      reasonDe:
        "Dieses Blockprogramm enthält Tasten- oder Signal-Stränge und lässt sich daher nicht 1:1 als einzelnes Code-Puzzle üben. Nutze ein Programm mit einem Start-Strang.",
    };
  }

  const activeStartFibers = doc.fibers.filter(
    (fiber) => fiber.trigger === "on_start" && hasExecutableBlocks(fiber.blocks),
  );
  if (activeStartFibers.length > 1) {
    return {
      ok: false,
      reasonDe:
        "Dieses Blockprogramm hat mehrere parallele Start-Stränge, die im Blockprogramm verzahnt ablaufen. Solche Programme lassen sich nicht 1:1 als Code-Puzzle üben.",
    };
  }
  if (activeStartFibers.length === 0) {
    return {
      ok: false,
      reasonDe: `Dein Blockprogramm ist für ein Code-Puzzle noch zu kurz (0 von mindestens ${AUTO_PARSONS_MIN_LINES} ausführbaren Python-Zeilen). Füge zuerst weitere Bausteine hinzu.`,
    };
  }

  // Emit only the single executable `on_start` fiber so an empty or fully paused sibling start
  // fiber can never leak a synthetic top-level `pass` line into the puzzle solution.
  const allCodeLines = extractPuzzleLines({ ...doc, fibers: activeStartFibers });
  if (allCodeLines.length < AUTO_PARSONS_MIN_LINES) {
    return {
      ok: false,
      reasonDe: `Dein Blockprogramm ist für ein Code-Puzzle noch zu kurz (${allCodeLines.length} von mindestens ${AUTO_PARSONS_MIN_LINES} ausführbaren Python-Zeilen). Füge zuerst weitere Bausteine hinzu.`,
    };
  }

  const maxRawIndent = allCodeLines.reduce((max, line) => Math.max(max, line.indent), 0);
  if (maxRawIndent > AUTO_PARSONS_MAX_INDENT) {
    return {
      ok: false,
      reasonDe: `Dieses Blockprogramm ist für ein Code-Puzzle zu tief verschachtelt (mehr als ${AUTO_PARSONS_MAX_INDENT} Einrückungsstufen). Vereinfache die Verschachtelung zuerst.`,
    };
  }

  const keptLines = truncateCleanly(allCodeLines);
  if (keptLines.length < AUTO_PARSONS_MIN_LINES) {
    return {
      ok: false,
      reasonDe: `Dein Blockprogramm lässt sich nicht sauber auf ein ${AUTO_PARSONS_MIN_LINES}–${AUTO_PARSONS_MAX_LINES}-Zeilen-Code-Puzzle kürzen, ohne eine geöffnete Schleife oder Verzweigung abzuschneiden.`,
    };
  }
  const maxExpectedIndent = keptLines.reduce((max, line) => Math.max(max, line.indent), 0);
  const truncated = keptLines.length < allCodeLines.length;
  const seed = fnv1a32(keptLines.map((l) => `${l.indent}:${l.code}`).join("\n"));

  const solutionBlocks: AutoParsonsBlock[] = keptLines.map((line, index) => ({
    id: `line-${index + 1}`,
    code: line.code,
    expectedIndent: line.indent,
  }));

  const targetDistractors = keptLines.length >= 4 ? 2 : 1;
  const candidates = collectDistractorCandidates(keptLines, doc.mode);
  const distractors = selectDistractors(candidates, targetDistractors, seed).map(
    (candidate, index): AutoParsonsBlock => ({
      id: `distractor-${index + 1}`,
      code: candidate.code,
      expectedIndent: candidate.expectedIndent,
      isDistractor: true,
    }),
  );

  const blocks: readonly AutoParsonsBlock[] = [...solutionBlocks, ...distractors];
  const initialOrder = buildShuffledOrder(blocks, seed ^ 0x9e3779b9);
  const maxIndent = Math.max(2, Math.min(AUTO_PARSONS_MAX_INDENT, maxExpectedIndent + 1));

  const notes: string[] = [];
  if (truncated) {
    notes.push(
      `Das Code-Puzzle übt die ersten ${keptLines.length} von ${allCodeLines.length} Code-Zeilen deines Programms.`,
    );
  }
  if (doc.fibers.some((fiber) => hasAnyPausedBlock(fiber.blocks))) {
    notes.push("Pausierte Bausteine wurden im Code-Puzzle ausgelassen.");
  }

  const baseTitle = doc.meta?.title?.trim();
  const titleDe =
    baseTitle !== undefined && baseTitle.length > 0
      ? `Code-Puzzle (Python): ${baseTitle}`
      : "Code-Puzzle aus deinem Blockprogramm (Python)";

  return {
    ok: true,
    titleDe,
    blocks,
    initialOrder,
    maxIndent,
    truncated,
    totalCodeLines: allCodeLines.length,
    ...(notes.length > 0 ? { noteDe: notes.join(" ") } : {}),
  };
}
