import { useState } from "preact/hooks";
import { SafeMarkdown } from "./SafeMarkdown.js";

export type HintTierLevel = 1 | 2 | 3 | 4;

export interface TieredHintItem {
  /** Position in the sequence; hints without `titleDe` need one of the four default titles. */
  readonly tier: number;
  readonly titleDe?: string;
  readonly markdown: string;
}

export const DEFAULT_HINT_TIER_TITLES_DE: Readonly<
  Record<HintTierLevel, string>
> = {
  1: "Stufe 1 · Denkanstoß",
  2: "Stufe 2 · Struktur-Hinweis",
  3: "Stufe 3 · Konkretes Muster",
  4: "Stufe 4 · Beispiel",
};

function hintTitle(hint: TieredHintItem): string {
  return (
    hint.titleDe ??
    DEFAULT_HINT_TIER_TITLES_DE[hint.tier as HintTierLevel] ??
    `Stufe ${hint.tier}`
  );
}

/**
 * Pure clamping helper for revealed hint counts.
 * Returns `0` for non-finite values (`NaN`, `±Infinity`) and clamps `Math.trunc(raw)`
 * into `[0, Math.max(0, totalHints)]`.
 */
export function clampRevealedCount(raw: number, totalHints: number): number {
  const safeTotal = Number.isFinite(totalHints)
    ? Math.max(0, Math.trunc(totalHints))
    : 0;
  if (!Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.min(safeTotal, Math.trunc(raw)));
}

/**
 * Pure transition helper for progressive one-at-a-time hint disclosure.
 */
export function revealNextHintTier(
  currentRevealed: number,
  totalHints: number,
): number {
  const safeTotal = Number.isFinite(totalHints)
    ? Math.max(0, Math.trunc(totalHints))
    : 0;
  const safeCurrent = clampRevealedCount(currentRevealed, safeTotal);
  return Math.min(safeTotal, safeCurrent + 1);
}

export type PrimmPhase = "predict" | "run" | "investigate" | "modify" | "make";

export const PRIMM_PHASES: readonly PrimmPhase[] = [
  "predict",
  "run",
  "investigate",
  "modify",
  "make",
];

export const PRIMM_PHASE_LABELS_DE: Readonly<Record<PrimmPhase, string>> = {
  predict: "Predict · Vorhersagen",
  run: "Run · Ausführen",
  investigate: "Investigate · Untersuchen",
  modify: "Modify · Ändern",
  make: "Make · Erstellen",
};

export interface PrimmTransitionOptions {
  readonly predictBeforeRun: boolean;
  readonly hasPrediction: boolean;
}

/**
 * Pure PRIMM transition guard: when `predictBeforeRun` is enabled and no prediction
 * has been entered yet, transitions past `"predict"` are blocked.
 */
export function canTransitionPrimmPhase(
  _current: PrimmPhase,
  target: PrimmPhase,
  options: PrimmTransitionOptions,
): boolean {
  if (
    options.predictBeforeRun &&
    !options.hasPrediction &&
    target !== "predict"
  ) {
    return false;
  }
  return true;
}

export interface TieredHintsPanelProps {
  readonly hints: readonly TieredHintItem[];
  readonly headingDe?: string;
  readonly initialRevealedCount?: number;
  readonly onHintReveal?: (revealedCount: number) => void;
  /** Further hints that exist, but are not available yet. */
  readonly lockedCount?: number;
  /** Shown while `lockedCount` hints are missing. */
  readonly lockedNoteDe?: string | null;
}

/**
 * Progressive 3–4 tier hint disclosure panel using `<SafeMarkdown>` (0 `innerHTML`).
 * Reveals one hint at a time so students are never overwhelmed with full solutions upfront.
 */
export function TieredHintsPanel({
  hints,
  headingDe = "Gestufte Hilfen",
  initialRevealedCount = 0,
  onHintReveal,
  lockedCount = 0,
  lockedNoteDe = null,
}: TieredHintsPanelProps) {
  const sortedHints = [...hints].sort((a, b) => a.tier - b.tier);
  const [revealedCount, setRevealedCount] = useState<number>(() =>
    clampRevealedCount(initialRevealedCount, sortedHints.length),
  );

  const effectiveRevealed = clampRevealedCount(
    revealedCount,
    sortedHints.length,
  );
  const visibleHints = sortedHints.slice(0, effectiveRevealed);
  const hasMore = effectiveRevealed < sortedHints.length;
  const nextHint = hasMore ? sortedHints[effectiveRevealed] : undefined;

  const handleRevealNext = () => {
    const next = revealNextHintTier(effectiveRevealed, sortedHints.length);
    setRevealedCount(next);
    onHintReveal?.(next);
  };

  const handleCollapseAll = () => {
    setRevealedCount(0);
    onHintReveal?.(0);
  };

  return (
    <section
      aria-label={headingDe}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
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
        <strong style={{ fontSize: "0.95rem" }}>
          {headingDe} ({effectiveRevealed}/{sortedHints.length + lockedCount})
        </strong>
        <div style={{ display: "flex", gap: "8px" }}>
          {hasMore && nextHint !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              style={{ minHeight: "44px" }}
              onClick={handleRevealNext}
            >
              {hintTitle(nextHint)} zeigen
            </button>
          ) : null}
          {effectiveRevealed > 0 ? (
            <button
              type="button"
              class="oide-btn"
              style={{ minHeight: "44px" }}
              onClick={handleCollapseAll}
            >
              Einklappen
            </button>
          ) : null}
        </div>
      </div>

      {sortedHints.length === 0 ? null : visibleHints.length === 0 ? (
        <p style={{ margin: 0, fontSize: "0.85rem", opacity: 0.8 }}>
          Noch kein Hinweis geöffnet. Tippe auf den Knopf oben, um den ersten Denkanstoß zu sehen.
        </p>
      ) : (
        <ol
          style={{
            listStyle: "none",
            padding: 0,
            margin: 0,
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          {visibleHints.map((hint) => (
            <li
              key={hint.tier}
              style={{
                padding: "10px 12px",
                borderRadius: "6px",
                borderLeft: "4px solid #0072B2",
                background: "var(--oide-surface, #f8fafc)",
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: "4px", fontSize: "0.9rem" }}>
                {hintTitle(hint)}
              </div>
              <SafeMarkdown markdown={hint.markdown} />
            </li>
          ))}
        </ol>
      )}

      {lockedCount > 0 && lockedNoteDe !== null ? (
        <p role="status" style={{ margin: 0, fontSize: "0.85rem" }}>
          {lockedNoteDe}
        </p>
      ) : null}
    </section>
  );
}

export interface PrimmPhaseStepperProps {
  readonly phase: PrimmPhase;
  readonly predictBeforeRun?: boolean;
  readonly hasPrediction?: boolean;
  readonly onPhaseChange: (nextPhase: PrimmPhase) => void;
}

/**
 * Compact PRIMM phase stepper (`Predict -> Run -> Investigate -> Modify -> Make`)
 * that enforces Predict-before-Run when `predictBeforeRun` is enabled.
 */
export function PrimmPhaseStepper({
  phase,
  predictBeforeRun = true,
  hasPrediction = false,
  onPhaseChange,
}: PrimmPhaseStepperProps) {
  const currentIdx = PRIMM_PHASES.indexOf(phase);

  return (
    <nav
      aria-label="PRIMM-Unterrichtsphasen"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "6px",
      }}
    >
      {PRIMM_PHASES.map((step, idx) => {
        const isActive = step === phase;
        const isCompleted = idx < currentIdx;
        const allowed = canTransitionPrimmPhase(phase, step, {
          predictBeforeRun,
          hasPrediction,
        });

        return (
          <button
            key={step}
            type="button"
            class={`oide-btn${isActive ? " oide-btn--primary" : ""}`}
            aria-current={isActive ? "step" : undefined}
            disabled={!allowed}
            title={
              !allowed
                ? "Bitte gib zuerst eine kurze Vorhersage (Predict) ab."
                : PRIMM_PHASE_LABELS_DE[step]
            }
            style={{
              minHeight: "44px",
              opacity: !allowed ? 0.55 : 1,
              borderColor: isCompleted ? "#009E73" : undefined,
            }}
            onClick={() => {
              if (allowed) {
                onPhaseChange(step);
              }
            }}
          >
            {isCompleted ? "✓ " : ""}
            {PRIMM_PHASE_LABELS_DE[step]}
          </button>
        );
      })}
    </nav>
  );
}
