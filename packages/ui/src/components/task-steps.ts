import {
  inlineMarkdownToText,
  isListItemContinuation,
  isListItemWithFence,
  stripQuoteMarkers,
} from "../markdown.js";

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

/** Quotes and bullet lists that start on the marker line of a list item: `1. > Zitat`. */
const NESTED_MARKERS_RE = /^(?:[-*]\s+|>(?![>=])\s?)+/;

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

function isCodeFenceLine(trimmed: string): boolean {
  return trimmed.startsWith("```") || trimmed.startsWith("~~~");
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

/**
 * Deterministically extracts selectable work steps (headings, numbered items `1.`,
 * lettered sub-tasks `a)`, bullet points, and paragraphs) from task Markdown (#119).
 * Ignores fenced code blocks and empty lines.
 */
export function extractTaskSteps(markdown: string): readonly TaskStep[] {
  if (markdown.trim().length === 0) {
    return [];
  }

  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const rawSteps: Array<{
    readonly label: string;
    readonly text: string;
    readonly kind: TaskStepKind;
    readonly lineNumber: number;
  }> = [];

  let quoteDepth = 0;
  /** Quote depth of the open code fence, `null` outside of code. */
  let fenceDepth: number | null = null;
  /** List item or paragraph that may still continue on the next line. */
  let openStep: {
    readonly label: string;
    readonly kind: TaskStepKind;
    readonly lineNumber: number;
    readonly lines: string[];
    /** Source line of the list marker, `null` for paragraphs. */
    readonly markerLine: string | null;
  } | null = null;
  let topHeadingCandidate: { readonly text: string; readonly lineNumber: number } | null = null;

  const flushOpenStep = () => {
    if (openStep === null) {
      return;
    }
    const { label, kind, lineNumber, lines: stepLines } = openStep;
    const text = stripInlineMarkdown(stepLines.join(" "));
    if (text.length > 0) {
      rawSteps.push({ label, text, kind, lineNumber });
    }
    openStep = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const { content, depth } = stripQuoteMarkers(rawLine);
    const trimmed = content.trim();

    if (fenceDepth !== null && depth >= fenceDepth) {
      if (depth === fenceDepth && isCodeFenceLine(trimmed)) {
        fenceDepth = null;
      }
      continue;
    }
    fenceDepth = null; // The end of a quote also ends its code.

    if (depth !== quoteDepth) {
      flushOpenStep();
      quoteDepth = depth;
    }
    if (isCodeFenceLine(trimmed)) {
      flushOpenStep();
      fenceDepth = depth;
      continue;
    }

    if (trimmed.length === 0 || isHorizontalRule(trimmed)) {
      flushOpenStep();
      continue;
    }

    // The item consists of code only, so it is no step of its own.
    if (isListItemWithFence(content)) {
      flushOpenStep();
      fenceDepth = depth;
      continue;
    }

    // Markdown headings
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      flushOpenStep();
      const level = headingMatch[1]!.length;
      const headingText = stripInlineMarkdown(headingMatch[2]!);
      if (headingText.length === 0) {
        continue;
      }
      if (level === 1 && topHeadingCandidate === null && rawSteps.length === 0) {
        topHeadingCandidate = { text: headingText, lineNumber: lineNum };
      } else {
        rawSteps.push({
          label: headingText,
          text: headingText,
          kind: "heading",
          lineNumber: lineNum,
        });
      }
      continue;
    }

    // Numbered task items: `1. ...` or `1) ...`
    const numberedMatch = /^(\d+[.)])\s+(.+)$/.exec(trimmed);
    if (numberedMatch !== null) {
      flushOpenStep();
      openStep = {
        label: numberedMatch[1]!,
        kind: "numbered",
        lineNumber: lineNum,
        lines: [
          numberedMatch[1]!.endsWith(".")
            ? numberedMatch[2]!.replace(NESTED_MARKERS_RE, "")
            : numberedMatch[2]!,
        ],
        markerLine: content,
      };
      continue;
    }

    // Lettered sub-tasks: `a) ...` or `a. ...`
    const letteredMatch = /^([a-zA-Z][.)])\s+(.+)$/.exec(trimmed);
    if (letteredMatch !== null) {
      flushOpenStep();
      openStep = {
        label: letteredMatch[1]!,
        kind: "lettered",
        lineNumber: lineNum,
        lines: [letteredMatch[2]!],
        markerLine: content,
      };
      continue;
    }

    // Bullet points: `- ...`, `* ...`, `+ ...`
    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bulletMatch !== null) {
      flushOpenStep();
      openStep = {
        label: "",
        kind: "bullet",
        lineNumber: lineNum,
        lines: [bulletMatch[1]!.replace(NESTED_MARKERS_RE, "")],
        markerLine: content,
      };
      continue;
    }

    // Wrapped lines belong to an item only if they are indented far enough below its marker.
    if (openStep !== null && openStep.markerLine !== null) {
      if (!isListItemContinuation(content, openStep.markerLine)) {
        flushOpenStep();
      }
    }
    if (openStep === null) {
      openStep = { label: "", kind: "paragraph", lineNumber: lineNum, lines: [], markerLine: null };
    }
    openStep.lines.push(trimmed);
  }

  flushOpenStep();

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
