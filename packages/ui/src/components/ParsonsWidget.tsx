import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  adjustParsonsIndent,
  computeIndentFromDeltaX,
  computeIndentStepPx,
  computeTargetIndexFromPointerY,
  reorderParsonsItem,
  type ParsonsItemRect,
} from "./parsons-interaction.js";

export interface ParsonsBlock {
  readonly id: string;
  readonly code: string;
  readonly expectedIndent: number;
  readonly isDistractor?: boolean;
}

export interface ParsonsSubmissionItem {
  readonly blockId: string;
  readonly indent: number;
}

export type ParsonsLineStatus =
  | "correct"
  | "wrong_indent"
  | "wrong_position"
  | "distractor"
  | "duplicate";

export interface ParsonsLineFeedback {
  readonly blockId: string;
  readonly index: number;
  readonly status: ParsonsLineStatus;
  readonly messageDe: string;
}

export interface ParsonsEvaluationResult {
  readonly solved: boolean;
  readonly expectedCount: number;
  readonly submittedCount: number;
  readonly correctCount: number;
  readonly missingCount: number;
  readonly distractorCount: number;
  readonly duplicateCount: number;
  readonly lineFeedback: readonly ParsonsLineFeedback[];
  readonly summaryDe: string;
}

/**
 * Pure, deterministic evaluator for 2D Parsons puzzles.
 *
 * The canonical solution is defined by the non-distractor blocks in `blocks`
 * in their declared order, each with its `expectedIndent`.
 * Rejects duplicate blockIds and out-of-range/non-integer indents without spoiling the solution.
 */
export function evaluateParsonsSubmission(
  blocks: readonly ParsonsBlock[],
  submission: readonly ParsonsSubmissionItem[],
  maxIndent = 16,
): ParsonsEvaluationResult {
  const safeMaxIndent =
    Number.isFinite(maxIndent) && maxIndent >= 0 ? Math.trunc(maxIndent) : 16;

  // Defensively deduplicate blocks by ID (first occurrence wins).
  const blockById = new Map<string, ParsonsBlock>();
  const expectedBlocks: ParsonsBlock[] = [];
  for (const block of blocks) {
    if (blockById.has(block.id)) {
      continue;
    }
    blockById.set(block.id, block);
    if (block.isDistractor !== true) {
      expectedBlocks.push(block);
    }
  }

  const expectedCount = expectedBlocks.length;
  const submittedCount = submission.length;

  if (submittedCount === 0) {
    return {
      solved: expectedCount === 0,
      expectedCount,
      submittedCount: 0,
      correctCount: 0,
      missingCount: expectedCount,
      distractorCount: 0,
      duplicateCount: 0,
      lineFeedback: [],
      summaryDe:
        expectedCount === 0
          ? "Keine Zeilen erforderlich."
          : `Noch keine Zeilen eingeordnet (${expectedCount} Zeilen erwartet).`,
    };
  }

  const seenSubmissionIds = new Set<string>();
  const submittedNonDistractorIds = new Set<string>();
  const lineFeedback: ParsonsLineFeedback[] = [];
  let correctCount = 0;
  let distractorCount = 0;
  let duplicateCount = 0;

  // Track position among unique non-distractor items.
  let nonDistractorIdx = 0;

  for (let index = 0; index < submission.length; index++) {
    const item = submission[index]!;
    if (seenSubmissionIds.has(item.blockId)) {
      duplicateCount++;
      lineFeedback.push({
        blockId: item.blockId,
        index,
        status: "duplicate",
        messageDe: "Doppelte Zeile: Dieser Baustein wurde bereits verwendet.",
      });
      continue;
    }
    seenSubmissionIds.add(item.blockId);

    const block = blockById.get(item.blockId);

    if (block === undefined || block.isDistractor === true) {
      distractorCount++;
      lineFeedback.push({
        blockId: item.blockId,
        index,
        status: "distractor",
        messageDe: "Ablenker-Zeile: Diese Zeile wird für die Lösung nicht benötigt.",
      });
      continue;
    }

    submittedNonDistractorIds.add(block.id);
    const expectedAtPos = expectedBlocks[nonDistractorIdx];
    nonDistractorIdx++;

    const isValidIndent =
      Number.isInteger(item.indent) &&
      item.indent >= 0 &&
      item.indent <= safeMaxIndent;

    if (
      expectedAtPos !== undefined &&
      (expectedAtPos.id === block.id || expectedAtPos.code === block.code)
    ) {
      if (isValidIndent && item.indent === expectedAtPos.expectedIndent) {
        correctCount++;
        lineFeedback.push({
          blockId: block.id,
          index,
          status: "correct",
          messageDe: "Position und Einrückung stimmen.",
        });
      } else {
        lineFeedback.push({
          blockId: block.id,
          index,
          status: "wrong_indent",
          messageDe: "Position stimmt, aber die Einrückung passt noch nicht.",
        });
      }
    } else {
      lineFeedback.push({
        blockId: block.id,
        index,
        status: "wrong_position",
        messageDe: "Diese Zeile gehört an eine andere Stelle im Ablauf.",
      });
    }
  }

  let missingCount = 0;
  for (const expected of expectedBlocks) {
    if (!submittedNonDistractorIds.has(expected.id)) {
      missingCount++;
    }
  }

  const solved =
    duplicateCount === 0 &&
    distractorCount === 0 &&
    missingCount === 0 &&
    correctCount === expectedCount &&
    submittedCount === expectedCount;

  let summaryDe: string;
  if (solved) {
    summaryDe = `Gelöst! Alle ${expectedCount} Zeilen sind korrekt geordnet und eingerückt.`;
  } else if (duplicateCount > 0) {
    summaryDe = `${correctCount} von ${expectedCount} Zeilen korrekt · ${duplicateCount} doppelte Zeile(n) entfernen.`;
  } else if (distractorCount > 0) {
    summaryDe = `${correctCount} von ${expectedCount} Zeilen korrekt · ${distractorCount} Ablenker-Zeile(n) entfernen.`;
  } else if (missingCount > 0) {
    summaryDe = `${correctCount} von ${expectedCount} Zeilen korrekt · ${missingCount} Zeile(n) fehlen noch.`;
  } else {
    summaryDe = `${correctCount} von ${expectedCount} Zeilen korrekt — prüfe Position und Einrückung der markierten Zeilen.`;
  }

  return {
    solved,
    expectedCount,
    submittedCount,
    correctCount,
    missingCount,
    distractorCount,
    duplicateCount,
    lineFeedback,
    summaryDe,
  };
}

/**
 * Formats a solved or in-progress Parsons submission into indented source code.
 * Clamps indentation to finite integer bounds `[0, maxIndent]` so `repeat()` never throws.
 */
export function formatParsonsSubmissionCode(
  blocks: readonly ParsonsBlock[],
  submission: readonly ParsonsSubmissionItem[],
  spacesPerIndent = 4,
  maxIndent = 16,
): string {
  const byId = new Map<string, ParsonsBlock>();
  for (const b of blocks) {
    if (!byId.has(b.id)) {
      byId.set(b.id, b);
    }
  }
  const safeSpaces = Number.isFinite(spacesPerIndent)
    ? Math.max(1, Math.min(8, Math.trunc(spacesPerIndent)))
    : 4;
  const safeMaxIndent = Number.isFinite(maxIndent)
    ? Math.max(0, Math.min(32, Math.trunc(maxIndent)))
    : 16;
  const unit = " ".repeat(safeSpaces);

  return submission
    .map((item) => {
      const block = byId.get(item.blockId);
      if (block === undefined) {
        return "";
      }
      const safeIndent = Number.isFinite(item.indent)
        ? Math.max(0, Math.min(safeMaxIndent, Math.trunc(item.indent)))
        : 0;
      return `${unit.repeat(safeIndent)}${block.code}`;
    })
    .filter((line) => line.length > 0)
    .join("\n");
}

export interface ParsonsWidgetProps {
  readonly titleDe?: string;
  readonly blocks: readonly ParsonsBlock[];
  readonly initialOrder?: readonly string[];
  readonly maxIndent?: number;
  readonly onSolved?: (code: string) => void;
  readonly onOpenInEditor?: (code: string) => void;
}

interface ActiveDragState {
  readonly pointerId: number;
  readonly blockId: string;
  readonly targetIndex: number;
  readonly startClientX: number;
  readonly startIndent: number;
  readonly previewIndent: number;
  readonly stepPx: number;
}

const FEEDBACK_STYLES: Readonly<
  Record<
    ParsonsLineStatus,
    { readonly border: string; readonly bg: string; readonly badge: string; readonly icon: string }
  >
> = {
  correct: {
    border: "var(--oide-success, #0f766e)",
    bg: "var(--oide-success-soft, #ecfdf5)",
    badge: "var(--oide-success, #0f766e)",
    icon: "✓",
  },
  wrong_indent: {
    border: "var(--oide-warning, #b45309)",
    bg: "var(--oide-warning-soft, #fffbeb)",
    badge: "var(--oide-warning, #b45309)",
    icon: "↔",
  },
  wrong_position: {
    border: "var(--oide-info, #0284c7)",
    bg: "var(--oide-accent-soft, #ebf2fe)",
    badge: "var(--oide-info, #0284c7)",
    icon: "↕",
  },
  distractor: {
    border: "var(--oide-danger, #c8322b)",
    bg: "var(--oide-danger-soft, #fef2f2)",
    badge: "var(--oide-danger, #c8322b)",
    icon: "✕",
  },
  duplicate: {
    border: "var(--oide-danger, #c8322b)",
    bg: "var(--oide-danger-soft, #fef2f2)",
    badge: "var(--oide-danger, #c8322b)",
    icon: "!",
  },
};

const SR_ONLY_STYLE = {
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: 0,
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

export function ParsonsWidget({
  titleDe = "Zeilen ordnen (2D-Parsons)",
  blocks,
  initialOrder,
  maxIndent = 4,
  onSolved,
  onOpenInEditor,
}: ParsonsWidgetProps) {
  const safeMaxIndent =
    Number.isFinite(maxIndent) && maxIndent >= 0 ? Math.trunc(maxIndent) : 4;

  const uniqueBlocks = useMemo(() => {
    const seen = new Set<string>();
    const out: ParsonsBlock[] = [];
    for (const b of blocks) {
      if (!seen.has(b.id)) {
        seen.add(b.id);
        out.push(b);
      }
    }
    return out;
  }, [blocks]);

  const blockById = useMemo(
    () => new Map(uniqueBlocks.map((b) => [b.id, b] as const)),
    [uniqueBlocks],
  );

  const initialSubmission = useMemo<ParsonsSubmissionItem[]>(() => {
    if (initialOrder !== undefined && initialOrder.length > 0) {
      const seen = new Set<string>();
      const out: ParsonsSubmissionItem[] = [];
      for (const id of initialOrder) {
        if (!seen.has(id) && blockById.has(id)) {
          seen.add(id);
          out.push({ blockId: id, indent: 0 });
        }
      }
      return out;
    }
    return uniqueBlocks.map((b) => ({ blockId: b.id, indent: 0 }));
  }, [blockById, uniqueBlocks, initialOrder]);

  const initialExcluded = useMemo<readonly string[]>(() => {
    const active = new Set(initialSubmission.map((item) => item.blockId));
    return uniqueBlocks.filter((b) => !active.has(b.id)).map((b) => b.id);
  }, [initialSubmission, uniqueBlocks]);

  const puzzleSignature = useMemo(() => {
    const blockIds = uniqueBlocks.map((b) => b.id).join("\0");
    const orderIds = initialOrder?.join("\0") ?? "";
    return `${blockIds}|${orderIds}`;
  }, [uniqueBlocks, initialOrder]);

  const [submission, setSubmission] =
    useState<readonly ParsonsSubmissionItem[]>(initialSubmission);
  const [excludedIds, setExcludedIds] = useState<readonly string[]>(initialExcluded);
  const [checked, setChecked] = useState<boolean>(false);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [keyboardGrabbedId, setKeyboardGrabbedId] = useState<string | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");

  const activeDragRef = useRef<ActiveDragState | null>(null);
  const submissionRef = useRef<readonly ParsonsSubmissionItem[]>(submission);
  submissionRef.current = submission;
  const listRef = useRef<HTMLOListElement | null>(null);
  const itemElementsRef = useRef<Map<string, HTMLLIElement>>(new Map());
  const prevSignatureRef = useRef<string>(puzzleSignature);

  useEffect(() => {
    if (prevSignatureRef.current === puzzleSignature) {
      return;
    }
    prevSignatureRef.current = puzzleSignature;
    activeDragRef.current = null;
    setActiveDrag(null);
    setSubmission(initialSubmission);
    setExcludedIds(initialExcluded);
    setChecked(false);
    setSelectedBlockId(null);
    setKeyboardGrabbedId(null);
    setLiveAnnouncement("");
  }, [puzzleSignature, initialSubmission, initialExcluded]);

  const evaluation = useMemo(
    () => evaluateParsonsSubmission(uniqueBlocks, submission, safeMaxIndent),
    [uniqueBlocks, submission, safeMaxIndent],
  );

  const announce = useCallback((message: string) => {
    setLiveAnnouncement(message);
  }, []);

  const selectRow = useCallback((blockId: string | null) => {
    setSelectedBlockId(blockId);
    setKeyboardGrabbedId((prev) => (prev === blockId ? prev : null));
  }, []);

  const moveItem = useCallback(
    (fromIndex: number, toIndex: number) => {
      const next = reorderParsonsItem(submission, fromIndex, toIndex);
      if (next === submission) {
        return;
      }
      const clampedTo = Math.max(0, Math.min(submission.length - 1, Math.trunc(toIndex)));
      setSubmission(next);
      setChecked(false);
      announce(`Zeile auf Position ${clampedTo + 1} von ${next.length} verschoben.`);
    },
    [announce, submission],
  );

  const adjustIndentAt = useCallback(
    (index: number, delta: number) => {
      const next = adjustParsonsIndent(submission, index, delta, safeMaxIndent);
      if (next === submission) {
        return;
      }
      const updatedIndent = next[index]?.indent ?? 0;
      setSubmission(next);
      setChecked(false);
      announce(`Zeile ${index + 1} auf Einrückungsstufe ${updatedIndent} gesetzt.`);
    },
    [announce, safeMaxIndent, submission],
  );

  const excludeItem = useCallback(
    (index: number) => {
      const item = submission[index];
      if (item === undefined) {
        return;
      }
      setSubmission(submission.filter((_, i) => i !== index));
      setExcludedIds((prev) => [...prev, item.blockId]);
      setChecked(false);
      if (selectedBlockId === item.blockId) {
        setSelectedBlockId(null);
      }
      setKeyboardGrabbedId(null);
      if (activeDragRef.current?.blockId === item.blockId) {
        activeDragRef.current = null;
        setActiveDrag(null);
      }
      announce(`Zeile ${index + 1} aussortiert.`);
    },
    [announce, selectedBlockId, submission],
  );

  const includeFromPool = useCallback(
    (blockId: string) => {
      setExcludedIds((prev) => prev.filter((id) => id !== blockId));
      setSubmission((prev) => [...prev, { blockId, indent: 0 }]);
      selectRow(blockId);
      setChecked(false);
      announce("Zeile wieder zur Lösung hinzugefügt.");
    },
    [announce, selectRow],
  );

  const releaseDragCapture = useCallback(
    (target: HTMLElement | null, pointerId: number) => {
      if (target !== null && typeof target.hasPointerCapture === "function") {
        try {
          if (target.hasPointerCapture(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        } catch {
          // Pointer capture may already have been released by the browser.
        }
      }
    },
    [],
  );

  const cancelPointerDrag = useCallback(
    (target: HTMLElement | null, pointerId: number) => {
      const drag = activeDragRef.current;
      if (drag === null || drag.pointerId !== pointerId) {
        return;
      }
      activeDragRef.current = null;
      releaseDragCapture(target, pointerId);
      setActiveDrag(null);
    },
    [releaseDragCapture],
  );

  const finishPointerDrag = useCallback(
    (target: HTMLElement | null, pointerId: number) => {
      const drag = activeDragRef.current;
      if (drag === null || drag.pointerId !== pointerId) {
        return;
      }
      activeDragRef.current = null;
      releaseDragCapture(target, pointerId);
      setActiveDrag(null);

      const currentSubmission = submissionRef.current;
      const currentIndex = currentSubmission.findIndex(
        (entry) => entry.blockId === drag.blockId,
      );
      if (currentIndex === -1) {
        return;
      }

      const currentItem = currentSubmission[currentIndex]!;
      const clampedTargetIndex = Math.max(
        0,
        Math.min(currentSubmission.length - 1, drag.targetIndex),
      );

      let next = currentSubmission;
      const moved = clampedTargetIndex !== currentIndex;
      const indented = drag.previewIndent !== currentItem.indent;

      if (moved) {
        next = reorderParsonsItem(next, currentIndex, clampedTargetIndex);
      }
      if (indented) {
        const finalIndex = moved ? clampedTargetIndex : currentIndex;
        const delta = drag.previewIndent - currentItem.indent;
        next = adjustParsonsIndent(next, finalIndex, delta, safeMaxIndent);
      }

      if (next !== currentSubmission) {
        setSubmission(next);
        setChecked(false);
        const finalPos = (moved ? clampedTargetIndex : currentIndex) + 1;
        if (moved && indented) {
          announce(
            `Zeile auf Position ${finalPos} und Einrückungsstufe ${drag.previewIndent} abgelegt.`,
          );
        } else if (moved) {
          announce(`Zeile auf Position ${finalPos} von ${next.length} verschoben.`);
        } else {
          announce(
            `Zeile ${finalPos} auf Einrückungsstufe ${drag.previewIndent} gesetzt.`,
          );
        }
      }
    },
    [announce, releaseDragCapture, safeMaxIndent],
  );

  const handleGripPointerDown = useCallback(
    (event: PointerEvent, blockId: string, index: number, currentIndent: number) => {
      if (activeDragRef.current !== null || !event.isPrimary) {
        return;
      }
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      const handleEl = event.currentTarget as HTMLElement | null;
      if (handleEl === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      if (typeof handleEl.setPointerCapture === "function") {
        try {
          handleEl.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events in tests may not support capture.
        }
      }

      const listWidth = listRef.current?.getBoundingClientRect().width ?? 0;
      const stepPx = computeIndentStepPx(listWidth);

      const nextDrag: ActiveDragState = {
        pointerId: event.pointerId,
        blockId,
        targetIndex: index,
        startClientX: event.clientX,
        startIndent: currentIndent,
        previewIndent: currentIndent,
        stepPx,
      };
      activeDragRef.current = nextDrag;
      selectRow(blockId);
      setKeyboardGrabbedId(null);
      setActiveDrag(nextDrag);
    },
    [selectRow],
  );

  const handleGripPointerMove = useCallback(
    (event: PointerEvent) => {
      const drag = activeDragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) {
        return;
      }
      const currentSubmission = submissionRef.current;
      const currentIndex = currentSubmission.findIndex(
        (entry) => entry.blockId === drag.blockId,
      );
      if (currentIndex === -1) {
        cancelPointerDrag(event.currentTarget as HTMLElement | null, event.pointerId);
        return;
      }

      const itemRects: ParsonsItemRect[] = currentSubmission.map((entry) => {
        const el = itemElementsRef.current.get(entry.blockId);
        if (el === undefined) {
          return { top: 0, height: 44 };
        }
        const rect = el.getBoundingClientRect();
        return { top: rect.top, height: rect.height };
      });

      const listWidth = listRef.current?.getBoundingClientRect().width ?? 0;
      const stepPx = listWidth > 0 ? computeIndentStepPx(listWidth) : drag.stepPx;

      const nextTargetIndex = computeTargetIndexFromPointerY(
        itemRects,
        event.clientY,
        currentIndex,
      );
      const nextPreviewIndent = computeIndentFromDeltaX(
        drag.startIndent,
        event.clientX - drag.startClientX,
        stepPx,
        safeMaxIndent,
      );
      if (
        nextTargetIndex === drag.targetIndex &&
        nextPreviewIndent === drag.previewIndent &&
        stepPx === drag.stepPx
      ) {
        return;
      }
      const updated: ActiveDragState = {
        ...drag,
        targetIndex: nextTargetIndex,
        previewIndent: nextPreviewIndent,
        stepPx,
      };
      activeDragRef.current = updated;
      setActiveDrag(updated);
    },
    [cancelPointerDrag, safeMaxIndent],
  );

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent, blockId: string, index: number) => {
      // Do not hijack keyboard interactions inside child buttons.
      const targetEl = event.target as HTMLElement | null;
      if (targetEl !== null && targetEl.tagName === "BUTTON") {
        return;
      }

      const isGrabbed = keyboardGrabbedId === blockId;

      if (event.key === "Escape" && isGrabbed) {
        event.preventDefault();
        setKeyboardGrabbedId(null);
        announce(`Zeile ${index + 1} abgelegt.`);
        return;
      }

      if ((event.key === " " || event.key === "Enter") && !event.altKey) {
        event.preventDefault();
        setSelectedBlockId(blockId);
        if (isGrabbed) {
          setKeyboardGrabbedId(null);
          announce(`Zeile ${index + 1} abgelegt.`);
        } else {
          setKeyboardGrabbedId(blockId);
          announce(
            `Zeile ${index + 1} aufgenommen. Mit Pfeiltasten verschieben oder einrücken, mit Leertaste ablegen.`,
          );
        }
        return;
      }

      if (event.altKey || isGrabbed) {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          moveItem(index, index - 1);
          return;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          moveItem(index, index + 1);
          return;
        }
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          adjustIndentAt(index, -1);
          return;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          adjustIndentAt(index, 1);
          return;
        }
      }

      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        excludeItem(index);
      }
    },
    [adjustIndentAt, announce, excludeItem, keyboardGrabbedId, moveItem],
  );

  const handleCheck = () => {
    setChecked(true);
    if (evaluation.solved && onSolved !== undefined) {
      onSolved(formatParsonsSubmissionCode(uniqueBlocks, submission, 4, safeMaxIndent));
    }
  };

  const handleReset = () => {
    activeDragRef.current = null;
    setActiveDrag(null);
    setSubmission(initialSubmission);
    setExcludedIds(initialExcluded);
    setChecked(false);
    setSelectedBlockId(null);
    setKeyboardGrabbedId(null);
    announce("Parsons-Aufgabe zurückgesetzt.");
  };

  return (
    <section
      aria-label={titleDe}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "12px",
        border: "1px solid var(--oide-border, #cbd5e1)",
        borderRadius: "var(--oide-radius-sm, 8px)",
        background: "var(--oide-surface, #ffffff)",
        color: "var(--oide-fg, #111827)",
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <h3 style={{ margin: 0, fontSize: "1rem", minWidth: 0 }}>{titleDe}</h3>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            style={{
              minHeight: "var(--oide-touch-min, 38px)",
              minWidth: "var(--oide-touch-min, 38px)",
            }}
            onClick={handleCheck}
          >
            ✓ Prüfen
          </button>
          <button
            type="button"
            class="oide-btn"
            style={{
              minHeight: "var(--oide-touch-min, 38px)",
              minWidth: "var(--oide-touch-min, 38px)",
            }}
            onClick={handleReset}
          >
            ↺ Zurücksetzen
          </button>
          {checked && evaluation.solved && onOpenInEditor !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              style={{ minHeight: "var(--oide-touch-min, 38px)" }}
              onClick={() =>
                onOpenInEditor(
                  formatParsonsSubmissionCode(uniqueBlocks, submission, 4, safeMaxIndent),
                )
              }
            >
              In Editor übernehmen
            </button>
          ) : null}
        </div>
      </div>

      <p
        style={{
          margin: 0,
          fontSize: "0.8rem",
          color: "var(--oide-fg-muted, #5b6472)",
          lineHeight: 1.4,
        }}
      >
        Am Griff (⋮⋮) ziehen zum Ordnen &amp; Einrücken · Zeile antippen für Tasten
        (Alt + Pfeiltasten)
      </p>

      <div role="status" aria-live="polite" aria-atomic="true" style={SR_ONLY_STYLE}>
        {liveAnnouncement}
      </div>

      {checked ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            padding: "10px 12px",
            borderRadius: "6px",
            border: `1.5px solid ${
              evaluation.solved
                ? "var(--oide-success, #0f766e)"
                : "var(--oide-warning, #b45309)"
            }`,
            background: evaluation.solved
              ? "var(--oide-success-soft, #ecfdf5)"
              : "var(--oide-warning-soft, #fffbeb)",
            color: "var(--oide-fg, #111827)",
            fontWeight: 600,
          }}
        >
          {evaluation.solved ? "✓ " : "● "}
          {evaluation.summaryDe}
        </div>
      ) : null}

      <div style={{ width: "100%", containerType: "inline-size", minWidth: 0 }}>
        <ol
          ref={listRef}
          aria-label="Aktuelle Lösungsreihenfolge"
          style={{
            listStyle: "none",
            padding: 0,
            margin: 0,
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            minWidth: 0,
          }}
        >
          {submission.map((item, index) => {
            const block = blockById.get(item.blockId);
            if (block === undefined) {
              return null;
            }
            const fb = checked ? evaluation.lineFeedback[index] : undefined;
            const styleDef = fb !== undefined ? FEEDBACK_STYLES[fb.status] : null;
            const isSelected = selectedBlockId === item.blockId;
            const isGrabbed = keyboardGrabbedId === item.blockId;
            const isDraggingThis = activeDrag?.blockId === item.blockId;
            const displayIndent = isDraggingThis ? activeDrag.previewIndent : item.indent;

            const dragStartIndex =
              activeDrag !== null
                ? submission.findIndex((entry) => entry.blockId === activeDrag.blockId)
                : -1;
            const showDropBefore =
              activeDrag !== null &&
              dragStartIndex !== -1 &&
              activeDrag.targetIndex === index &&
              activeDrag.targetIndex < dragStartIndex;
            const showDropAfter =
              activeDrag !== null &&
              dragStartIndex !== -1 &&
              activeDrag.targetIndex === index &&
              activeDrag.targetIndex > dragStartIndex;

            const borderColor = isDraggingThis || isGrabbed
              ? "var(--oide-accent, #1d63dc)"
              : styleDef !== null
                ? styleDef.border
                : isSelected
                  ? "var(--oide-accent, #1d63dc)"
                  : "var(--oide-border, #cbd5e1)";

            const backgroundColor =
              styleDef !== null
                ? styleDef.bg
                : isSelected || isDraggingThis
                  ? "var(--oide-surface-raised, #f7f8fa)"
                  : "var(--oide-surface, #ffffff)";

            const marginLeftExpr =
              displayIndent > 0
                ? `min(calc(${displayIndent} * clamp(14px, 4cqi, 24px)), 45%)`
                : "0px";

            return (
              <li
                key={item.blockId}
                ref={(el) => {
                  if (el !== null) {
                    itemElementsRef.current.set(item.blockId, el);
                  } else {
                    itemElementsRef.current.delete(item.blockId);
                  }
                }}
                data-parsons-block-id={item.blockId}
                data-dragging={isDraggingThis ? "true" : "false"}
                data-selected={isSelected ? "true" : "false"}
                style={{
                  position: "relative",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  minWidth: 0,
                }}
              >
                {showDropBefore ? (
                  <div
                    aria-hidden="true"
                    style={{
                      height: "3px",
                      borderRadius: "2px",
                      background: "var(--oide-accent, #1d63dc)",
                      marginBottom: "2px",
                    }}
                  />
                ) : null}

                <div
                  role="group"
                  tabIndex={0}
                  aria-label={`Zeile ${index + 1}, Einrückung ${displayIndent}: ${block.code}`}
                  onClick={() => selectRow(item.blockId)}
                  onFocus={() => selectRow(item.blockId)}
                  onKeyDown={(e) => handleRowKeyDown(e, item.blockId, index)}
                  style={{
                    marginLeft: marginLeftExpr,
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    padding: "6px 8px",
                    borderRadius: "6px",
                    border: `1.5px solid ${borderColor}`,
                    borderLeft:
                      displayIndent > 0
                        ? `3px solid ${styleDef !== null ? styleDef.border : "var(--oide-accent, #1d63dc)"}`
                        : `1.5px solid ${borderColor}`,
                    background: backgroundColor,
                    boxShadow: isDraggingThis
                      ? "var(--oide-shadow-md, 0 8px 24px rgba(15, 23, 42, 0.12))"
                      : "none",
                    opacity: isDraggingThis ? 0.92 : 1,
                    zIndex: isDraggingThis ? 5 : "auto",
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "6px",
                      minWidth: 0,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      title="Ziehen: hoch/runter zum Ordnen, links/rechts zum Einrücken"
                      onPointerDown={(e) =>
                        handleGripPointerDown(e, item.blockId, index, item.indent)
                      }
                      onPointerMove={handleGripPointerMove}
                      onPointerUp={(e) =>
                        finishPointerDrag(
                          e.currentTarget as HTMLElement | null,
                          e.pointerId,
                        )
                      }
                      onPointerCancel={(e) =>
                        cancelPointerDrag(
                          e.currentTarget as HTMLElement | null,
                          e.pointerId,
                        )
                      }
                      onLostPointerCapture={(e) =>
                        cancelPointerDrag(
                          e.currentTarget as HTMLElement | null,
                          e.pointerId,
                        )
                      }
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        minWidth: "var(--oide-touch-min, 36px)",
                        minHeight: "var(--oide-touch-min, 36px)",
                        borderRadius: "4px",
                        color: isDraggingThis
                          ? "var(--oide-accent, #1d63dc)"
                          : "var(--oide-fg-muted, #5b6472)",
                        cursor: isDraggingThis ? "grabbing" : "grab",
                        touchAction: "none",
                        userSelect: "none",
                        fontSize: "1rem",
                        letterSpacing: "-2px",
                      }}
                    >
                      ⋮⋮
                    </span>

                    <code
                      class="oide-code"
                      style={{
                        flex: "1 1 auto",
                        minWidth: 0,
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                        wordBreak: "break-word",
                        lineHeight: 1.45,
                        padding: "6px 2px",
                        fontSize: "var(--oide-code-size, 0.9rem)",
                        color: "var(--oide-fg, #111827)",
                      }}
                    >
                      {block.code}
                    </code>

                    {fb !== undefined && styleDef !== null ? (
                      <span
                        title={fb.messageDe}
                        aria-label={fb.messageDe}
                        style={{
                          color: styleDef.badge,
                          fontWeight: 700,
                          fontSize: "0.95rem",
                          padding: "6px 4px",
                          flexShrink: 0,
                        }}
                      >
                        {styleDef.icon}
                      </span>
                    ) : null}

                    <button
                      type="button"
                      class="oide-btn"
                      aria-label={`Zeile ${index + 1} als nicht benötigt ausblenden`}
                      title="Zeile aussortieren"
                      style={{
                        flexShrink: 0,
                        minWidth: "var(--oide-touch-min, 36px)",
                        minHeight: "var(--oide-touch-min, 36px)",
                        padding: "0 6px",
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        excludeItem(index);
                      }}
                    >
                      ✕
                    </button>
                  </div>

                  {isSelected ? (
                    <div
                      role="toolbar"
                      aria-label={`Position und Einrückung für Zeile ${index + 1}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "6px",
                        paddingTop: "6px",
                        borderTop: "1px solid var(--oide-border, #e5e7eb)",
                      }}
                    >
                      <button
                        type="button"
                        class="oide-btn"
                        aria-label={`Zeile ${index + 1} nach oben`}
                        disabled={index === 0}
                        style={{
                          minWidth: "var(--oide-touch-min, 38px)",
                          minHeight: "var(--oide-touch-min, 38px)",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveItem(index, index - 1);
                        }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        class="oide-btn"
                        aria-label={`Zeile ${index + 1} nach unten`}
                        disabled={index === submission.length - 1}
                        style={{
                          minWidth: "var(--oide-touch-min, 38px)",
                          minHeight: "var(--oide-touch-min, 38px)",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveItem(index, index + 1);
                        }}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        class="oide-btn"
                        aria-label={`Einrückung von Zeile ${index + 1} verringern`}
                        disabled={item.indent <= 0}
                        style={{
                          minWidth: "var(--oide-touch-min, 38px)",
                          minHeight: "var(--oide-touch-min, 38px)",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          adjustIndentAt(index, -1);
                        }}
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        class="oide-btn"
                        aria-label={`Einrückung von Zeile ${index + 1} erhöhen`}
                        disabled={item.indent >= safeMaxIndent}
                        style={{
                          minWidth: "var(--oide-touch-min, 38px)",
                          minHeight: "var(--oide-touch-min, 38px)",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          adjustIndentAt(index, 1);
                        }}
                      >
                        →
                      </button>
                      <span
                        style={{
                          marginLeft: "auto",
                          fontSize: "0.78rem",
                          color: "var(--oide-fg-muted, #5b6472)",
                        }}
                      >
                        {isGrabbed
                          ? "Aufgenommen · Pfeiltasten"
                          : `Stufe ${displayIndent}/${safeMaxIndent}`}
                      </span>
                    </div>
                  ) : null}
                </div>

                {showDropAfter ? (
                  <div
                    aria-hidden="true"
                    style={{
                      height: "3px",
                      borderRadius: "2px",
                      background: "var(--oide-accent, #1d63dc)",
                      marginTop: "2px",
                    }}
                  />
                ) : null}
              </li>
            );
          })}
          {submission.length === 0 ? (
            <li
              style={{
                fontSize: "0.9rem",
                color: "var(--oide-fg-muted, #5b6472)",
              }}
            >
              Keine Zeilen in der Lösung — füge unten Zeilen hinzu.
            </li>
          ) : null}
        </ol>
      </div>

      {excludedIds.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px", minWidth: 0 }}>
          <strong style={{ fontSize: "0.85rem", color: "var(--oide-fg-muted, #5b6472)" }}>
            Aussortierte / ungenutzte Zeilen ({excludedIds.length})
          </strong>
          <ul
            style={{
              listStyle: "none",
              padding: 0,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: "6px",
              minWidth: 0,
            }}
          >
            {excludedIds.map((blockId) => {
              const block = blockById.get(blockId);
              if (block === undefined) {
                return null;
              }
              return (
                <li
                  key={blockId}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "6px 8px",
                    borderRadius: "6px",
                    border: "1px dashed var(--oide-border-strong, #cbd5e1)",
                    background: "var(--oide-surface-subtle, #f1f3f6)",
                    minWidth: 0,
                  }}
                >
                  <code
                    class="oide-code"
                    style={{
                      flex: "1 1 auto",
                      minWidth: 0,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                      wordBreak: "break-word",
                      fontSize: "0.85rem",
                      color: "var(--oide-fg, #111827)",
                    }}
                  >
                    {block.code}
                  </code>
                  <button
                    type="button"
                    class="oide-btn"
                    style={{
                      flexShrink: 0,
                      minHeight: "var(--oide-touch-min, 38px)",
                      minWidth: "var(--oide-touch-min, 38px)",
                    }}
                    onClick={() => includeFromPool(blockId)}
                  >
                    + Hinzufügen
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
