import {
  BLOCKS_SCHEMA_VERSION,
  BlockProgramValidationError,
  MAX_DEPTH,
  MAX_NODES,
  parseBlockProgram,
  serializeBlockProgram,
  validateBlockProgram,
  type BlockProgramDocument,
} from "./ast.js";
import { ensureUniqueBlockIds } from "./operations.js";

/**
 * Bridge between the saved file and the editor. Everything that decides whether a pupil's file
 * may be overwritten lives here, free of UI, so it can be tested directly.
 */

const EMPTY_PROGRAM: BlockProgramDocument = {
  schema: BLOCKS_SCHEMA_VERSION,
  mode: "turtle",
  fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
};

export type OpenedBlockProgram =
  | { readonly status: "ready"; readonly doc: BlockProgramDocument }
  /**
   * The file has content we do not understand. `doc` is only an empty stand-in for the views and
   * must never be saved.
   */
  | {
      readonly status: "unreadable";
      readonly doc: BlockProgramDocument;
      readonly detail: string;
    };

/**
 * New block tasks start with an empty file or `{}`, and the beamer opt-out adds `meta` to that
 * before there is any program. All of these hold no blocks: they open as an empty program that
 * keeps its `meta`.
 */
function completeBlankSource(source: string): unknown {
  if (source.trim() === "") {
    return EMPTY_PROGRAM;
  }
  try {
    const raw = JSON.parse(source) as unknown;
    const isBlank =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      Object.keys(raw).every((key) => key === "meta");
    return isBlank ? { ...EMPTY_PROGRAM, ...raw } : source;
  } catch {
    return source;
  }
}

export function openBlockProgram(source: string): OpenedBlockProgram {
  try {
    const doc = ensureUniqueBlockIds(parseBlockProgram(completeBlankSource(source)));
    return {
      status: "ready",
      doc: doc.fibers.length > 0 ? doc : { ...doc, fibers: EMPTY_PROGRAM.fibers },
    };
  } catch (err) {
    const issue = err instanceof BlockProgramValidationError ? err.issues[0] : undefined;
    return {
      status: "unreadable",
      doc: EMPTY_PROGRAM,
      detail:
        issue !== undefined
          ? `${issue.path}: ${issue.message}`
          : err instanceof Error
            ? err.message
            : String(err),
    };
  }
}

export type BlockEditResult =
  | { readonly status: "saved"; readonly source: string }
  | { readonly status: "unchanged" }
  | { readonly status: "refused"; readonly reasonDe: string };

/**
 * Turns an edited document into the next file content, or explains why it must not be saved:
 * unreadable files are never overwritten, and a program that could not be opened again is never
 * written in the first place.
 */
export function prepareBlockEdit(
  opened: OpenedBlockProgram,
  next: BlockProgramDocument,
): BlockEditResult {
  if (opened.status === "unreadable") {
    return {
      status: "refused",
      reasonDe: "Das Programm konnte nicht gelesen werden und bleibt deshalb unverändert.",
    };
  }
  if (next === opened.doc) {
    return { status: "unchanged" };
  }
  const { valid, nodeCount, maxDepth } = validateBlockProgram(next);
  if (!valid) {
    return {
      status: "refused",
      reasonDe:
        maxDepth > MAX_DEPTH
          ? "So tief lassen sich Bausteine nicht ineinander stecken."
          : nodeCount >= MAX_NODES
            ? "Dein Programm ist voll. Lösche zuerst Bausteine, die du nicht mehr brauchst."
            : "Diese Änderung ist nicht möglich. Dein Programm bleibt, wie es war.",
    };
  }
  // The beamer opt-out belongs to the pupil and survives every edit, even loading a template.
  const optOut = opened.doc.meta?.showcaseOptOut;
  const preserved =
    optOut !== undefined && next.meta?.showcaseOptOut === undefined
      ? { ...next, meta: { ...next.meta, showcaseOptOut: optOut } }
      : next;
  return { status: "saved", source: serializeBlockProgram(preserved) };
}
