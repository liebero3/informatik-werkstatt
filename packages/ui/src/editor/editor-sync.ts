import type { AnnotationType, Transaction } from "@codemirror/state";

/**
 * Upper bound for locally emitted document snapshots kept in memory to filter
 * stale asynchronous Preact prop echoes without unbounded memory growth.
 */
export const MAX_PENDING_EMITS = 128;

export interface MinimalTextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

export type ExternalSyncDecision =
  | { readonly action: "noop" }
  | ({ readonly action: "apply" } & MinimalTextChange);

/**
 * Records a document snapshot emitted locally by the editor so a delayed
 * Preact `value` prop echo can be recognized and ignored instead of
 * overwriting newer keystrokes.
 */
export function recordLocalEmit(queue: string[], nextValue: string): void {
  queue.push(nextValue);
  if (queue.length > MAX_PENDING_EMITS) {
    queue.splice(0, queue.length - MAX_PENDING_EMITS);
  }
}

/**
 * Empties the pending local-emit queue (e.g., on unmount or view recreation).
 */
export function clearPendingEmits(queue: string[]): void {
  queue.length = 0;
}

/**
 * Computes the minimal prefix/suffix text replacement transforming `currentDoc`
 * into `nextDoc`, preserving cursor/scroll stability on partial external patches
 * (e.g. QuickFix or Beamer opt-out comments).
 */
export function computeMinimalChange(currentDoc: string, nextDoc: string): MinimalTextChange {
  let prefix = 0;
  const minLen = Math.min(currentDoc.length, nextDoc.length);
  while (prefix < minLen && currentDoc.charCodeAt(prefix) === nextDoc.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    currentDoc.charCodeAt(currentDoc.length - 1 - suffix) ===
      nextDoc.charCodeAt(nextDoc.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  return {
    from: prefix,
    to: currentDoc.length - suffix,
    insert: nextDoc.slice(prefix, nextDoc.length - suffix),
  };
}

/**
 * Decides whether an incoming `value` prop change is a stale/matching echo of
 * a local edit (noop) or a genuine external document update (apply).
 */
export function decideExternalSync(
  queue: string[],
  currentDoc: string,
  incomingValue: string,
): ExternalSyncDecision {
  if (currentDoc === incomingValue) {
    queue.length = 0;
    return { action: "noop" };
  }

  const echoIndex = queue.lastIndexOf(incomingValue);
  if (echoIndex !== -1) {
    queue.splice(0, echoIndex + 1);
    return { action: "noop" };
  }

  queue.length = 0;
  return {
    action: "apply",
    ...computeMinimalChange(currentDoc, incomingValue),
  };
}

/**
 * Returns `true` only when at least one document-changing transaction in the
 * update did NOT originate from an external prop sync.
 */
export function hasUserDocChange(
  transactions: readonly Transaction[],
  externalAnnotation: AnnotationType<boolean>,
): boolean {
  return transactions.some(
    (tr) => tr.docChanged && tr.annotation(externalAnnotation) !== true,
  );
}
