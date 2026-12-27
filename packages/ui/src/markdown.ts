/**
 * Pure, clean-room Markdown AST parser for `<SafeMarkdown>`.
 * Zero `innerHTML`, zero raw HTML passthrough, strict URL protocol allowlist.
 */

export type MarkdownInlineNode =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "bold"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "italic"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "link"; readonly href: string; readonly children: readonly MarkdownInlineNode[] };

export type MarkdownBlockNode =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "paragraph"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "code_block"; readonly language: string; readonly code: string }
  | { readonly type: "quote"; readonly children: readonly MarkdownBlockNode[] }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      /** First number of an ordered list as written in the source; omitted when it is 1. */
      readonly start?: number;
      readonly items: readonly MarkdownListItem[];
    };

/** Inline text of the item, followed by nested blocks (code, sub-lists, further paragraphs). */
export type MarkdownListItem = readonly (MarkdownInlineNode | MarkdownBlockNode)[];

const ALLOWED_LINK_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

/**
 * Strictly validates a link URL against the safe protocol allowlist (`https:`, `http:`, `mailto:`).
 * Rejects `javascript:`, `data:`, `vbscript:`, control characters, and malformed URLs.
 */
export function sanitizeLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Reject any ASCII control characters or whitespace embedded inside protocol/URL.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    return null;
  }

  return parsed.href;
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
/** End of a word, bracket or code span: `*`, `**` or `[` right after it is an operator or index. */
const OPERAND_END_RE = /[\p{L}\p{N}_)\]`]/u;

/**
 * Finds the `*` or `**` that closes emphasis opened just before `from`. Code spans are skipped
 * and a marker after whitespace or an opening bracket never closes, so `a * b` and `f(*x)` keep
 * their asterisks.
 */
function findEmphasisEnd(input: string, from: number, marker: "*" | "**"): number {
  let i = from;
  while (i < input.length) {
    if (input[i] === "`") {
      const codeEnd = input.indexOf("`", i + 1);
      i = codeEnd > i + 1 ? codeEnd + 1 : i + 1;
      continue;
    }
    if (input[i] !== "*") {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (input[runEnd] === "*") {
      runEnd += 1;
    }
    const runLength = runEnd - i;
    const closes = marker === "**" ? runLength >= 2 : runLength !== 2;
    if (i > from && closes && !/[\s([{]/.test(input[i - 1] ?? "")) {
      // `**bold***italic*`: the third asterisk opens the next emphasis.
      const opensNext =
        runLength === 3 && input[from] !== "*" && WORD_CHAR_RE.test(input[runEnd] ?? "");
      return marker === "**" && opensNext ? i : runEnd - marker.length;
    }
    i = runEnd;
  }
  return -1;
}

/** Whether the `**` at `index` is the power operator (`a**2`, `(x + 1)**n`, `2**n`). */
function isPowerOperator(input: string, index: number): boolean {
  const before = input[index - 1] ?? "";
  return (
    /[\d)\]]/.test(before) || (OPERAND_END_RE.test(before) && /\d/.test(input[index + 2] ?? ""))
  );
}

/**
 * Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`).
 * Unmatched delimiters and raw HTML tags remain literal text nodes.
 */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  const nodes: MarkdownInlineNode[] = [];
  let textBuf = "";
  let i = 0;
  // Once a marker has no closing partner, later ones have none either; keeps long input linear.
  let boldMayClose = true;
  let italicMayClose = true;

  const flushText = (): void => {
    if (textBuf.length > 0) {
      nodes.push({ type: "text", value: textBuf });
      textBuf = "";
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Inline code: `code`
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end !== -1 && end > i + 1) {
        flushText();
        nodes.push({ type: "code", value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    const afterOperand = i > 0 && OPERAND_END_RE.test(input[i - 1] ?? "");

    // Bold: **text**
    if (
      boldMayClose &&
      ch === "*" &&
      input[i + 1] === "*" &&
      /[^\s)]/.test(input[i + 2] ?? "") &&
      !isPowerOperator(input, i)
    ) {
      const end = findEmphasisEnd(input, i + 2, "**");
      if (end !== -1) {
        flushText();
        nodes.push({
          type: "bold",
          children: parseInlineMarkdown(input.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
      boldMayClose = false;
    }

    // Italic: *text*, but not inside words (`a*b*c`, `Schüler*innen`)
    if (
      italicMayClose &&
      ch === "*" &&
      !textBuf.endsWith("*") &&
      !afterOperand &&
      /[^\s)*]/.test(input[i + 1] ?? "")
    ) {
      const end = findEmphasisEnd(input, i + 1, "*");
      if (end !== -1) {
        flushText();
        nodes.push({
          type: "italic",
          children: parseInlineMarkdown(input.slice(i + 1, end)),
        });
        i = end + 1;
        continue;
      }
      italicMayClose = false;
    }

    // Link: [label](url)
    if (ch === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        const safeHref =
          closeParen === -1 ? null : sanitizeLinkUrl(input.slice(closeBracket + 2, closeParen));
        // `liste[i](x)` is code, not a link with a bad address.
        if (closeParen !== -1 && (safeHref !== null || !afterOperand)) {
          const label = input.slice(i + 1, closeBracket);
          flushText();
          if (safeHref !== null) {
            nodes.push({
              type: "link",
              href: safeHref,
              children: parseInlineMarkdown(label),
            });
          } else {
            // Unsafe protocol rejected: render only the plain label text, never a clickable link.
            nodes.push({ type: "text", value: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    textBuf += ch ?? "";
    i += 1;
  }

  flushText();
  return nodes;
}

function nodesToText(nodes: MarkdownListItem): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code":
          return node.value;
        case "bold":
        case "italic":
        case "link":
          return nodesToText(node.children);
        case "code_block":
          return ` ${node.code} `;
        case "list":
          return node.items
            .map((item, index) => {
              const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : "";
              return ` ${marker}${nodesToText(item)} `;
            })
            .join("");
        default:
          return ` ${nodesToText(node.children)} `;
      }
    })
    .join("");
}

/** Visible text of inline Markdown without its formatting markers; code stays unchanged. */
export function inlineMarkdownToText(input: string): string {
  return nodesToText(parseInlineMarkdown(input));
}

/** Visible text of a whole Markdown document on a single line, e.g. for previews. */
export function markdownToText(source: string): string {
  return nodesToText(parseSafeMarkdown(source)).replace(/\s+/g, " ").trim();
}

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const UNORDERED_ITEM_RE = /^\s*[-*]\s+(.+)$/;
const ORDERED_ITEM_RE = /^\s*(\d{1,9})\.\s+(.+)$/;
const FENCE_RE = /^```([a-zA-Z0-9_-]*)\s*$/;
/** Sub-tasks such as `a) …` start on their own line. */
const LETTERED_LINE_RE = /^\s*[a-zA-Z]\)\s+\S/;
// `>=` and the Python prompt `>>>` at the start of a line are content, not quote markers.
const QUOTE_RE = /^\s*>(?![>=])\s?(.*)$/;

/** Bounds the recursion for input such as thousands of `> > > >`. */
const MAX_NESTING = 16;

/** Returns the content of a `> quoted` line, or `null` if the line is not a quote. */
export function matchQuoteLine(line: string): string | null {
  return QUOTE_RE.exec(line)?.[1] ?? null;
}

/** Whether a code fence opens directly after a list marker, as in `` 1. ```python ``. */
export function isListItemWithFence(line: string): boolean {
  const itemText = ORDERED_ITEM_RE.exec(line)?.[2] ?? UNORDERED_ITEM_RE.exec(line)?.[1] ?? "";
  return FENCE_RE.test(itemText.trim());
}

/**
 * Whether `line` is indented far enough to belong to the item whose marker is on `markerLine`.
 * Markers that only start a paragraph, such as `a)`, also continue at their own indentation.
 */
export function isListItemContinuation(line: string, markerLine: string): boolean {
  const isListItem = ORDERED_ITEM_RE.test(markerLine) || UNORDERED_ITEM_RE.test(markerLine);
  return indentWidth(line) >= indentWidth(markerLine) + (isListItem ? 2 : 0);
}

function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === "\t") {
      width += 4 - (width % 4);
    } else if (ch === " ") {
      width += 1;
    } else {
      break;
    }
  }
  return width;
}

/** Removes the indentation shared by all non-blank lines and keeps their relative indentation. */
function dedent(lines: readonly string[]): string[] {
  let common: string | null = null;
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (common === null) {
      common = indent;
    }
    while (!indent.startsWith(common)) {
      common = common.slice(0, -1);
    }
  }
  const prefix = common ?? "";
  return lines.map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line.trimStart()));
}

function isPlainTextLine(line: string): boolean {
  return !(
    line.trim().length === 0 ||
    FENCE_RE.test(line.trim()) ||
    HEADING_RE.test(line) ||
    QUOTE_RE.test(line) ||
    UNORDERED_ITEM_RE.test(line) ||
    ORDERED_ITEM_RE.test(line)
  );
}

/** Whether `line` continues the paragraph above it. */
function continuesParagraph(line: string): boolean {
  return isPlainTextLine(line) && !LETTERED_LINE_RE.test(line);
}

function parseTextLines(lines: readonly string[]): MarkdownInlineNode[] {
  return parseInlineMarkdown(lines.map((line) => line.trim()).join(" "));
}

/**
 * Collects the lines indented below the list marker on `lines[markerIndex]`. Blank lines count
 * only if more of the item follows; an open code fence always runs up to its closing line.
 */
function collectListItemBody(
  lines: readonly string[],
  markerIndex: number,
  itemText: string,
): { readonly body: readonly string[]; readonly next: number } {
  const markerLine = lines[markerIndex] ?? "";
  let inFence = FENCE_RE.test(itemText.trim());
  let end = markerIndex + 1;
  for (let i = end; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (inFence) {
      inFence = !trimmed.startsWith("```");
    } else if (trimmed.length === 0) {
      continue;
    } else if (isListItemContinuation(line, markerLine)) {
      inFence = FENCE_RE.test(trimmed);
    } else {
      break;
    }
    end = i + 1;
  }
  return { body: lines.slice(markerIndex + 1, end), next: end };
}

function parseListItem(
  itemText: string,
  body: readonly string[],
  depth: number,
): MarkdownListItem {
  const lines = [itemText, ...dedent(body)];
  let textEnd = FENCE_RE.test(itemText.trim()) ? 0 : 1;
  while (textEnd > 0 && textEnd < lines.length && continuesParagraph(lines[textEnd] ?? "")) {
    textEnd += 1;
  }
  return [
    ...parseTextLines(lines.slice(0, textEnd)),
    ...parseBlocks(lines.slice(textEnd), depth + 1),
  ];
}

/**
 * Parses a restricted, XSS-safe Markdown subset into block AST nodes.
 */
export function parseSafeMarkdown(source: string): MarkdownBlockNode[] {
  return parseBlocks(source.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function parseBlocks(lines: readonly string[], depth: number): MarkdownBlockNode[] {
  if (depth > MAX_NESTING) {
    return [{ type: "paragraph", children: parseTextLines(lines) }];
  }

  const blocks: MarkdownBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Skip blank lines
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(line.trim());
    if (fenceMatch !== null) {
      const language = fenceMatch[1] ?? "";
      const fenceStart = i;
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        i += 1;
      }
      // The fence line takes part so that only its own indentation is removed from the code.
      const code = dedent(lines.slice(fenceStart, i)).slice(1);
      if (i < lines.length) {
        i += 1; // consume closing fence
      }
      blocks.push({
        type: "code_block",
        language,
        code: code.join("\n"),
      });
      continue;
    }

    // Heading (#, ##, ###)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch !== null) {
      const hashes = headingMatch[1] ?? "#";
      const content = headingMatch[2] ?? "";
      const level = Math.min(3, Math.max(1, hashes.length)) as 1 | 2 | 3;
      blocks.push({
        type: "heading",
        level,
        children: parseInlineMarkdown(content.trim()),
      });
      i += 1;
      continue;
    }

    // Quote
    if (matchQuoteLine(line) !== null) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const content = matchQuoteLine(lines[i] ?? "");
        if (content === null) {
          break;
        }
        quoted.push(content);
        i += 1;
      }
      blocks.push({ type: "quote", children: parseBlocks(quoted, depth + 1) });
      continue;
    }

    // List
    const ordered = ORDERED_ITEM_RE.test(line);
    if (ordered || UNORDERED_ITEM_RE.test(line)) {
      const items: MarkdownListItem[] = [];
      let start = 1;
      let previousNumber = 0;
      while (i < lines.length) {
        // Blank lines between items do not end the list.
        let markerIndex = i;
        while (markerIndex < lines.length && (lines[markerIndex] ?? "").trim().length === 0) {
          markerIndex += 1;
        }
        const markerLine = lines[markerIndex] ?? "";
        const match = (ordered ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE).exec(markerLine);
        if (match === null) {
          break;
        }
        if (ordered) {
          const number = Number(match[1]);
          if (items.length === 0) {
            start = number;
          } else if (number !== previousNumber + 1 && number !== previousNumber) {
            // Restarted or skipped numbers begin a new list so that they show as written.
            break;
          }
          previousNumber = number;
        }
        const itemText = (ordered ? match[2] : match[1]) ?? "";
        const { body, next } = collectListItemBody(lines, markerIndex, itemText);
        items.push(parseListItem(itemText, body, depth));
        i = next;
      }
      blocks.push({ type: "list", ordered, ...(ordered && start !== 1 ? { start } : {}), items });
      continue;
    }

    // Paragraph: collect contiguous plain lines
    const paraStart = i;
    i += 1;
    while (i < lines.length && continuesParagraph(lines[i] ?? "")) {
      i += 1;
    }
    blocks.push({ type: "paragraph", children: parseTextLines(lines.slice(paraStart, i)) });
  }

  return blocks;
}
