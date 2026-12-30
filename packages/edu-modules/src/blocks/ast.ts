import { parseGridWorldV1 } from "@oide/stage/core";
import {
  BlockProgramValidationError,
  parseBlockProgramInternal,
  serializeBlockProgram,
  type BlockProgramDocument,
  type BlockValidationResult,
} from "./ast-core.js";

export * from "./ast-core.js";

/**
 * Validates a `BlockProgramDocument` (or raw JSON string/object) without throwing,
 * including full `@oide/stage` GridWorld map validation.
 */
export function validateBlockProgram(input: unknown): BlockValidationResult {
  return parseBlockProgramInternal(input, parseGridWorldV1).validation;
}

/**
 * Strictly parses and validates an `oide.blocks.v1` JSON string or object.
 * Throws `BlockProgramValidationError` if any validation rule or DoS cap is violated.
 */
export function parseBlockProgram(input: unknown): BlockProgramDocument {
  const { doc, validation } = parseBlockProgramInternal(input, parseGridWorldV1);
  if (doc === null || !validation.valid) {
    throw new BlockProgramValidationError(validation.issues);
  }
  return doc;
}

/**
 * Sets or clears `meta.showcaseOptOut` on a serialized Blocks document while preserving all blocks.
 */
export function setBlocksOptOut(source: string, optOut: boolean): string {
  try {
    const doc = parseBlockProgram(source);
    const updated: BlockProgramDocument = {
      ...doc,
      meta: {
        ...doc.meta,
        showcaseOptOut: optOut,
      },
    };
    return serializeBlockProgram(updated);
  } catch {
    return source;
  }
}
