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
/** Start of a word or bracket. */
const OPERAND_START_RE = /[\p{L}\p{N}_([]/u;
/** End of a word, bracket or code span: `*`, `**` or `[` right after it is an operator or index. */
const OPERAND_END_RE = /[\p{L}\p{N}_)\]`]/u;

/** Bounds the nesting for input such as thousands of `> > > >` or `*a **b *c`. */
const MAX_NESTING = 16;

/** Emphasis started by `markers` asterisks whose end has not been found yet. */
interface OpenEmphasis {
  markers: number;
  readonly contentStart: number;
  nodes: MarkdownInlineNode[];
}

/** Whether the asterisks from `start` to `end` can start emphasis. */
function canStartEmphasis(input: string, start: number, end: number): boolean {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  if (after === "" || /[\s),;]/.test(after)) {
    return false; // `a * b`, `COUNT(*)`, `t.*, u.*`
  }
  if (end - start === 1) {
    return !OPERAND_END_RE.test(before); // `a*b`, `(a + b)*2`, `Schüler*innen`
  }
  // `2**n`, `(x + 1)**n` and `a**2` are powers, but `Haus**auf**gabe` is bold.
  return !/[\d)\]`]/.test(before) && !(OPERAND_END_RE.test(before) && /[\d([]/.test(after));
}

function appendNode(target: MarkdownInlineNode[], node: MarkdownInlineNode): void {
  const last = target.at(-1);
  if (node.type === "text" && last?.type === "text") {
    target[target.length - 1] = { type: "text", value: last.value + node.value };
  } else {
    target.push(node);
  }
}

/**
 * Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`).
 * Unmatched delimiters and raw HTML tags remain literal text nodes.
 */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  const root: MarkdownInlineNode[] = [];
  /** Innermost emphasis last. An end marker belongs to the nearest start it fits. */
  const open: OpenEmphasis[] = [];
  let lastNonWordChar = -1;
  let i = 0;

  const add = (node: MarkdownInlineNode): void => appendNode(open.at(-1)?.nodes ?? root, node);

  /** Turns the start marker at `index` back into literal asterisks. */
  const giveUp = (index: number): void => {
    const parent = open[index - 1]?.nodes ?? root;
    for (const { markers, nodes } of open.splice(index, 1)) {
      appendNode(parent, { type: "text", value: "*".repeat(markers) });
      nodes.forEach((node) => appendNode(parent, node));
    }
  };

  /** Ends open emphasis with up to `markers` asterisks and returns how many are left over. */
  const endEmphasis = (markers: number, insideWord: boolean): number => {
    let left = markers;
    while (left > 0) {
      const bold = left === 2 || (left === 3 && open.at(-1)?.markers !== 1);
      const index = open.findLastIndex((entry) =>
        bold ? entry.markers >= 2 : entry.markers !== 2,
      );
      const entry = open[index];
      // `*R*un` is emphasis, but `f(*args) und a*b` is not.
      if (entry === undefined || (insideWord && lastNonWordChar >= entry.contentStart)) {
        break;
      }
      while (open.length > index + 1) {
        giveUp(open.length - 1);
      }
      const node: MarkdownInlineNode = { type: bold ? "bold" : "italic", children: entry.nodes };
      const width = bold ? 2 : 1;
      left -= width;
      entry.markers -= width;
      if (entry.markers > 0) {
        entry.nodes = [node];
      } else {
        open.pop();
        add(node);
      }
    }
    return left;
  };

  while (i < input.length) {
    const ch = input[i] ?? "";

    // Inline code: `code`
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        add({ type: "code", value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Bold and italic: **text**, *text*
    if (ch === "*") {
      const start = i;
      while (input[i] === "*") {
        i += 1;
      }
      let left = i - start;
      if (left <= 3) {
        const before = input[start - 1] ?? "";
        const betweenOperands =
          OPERAND_END_RE.test(before) && OPERAND_START_RE.test(input[i] ?? "");
        const insideWord = left < 3 && betweenOperands;
        if (!/[\s([{]/.test(before)) {
          left = endEmphasis(left, insideWord);
        }
        // `**Berechne a**n**`: bold does not start again inside a word of bold text.
        const isNestedBold = insideWord && open.some((entry) => entry.markers >= 2);
        // `**x***y`: what is left over after the bold `x` is an operator.
        const isLeftOperator = left < i - start && betweenOperands;
        if (left > 0 && !isNestedBold && !isLeftOperator && canStartEmphasis(input, start, i)) {
          open.push({ markers: left, contentStart: i, nodes: [] });
          left = 0;
          if (open.length > MAX_NESTING) {
            giveUp(0);
          }
        }
      }
      if (left > 0) {
        lastNonWordChar = start;
        add({ type: "text", value: "*".repeat(left) });
      }
      continue;
    }

    // Link: [label](url)
    if (ch === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        const safeHref =
          closeParen === -1 ? null : sanitizeLinkUrl(input.slice(closeBracket + 2, closeParen));
        // `liste[i](x)` is code, not a link with a bad address.
        const isIndex = OPERAND_END_RE.test(input[i - 1] ?? "");
        if (closeParen !== -1 && (safeHref !== null || !isIndex)) {
          const label = input.slice(i + 1, closeBracket);
          if (safeHref !== null) {
            add({ type: "link", href: safeHref, children: parseInlineMarkdown(label) });
          } else {
            // Unsafe protocol rejected: render only the plain label text, never a clickable link.
            add({ type: "text", value: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    if (!WORD_CHAR_RE.test(ch)) {
      lastNonWordChar = i;
    }
    add({ type: "text", value: ch });
    i += 1;
  }

  while (open.length > 0) {
    giveUp(open.length - 1);
  }
  return root;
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

/** Returns the content of a `> quoted` line, or `null` if the line is not a quote. */
function matchQuoteLine(line: string): string | null {
  return QUOTE_RE.exec(line)?.[1] ?? null;
}

/** Removes all quote markers at the start of `line` and counts them. */
export function stripQuoteMarkers(line: string): { readonly content: string; readonly depth: number } {
  let content = line;
  let depth = 0;
  while (depth < MAX_NESTING) {
    const quoted = matchQuoteLine(content);
    if (quoted === null) {
      break;
    }
    content = quoted;
    depth += 1;
  }
  return { content, depth };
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
