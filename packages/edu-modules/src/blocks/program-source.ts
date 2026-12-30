import { completeBlankDocument, EMPTY_BLOCK_PROGRAM } from "../meta/index.js";
import {
  BlockProgramValidationError,
  MAX_DEPTH,
  MAX_NODES,
  MAX_PROCEDURES,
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

/** User-facing German notice when the procedure cap (`MAX_PROCEDURES`) is reached. */
export const MAX_PROCEDURES_NOTICE_DE = `Du kannst höchstens ${MAX_PROCEDURES} eigene Bausteine anlegen. Lösche zuerst einen Baustein, den du nicht mehr brauchst.`;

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

export function openBlockProgram(source: string): OpenedBlockProgram {
  try {
    const doc = ensureUniqueBlockIds(parseBlockProgram(completeBlankDocument("blocks", source)));
    if (doc.fibers.length > 0) {
      return { status: "ready", doc };
    }
    const usedProcIds = new Set((doc.procedures ?? []).map((proc) => proc.id));
    let fiberId = EMPTY_BLOCK_PROGRAM.fibers[0]!.id;
    if (usedProcIds.has(fiberId)) {
      let n = 1;
      while (usedProcIds.has(`main-${n}`)) {
        n += 1;
      }
      fiberId = `main-${n}`;
    }
    return {
      status: "ready",
      doc: {
        ...doc,
        fibers: [{ id: fiberId, trigger: "on_start", blocks: [] }],
      },
    };
  } catch (err) {
    const issue = err instanceof BlockProgramValidationError ? err.issues[0] : undefined;
    return {
      status: "unreadable",
      doc: EMPTY_BLOCK_PROGRAM,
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

/** Compares two programs by content; the order of fields in an object means nothing. */
function isSameContent(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  const entries = Object.entries(a);
  const other = new Map(Object.entries(b));
  return (
    entries.length === other.size &&
    entries.every(([key, value]) => other.has(key) && isSameContent(value, other.get(key)))
  );
}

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
  // The beamer opt-out belongs to the pupil and survives every edit, even loading a template.
  const optOut = opened.doc.meta?.showcaseOptOut;
  const preserved =
    optOut !== undefined && next.meta?.showcaseOptOut === undefined
      ? { ...next, meta: { ...next.meta, showcaseOptOut: optOut } }
      : next;
  // Blocks round and limit what they get, so an edit can end where it began: "6,5" for 6.
  if (isSameContent(preserved, opened.doc)) {
    return { status: "unchanged" };
  }
  const { valid, nodeCount, maxDepth } = validateBlockProgram(next);
  if (!valid) {
    return {
      status: "refused",
      reasonDe:
        (next.procedures?.length ?? 0) > MAX_PROCEDURES
          ? MAX_PROCEDURES_NOTICE_DE
          : maxDepth > MAX_DEPTH
            ? "So tief lassen sich Bausteine nicht ineinander stecken."
            : nodeCount >= MAX_NODES
              ? "Dein Programm ist voll. Lösche zuerst Bausteine, die du nicht mehr brauchst."
              : "Diese Änderung ist nicht möglich. Dein Programm bleibt, wie es war.",
    };
  }
  return { status: "saved", source: serializeBlockProgram(preserved) };
}
