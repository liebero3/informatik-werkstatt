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

/**
 * Strips common inline Markdown markers (`**`, `*`, `__`, `_`, `` ` ``, `[label](url)`)
 * in linear time without backtracking regexes.
 */
export function stripInlineMarkdown(raw: string): string {
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i]!;
    if (ch === "[") {
      const closeBracket = raw.indexOf("]", i + 1);
      if (closeBracket !== -1 && raw[closeBracket + 1] === "(") {
        const closeParen = raw.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          out += raw.slice(i + 1, closeBracket);
          i = closeParen + 1;
          continue;
        }
      }
    }
    if (ch === "`" || ch === "*" || ch === "_") {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/\s+/g, " ").trim();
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

  let inCodeFence = false;
  let paragraphLines: string[] = [];
  let paragraphStartLine = 0;
  let topHeadingCandidate: { readonly text: string; readonly lineNumber: number } | null = null;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) {
      return;
    }
    const cleaned = stripInlineMarkdown(paragraphLines.join(" "));
    if (cleaned.length > 0) {
      rawSteps.push({
        label: "",
        text: cleaned,
        kind: "paragraph",
        lineNumber: paragraphStartLine,
      });
    }
    paragraphLines = [];
    paragraphStartLine = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (isCodeFenceLine(trimmed)) {
      flushParagraph();
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    if (trimmed.length === 0 || isHorizontalRule(trimmed)) {
      flushParagraph();
      continue;
    }

    // Markdown headings
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      flushParagraph();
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
      flushParagraph();
      const marker = numberedMatch[1]!;
      const body = stripInlineMarkdown(numberedMatch[2]!);
      if (body.length > 0) {
        rawSteps.push({
          label: marker,
          text: body,
          kind: "numbered",
          lineNumber: lineNum,
        });
      }
      continue;
    }

    // Lettered sub-tasks: `a) ...` or `a. ...`
    const letteredMatch = /^([a-zA-Z][.)])\s+(.+)$/.exec(trimmed);
    if (letteredMatch !== null) {
      flushParagraph();
      const marker = letteredMatch[1]!;
      const body = stripInlineMarkdown(letteredMatch[2]!);
      if (body.length > 0) {
        rawSteps.push({
          label: marker,
          text: body,
          kind: "lettered",
          lineNumber: lineNum,
        });
      }
      continue;
    }

    // Bullet points: `- ...`, `* ...`, `+ ...`
    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bulletMatch !== null) {
      flushParagraph();
      const body = stripInlineMarkdown(bulletMatch[1]!);
      if (body.length > 0) {
        rawSteps.push({
          label: "",
          text: body,
          kind: "bullet",
          lineNumber: lineNum,
        });
      }
      continue;
    }

    // Blockquote prefix stripping for paragraph text
    const unquoted = trimmed.startsWith(">") ? trimmed.replace(/^>+\s?/, "") : trimmed;
    if (unquoted.length === 0) {
      flushParagraph();
      continue;
    }
    if (paragraphLines.length === 0) {
      paragraphStartLine = lineNum;
    }
    paragraphLines.push(unquoted);
  }

  flushParagraph();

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
