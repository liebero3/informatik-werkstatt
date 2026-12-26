/**
 * Undo and redo for one block program. The steps are the complete file contents, held in memory
 * only: nothing here may ever reach the browser storage (shared school iPads).
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*` imports.
 */

export const MAX_UNDO_STEPS = 50;

export interface BlockHistory {
  readonly past: readonly string[];
  /** The content this history belongs to. Any other content was not written by this editor. */
  readonly present: string | null;
  readonly future: readonly string[];
  /** Steps in a row with the same key count as one, so typing "120" is undone at once. */
  readonly mergeKey: string | null;
  /** What could be redone before these steps in a row; it comes back if they come to nothing. */
  readonly setAside: readonly string[];
}

export const EMPTY_HISTORY: BlockHistory = {
  past: [],
  present: null,
  future: [],
  mergeKey: null,
  setAside: [],
};

/** Spaces outside of texts: a file made elsewhere can hold the same program in another layout. */
const withoutLayout = (json: string): string =>
  json.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1");

/**
 * Adds the step from `before` to `after`. If `before` came from somewhere else (partner, restored
 * version), the older steps are dropped: undoing them would delete that work.
 */
export function recordStep(
  history: BlockHistory,
  before: string,
  after: string,
  mergeKey: string | null = null,
): BlockHistory {
  const { past, future } = history.present === before ? history : EMPTY_HISTORY;
  const start = past.at(-1);
  if (mergeKey !== null && mergeKey === history.mergeKey && start !== undefined) {
    // Typing back to the start leaves nothing to undo.
    return withoutLayout(start) === withoutLayout(after)
      ? { ...EMPTY_HISTORY, past: past.slice(0, -1), present: after, future: history.setAside }
      : { ...history, present: after };
  }
  return {
    past: [...past, before].slice(-MAX_UNDO_STEPS),
    present: after,
    future: [],
    mergeKey,
    setAside: future,
  };
}

/** The next edit starts a step of its own, whatever its key is. */
export function endStep(history: BlockHistory): BlockHistory {
  return history.mergeKey === null ? history : { ...history, mergeKey: null };
}

export type HistoryDirection = "undo" | "redo";

/** Number of steps that lead away from `source`; 0 if `source` was not written by this editor. */
export function countSteps(
  history: BlockHistory,
  source: string,
  direction: HistoryDirection,
): number {
  return history.present !== source
    ? 0
    : (direction === "undo" ? history.past : history.future).length;
}

/** Goes one step back or forward from `source`, or returns `null` if there is none. */
export function travel(
  history: BlockHistory,
  source: string,
  direction: HistoryDirection,
): (BlockHistory & { readonly present: string }) | null {
  if (countSteps(history, source, direction) === 0) {
    return null;
  }
  const { past, future } = history;
  return direction === "undo"
    ? {
        ...EMPTY_HISTORY,
        past: past.slice(0, -1),
        present: past.at(-1)!,
        future: [source, ...future],
      }
    : {
        ...EMPTY_HISTORY,
        past: [...past, source],
        present: future[0]!,
        future: future.slice(1),
      };
}
