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

function isHorizontalRule(trimmed: string): boolean {
  if (trimmed.length < 3) {
    return false;
  }
  const ch = trimmed[0]!;
  if (ch !== "-" && ch !== "*" && ch !== "_") {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== ch && trimmed[i] !== " ") {
      return false;
    }
  }
  return true;
}

interface RawStep {
  readonly label: string;
  readonly kind: TaskStepKind;
  readonly lineNumber: number;
  readonly lines: string[];
}

/** Markers inside a text block that start a step of their own although the task text shows them as text. */
const INNER_MARKERS: readonly { readonly kind: TaskStepKind; readonly pattern: RegExp }[] = [
  { kind: "heading", pattern: /^#{4,6}()\s+(.+)$/ },
  { kind: "numbered", pattern: /^(\d+\))\s+(.+)$/ },
  { kind: "lettered", pattern: /^([a-zA-Z][.)])\s+(.+)$/ },
  { kind: "bullet", pattern: /^\+()\s+(.+)$/ },
];

/** Splits the lines of a text block at sub-tasks such as `a) …` and at horizontal rules. */
function splitTextBlock(first: RawStep, lines: readonly string[]): RawStep[] {
  const steps = [first];
  const startParagraph = (lineNumber: number): void => {
    steps.push({ label: "", kind: "paragraph", lineNumber, lines: [] });
  };
  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    const lineNumber = first.lineNumber + index;
    if (index === 0 && first.kind !== "paragraph") {
      first.lines.push(line); // `1. a) …` keeps its number.
      return;
    }
    if (isHorizontalRule(line)) {
      startParagraph(lineNumber + 1);
      return;
    }
    for (const { kind, pattern } of INNER_MARKERS) {
      const match = pattern.exec(line);
      if (match !== null) {
        steps.push({ label: match[1]!, kind, lineNumber, lines: [match[2]!] });
        if (kind === "heading") {
          startParagraph(lineNumber + 1);
        }
        return;
      }
    }
    steps.at(-1)!.lines.push(line);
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
  /** Number of an item that starts with another block, as in `1. > Zitat`. */
  let outerLabel = { label: "", lineNumber: 0 };

  for (const { type, label: ownLabel, headingLevel, lines, lineNumber } of listMarkdownTextBlocks(markdown)) {
    const label =
      outerLabel.lineNumber === lineNumber ? `${outerLabel.label} ${ownLabel}`.trim() : ownLabel;
    if (lines.length === 0) {
      outerLabel = { label, lineNumber };
      continue;
    }
    const blockKind = type === "item" ? "bullet" : type;
    const first: RawStep = { label, kind: label === "" ? blockKind : "numbered", lineNumber, lines: [] };
    for (const step of splitTextBlock(first, lines)) {
      const text = stripInlineMarkdown(step.lines.join(" "));
      if (text.length === 0) {
        continue;
      }
      if (step.kind !== "heading") {
        rawSteps.push({ label: step.label, text, kind: step.kind, lineNumber: step.lineNumber });
      } else if (headingLevel === 1 && topHeadingCandidate === null && rawSteps.length === 0) {
        topHeadingCandidate = { text, lineNumber: step.lineNumber };
      } else {
        rawSteps.push({ label: text, text, kind: "heading", lineNumber: step.lineNumber });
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
