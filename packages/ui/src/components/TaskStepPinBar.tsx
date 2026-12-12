import { useState } from "preact/hooks";
import {
  BookIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
} from "./Icons.js";
import {
  findTaskStepById,
  getAdjacentTaskStep,
  type TaskStep,
} from "./task-steps.js";

export interface TaskStepPinBarProps {
  readonly steps: readonly TaskStep[];
  readonly pinnedStepId: string | null;
  readonly onSelectStep: (stepId: string | null) => void;
  /** Jumps back to the full task description at the pinned paragraph/step. */
  readonly onJumpToStep?: (step: TaskStep) => void;
  /**
   * - `"compact"`: collapsible single-line bar for phones (`< 840px`), hidden when unpinned
   *   and automatically hidden by CSS on short heights (`max-height: 500px`) or open virtual keyboard.
   * - `"panel"`: desktop card/bar for sidebar or inspector slot with step picker.
   */
  readonly placement?: "compact" | "panel";
  readonly defaultExpanded?: boolean;
  readonly class?: string;
}

/**
 * Displays a pinned task step / paragraph alongside the code editor (#119).
 * Keeps learners oriented on the current sub-task without re-reading the full assignment.
 */
export function TaskStepPinBar({
  steps,
  pinnedStepId,
  onSelectStep,
  onJumpToStep,
  placement = "compact",
  defaultExpanded = false,
  class: extraClass,
}: TaskStepPinBarProps) {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  if (steps.length === 0) {
    return null;
  }

  const activeStep = findTaskStepById(steps, pinnedStepId);

  if (activeStep === null) {
    if (placement === "compact") {
      return null;
    }
    return (
      <div
        class={`oide-task-pin-bar oide-task-pin-bar--panel${extraClass ? ` ${extraClass}` : ""}`}
        data-placement="panel"
        role="region"
        aria-label="Arbeitsschritt anheften"
      >
        <div class="oide-task-pin-row">
          <span class="oide-task-pin-badge">
            <BookIcon size={13} />
            <span>Schritt anheften</span>
          </span>
          <select
            class="oide-select oide-task-pin-select"
            aria-label="Aktuellen Arbeitsschritt auswählen"
            value=""
            onChange={(event) => {
              const nextId = event.currentTarget.value;
              if (nextId.length > 0) {
                onSelectStep(nextId);
              }
            }}
          >
            <option value="">Absatz oder Teilaufgabe wählen…</option>
            {steps.map((step) => (
              <option key={step.id} value={step.id}>
                {step.label}: {step.text}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  }

  const prevStep = getAdjacentTaskStep(steps, activeStep.id, "prev");
  const nextStep = getAdjacentTaskStep(steps, activeStep.id, "next");
  const showFullText = placement === "panel" || expanded;

  return (
    <div
      class={`oide-task-pin-bar oide-task-pin-bar--${placement}${extraClass ? ` ${extraClass}` : ""}`}
      data-placement={placement}
      data-expanded={showFullText ? "true" : "false"}
      role="region"
      aria-label={`Angehefteter Arbeitsschritt ${activeStep.index} von ${steps.length}`}
    >
      <div class="oide-task-pin-row">
        <button
          type="button"
          class="oide-task-pin-summary"
          aria-expanded={showFullText}
          aria-label={
            showFullText
              ? "Angehefteten Arbeitsschritt einklappen"
              : "Angehefteten Arbeitsschritt vollständig anzeigen"
          }
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span class="oide-task-pin-badge">
            <BookIcon size={13} />
            <span>
              {activeStep.label} ({activeStep.index}/{steps.length})
            </span>
          </span>
          <span class={showFullText ? "oide-task-pin-text oide-task-pin-text--full" : "oide-task-pin-text"}>
            {showFullText ? activeStep.fullText : activeStep.text}
          </span>
          {placement === "compact" ? (
            <ChevronDownIcon
              size={14}
              class={expanded ? "oide-task-pin-chevron oide-task-pin-chevron--open" : "oide-task-pin-chevron"}
            />
          ) : null}
        </button>

        <div class="oide-task-pin-actions">
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Vorheriger Arbeitsschritt"
            title="Vorheriger Arbeitsschritt"
            disabled={prevStep === null}
            onClick={() => {
              if (prevStep !== null) {
                onSelectStep(prevStep.id);
              }
            }}
          >
            <ChevronLeftIcon size={14} />
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Nächster Arbeitsschritt"
            title="Nächster Arbeitsschritt"
            disabled={nextStep === null}
            onClick={() => {
              if (nextStep !== null) {
                onSelectStep(nextStep.id);
              }
            }}
          >
            <ChevronRightIcon size={14} />
          </button>
          {onJumpToStep !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--ghost oide-btn--compact"
              aria-label={`Zur Aufgabe bei ${activeStep.label} springen`}
              onClick={() => onJumpToStep(activeStep)}
            >
              Zur Aufgabe
            </button>
          ) : null}
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Angehefteten Arbeitsschritt lösen"
            title="Anheftung lösen"
            onClick={() => onSelectStep(null)}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
