import { inlineMarkdownToText, listMarkdownTextBlocks } from "../markdown.js";

export type TaskStepKind = "heading" | "numbered" | "lettered" | "bullet" | "paragraph";

export interface TaskStep {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly text: string;
  readonly fullText: string;
  readonly kind: TaskStepKind;
  readonly lineNumber: number;
}

const MAX_SUMMARY_CHARS = 140;
const MAX_FULL_CHARS = 480;

/** Plain text of a Markdown line: formatting markers disappear, code stays as written. */
export function stripInlineMarkdown(raw: string): string {
  return inlineMarkdownToText(raw).replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

interface RawStep {
  readonly label: string;
  readonly kind: TaskStepKind;
  readonly lineNumber: number;
  readonly lines: string[];
}

/** Sub-tasks such as `a)`, `a.` and `1)`; the task text shows their markers as text. */
const SUBTASK_RE = /^([a-zA-Z][.)]|\d+\))\s+(.+)$/;

/** Splits the lines of a paragraph or list item at its sub-tasks. */
function splitSubtasks(first: RawStep, lines: readonly string[]): RawStep[] {
  const steps = [first];
  lines.forEach((line, index) => {
    // `1. a) …` keeps its number.
    const match = index === 0 && first.kind !== "paragraph" ? null : SUBTASK_RE.exec(line);
    if (match === null) {
      steps.at(-1)!.lines.push(line);
    } else {
      const [, label = "", text = ""] = match;
      const kind = /^\d/.test(label) ? "numbered" : "lettered";
      steps.push({ label, kind, lineNumber: first.lineNumber + index, lines: [text] });
    }
  });
  return steps;
}

/**
 * Deterministically extracts selectable work steps (headings, numbered items `1.`,
 * lettered sub-tasks `a)`, bullet points, and paragraphs) from task Markdown (#119).
 * Reads the same blocks as the task text and ignores code blocks.
 */
export function extractTaskSteps(markdown: string): readonly TaskStep[] {
  const rawSteps: Array<Omit<RawStep, "lines"> & { readonly text: string }> = [];
  let topHeadingCandidate: { readonly text: string; readonly lineNumber: number } | null = null;

  for (const { type, label, headingLevel, lines, lineNumber } of listMarkdownTextBlocks(markdown)) {
    const blockKind = type === "item" ? "bullet" : type;
    const first: RawStep = { label, kind: label === "" ? blockKind : "numbered", lineNumber, lines: [] };
    for (const step of splitSubtasks(first, lines)) {
      const text = stripInlineMarkdown(step.lines.join(" "));
      if (text.length === 0) {
        continue;
      }
      if (step.kind !== "heading") {
        rawSteps.push({ label: step.label, text, kind: step.kind, lineNumber: step.lineNumber });
      } else if (headingLevel === 1 && topHeadingCandidate === null && rawSteps.length === 0) {
        topHeadingCandidate = { text, lineNumber };
      } else {
        rawSteps.push({ label: text, text, kind: "heading", lineNumber });
      }
    }
  }

  if (rawSteps.length === 0 && topHeadingCandidate !== null) {
    rawSteps.push({
      label: topHeadingCandidate.text,
      text: topHeadingCandidate.text,
      kind: "heading",
      lineNumber: topHeadingCandidate.lineNumber,
    });
  }

  return rawSteps.map((step, idx): TaskStep => {
    const oneBased = idx + 1;
    const defaultLabel = step.label.length > 0 ? step.label : `Schritt ${oneBased}`;
    return {
      id: `step-${oneBased}`,
      index: oneBased,
      label: truncateText(defaultLabel, 32),
      text: truncateText(step.text, MAX_SUMMARY_CHARS),
      fullText: truncateText(step.text, MAX_FULL_CHARS),
      kind: step.kind,
      lineNumber: step.lineNumber,
    };
  });
}

export function findTaskStepById(
  steps: readonly TaskStep[],
  stepId: string | null | undefined,
): TaskStep | null {
  if (stepId === null || stepId === undefined || stepId.length === 0) {
    return null;
  }
  return steps.find((step) => step.id === stepId) ?? null;
}

export function getAdjacentTaskStep(
  steps: readonly TaskStep[],
  currentStepId: string | null,
  direction: "prev" | "next",
): TaskStep | null {
  if (steps.length === 0) {
    return null;
  }
  if (currentStepId === null) {
    return direction === "next" ? steps[0]! : steps[steps.length - 1]!;
  }
  const idx = steps.findIndex((step) => step.id === currentStepId);
  if (idx === -1) {
    return steps[0]!;
  }
  const targetIdx = direction === "next" ? idx + 1 : idx - 1;
  if (targetIdx < 0 || targetIdx >= steps.length) {
    return null;
  }
  return steps[targetIdx]!;
}
