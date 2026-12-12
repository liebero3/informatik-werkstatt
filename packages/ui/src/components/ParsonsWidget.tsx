import { useMemo, useState } from "preact/hooks";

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

    if (expectedAtPos !== undefined && expectedAtPos.id === block.id) {
      if (isValidIndent && item.indent === block.expectedIndent) {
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

const FEEDBACK_STYLES: Readonly<
  Record<
    ParsonsLineStatus,
    { readonly border: string; readonly bg: string; readonly badge: string; readonly icon: string }
  >
> = {
  correct: {
    border: "#009E73",
    bg: "#ECFDF5",
    badge: "#009E73",
    icon: "✓",
  },
  wrong_indent: {
    border: "#E69F00",
    bg: "#FFFBEB",
    badge: "#B45309",
    icon: "↔",
  },
  wrong_position: {
    border: "#0072B2",
    bg: "#EFF6FF",
    badge: "#0072B2",
    icon: "↕",
  },
  distractor: {
    border: "#D55E00",
    bg: "#FEF2F2",
    badge: "#D55E00",
    icon: "✕",
  },
  duplicate: {
    border: "#D55E00",
    bg: "#FEF2F2",
    badge: "#D55E00",
    icon: "!",
  },
};

export function ParsonsWidget({
  titleDe = "Zeilen ordnen (2D-Parsons)",
  blocks,
  initialOrder,
  maxIndent = 4,
  onSolved,
  onOpenInEditor,
}: ParsonsWidgetProps) {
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

  const [submission, setSubmission] =
    useState<readonly ParsonsSubmissionItem[]>(initialSubmission);
  const [excludedIds, setExcludedIds] = useState<readonly string[]>(() => {
    const active = new Set(initialSubmission.map((item) => item.blockId));
    return uniqueBlocks.filter((b) => !active.has(b.id)).map((b) => b.id);
  });
  const [checked, setChecked] = useState<boolean>(false);

  const evaluation = useMemo(
    () => evaluateParsonsSubmission(uniqueBlocks, submission, maxIndent),
    [uniqueBlocks, submission, maxIndent],
  );

  const moveItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= submission.length) {
      return;
    }
    const next = [...submission];
    const tmp = next[index]!;
    next[index] = next[target]!;
    next[target] = tmp;
    setSubmission(next);
    setChecked(false);
  };

  const adjustIndent = (index: number, delta: -1 | 1) => {
    const current = submission[index];
    if (current === undefined) {
      return;
    }
    const nextIndent = Math.max(0, Math.min(maxIndent, current.indent + delta));
    if (nextIndent === current.indent) {
      return;
    }
    const next = submission.map((item, i) =>
      i === index ? { ...item, indent: nextIndent } : item,
    );
    setSubmission(next);
    setChecked(false);
  };

  const excludeItem = (index: number) => {
    const item = submission[index];
    if (item === undefined) {
      return;
    }
    setSubmission(submission.filter((_, i) => i !== index));
    setExcludedIds([...excludedIds, item.blockId]);
    setChecked(false);
  };

  const includeFromPool = (blockId: string) => {
    setExcludedIds(excludedIds.filter((id) => id !== blockId));
    setSubmission([...submission, { blockId, indent: 0 }]);
    setChecked(false);
  };

  const handleCheck = () => {
    setChecked(true);
    if (evaluation.solved && onSolved !== undefined) {
      onSolved(formatParsonsSubmissionCode(uniqueBlocks, submission, 4, maxIndent));
    }
  };

  const handleReset = () => {
    setSubmission(initialSubmission);
    const active = new Set(initialSubmission.map((item) => item.blockId));
    setExcludedIds(uniqueBlocks.filter((b) => !active.has(b.id)).map((b) => b.id));
    setChecked(false);
  };

  return (
    <section
      aria-label={titleDe}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "12px",
        border: "1px solid var(--oide-border, #cbd5e1)",
        borderRadius: "8px",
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
        <h3 style={{ margin: 0, fontSize: "1rem" }}>{titleDe}</h3>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            style={{ minHeight: "44px", minWidth: "44px" }}
            onClick={handleCheck}
          >
            ✓ Prüfen
          </button>
          <button
            type="button"
            class="oide-btn"
            style={{ minHeight: "44px", minWidth: "44px" }}
            onClick={handleReset}
          >
            ↺ Zurücksetzen
          </button>
          {checked && evaluation.solved && onOpenInEditor !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              style={{ minHeight: "44px" }}
              onClick={() =>
                onOpenInEditor(
                  formatParsonsSubmissionCode(uniqueBlocks, submission, 4, maxIndent),
                )
              }
            >
              In Editor übernehmen
            </button>
          ) : null}
        </div>
      </div>

      {checked ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            padding: "10px 12px",
            borderRadius: "6px",
            border: `1.5px solid ${evaluation.solved ? "#009E73" : "#E69F00"}`,
            background: evaluation.solved ? "#ECFDF5" : "#FFFBEB",
            color: "#111827",
            fontWeight: 600,
          }}
        >
          {evaluation.solved ? "✓ " : "● "}
          {evaluation.summaryDe}
        </div>
      ) : null}

      <ol
        aria-label="Aktuelle Lösungsreihenfolge"
        style={{
          listStyle: "none",
          padding: 0,
          margin: 0,
          display: "flex",
          flexDirection: "column",
          gap: "6px",
        }}
      >
        {submission.map((item, index) => {
          const block = blockById.get(item.blockId);
          if (block === undefined) {
            return null;
          }
          const fb = checked ? evaluation.lineFeedback[index] : undefined;
          const styleDef = fb !== undefined ? FEEDBACK_STYLES[fb.status] : null;
          return (
            <li
              key={item.blockId}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "6px 8px",
                paddingLeft: `${8 + item.indent * 24}px`,
                borderRadius: "6px",
                border: `1.5px solid ${styleDef !== null ? styleDef.border : "var(--oide-border, #cbd5e1)"}`,
                background: styleDef !== null ? styleDef.bg : "var(--oide-surface, #ffffff)",
              }}
            >
              <code
                class="oide-code"
                style={{
                  flex: "1 1 auto",
                  whiteSpace: "pre",
                  overflowX: "auto",
                  fontSize: "0.9rem",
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
                    padding: "0 4px",
                  }}
                >
                  {styleDef.icon}
                </span>
              ) : null}

              <div style={{ display: "flex", gap: "4px", flexShrink: 0 }}>
                <button
                  type="button"
                  class="oide-btn"
                  aria-label={`Zeile ${index + 1} nach oben`}
                  disabled={index === 0}
                  style={{ minWidth: "44px", minHeight: "44px" }}
                  onClick={() => moveItem(index, -1)}
                >
                  ▲
                </button>
                <button
                  type="button"
                  class="oide-btn"
                  aria-label={`Zeile ${index + 1} nach unten`}
                  disabled={index === submission.length - 1}
                  style={{ minWidth: "44px", minHeight: "44px" }}
                  onClick={() => moveItem(index, 1)}
                >
                  ▼
                </button>
                <button
                  type="button"
                  class="oide-btn"
                  aria-label={`Einrückung von Zeile ${index + 1} verringern`}
                  disabled={item.indent <= 0}
                  style={{ minWidth: "44px", minHeight: "44px" }}
                  onClick={() => adjustIndent(index, -1)}
                >
                  ◀
                </button>
                <button
                  type="button"
                  class="oide-btn"
                  aria-label={`Einrückung von Zeile ${index + 1} erhöhen`}
                  disabled={item.indent >= maxIndent}
                  style={{ minWidth: "44px", minHeight: "44px" }}
                  onClick={() => adjustIndent(index, 1)}
                >
                  ▶
                </button>
                <button
                  type="button"
                  class="oide-btn"
                  aria-label={`Zeile ${index + 1} als nicht benötigt ausblenden`}
                  style={{ minWidth: "44px", minHeight: "44px" }}
                  onClick={() => excludeItem(index)}
                >
                  ✕
                </button>
              </div>
            </li>
          );
        })}
        {submission.length === 0 ? (
          <li style={{ fontSize: "0.9rem", opacity: 0.75 }}>
            Keine Zeilen in der Lösung — füge unten Zeilen hinzu.
          </li>
        ) : null}
      </ol>

      {excludedIds.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <strong style={{ fontSize: "0.85rem", opacity: 0.85 }}>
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
                    border: "1px dashed var(--oide-border, #cbd5e1)",
                    opacity: 0.85,
                  }}
                >
                  <code class="oide-code" style={{ fontSize: "0.85rem" }}>
                    {block.code}
                  </code>
                  <button
                    type="button"
                    class="oide-btn"
                    style={{ minHeight: "44px", minWidth: "44px" }}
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
