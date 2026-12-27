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

/** Start of an operand: a word, bracket, code span or number. */
const OPERAND_START_RE = /^(?:[\p{L}_([`]|[-+.]?\p{N})/u;
/** End of an operand: a word, bracket or code span. */
const OPERAND_END_RE = /[\p{L}\p{N}_)\]`]/u;
const STRAIGHT_QUOTE_RE = /["']/;
const WORD_RE = /^[\p{L}\p{N}_]+$/u;

/** Bounds the nesting for input such as thousands of `> > > >` or `*a **b *c`. */
const MAX_NESTING = 16;

/** One to three asterisks that may start or end bold (2) and italic (1) text. */
interface EmphasisMarker {
  readonly type: "marker";
  readonly length: number;
  readonly canStart: boolean;
  readonly canEnd: boolean;
  /** Widths of the emphasis that ends or starts here, in source order. */
  readonly ends: (1 | 2)[];
  readonly starts: (1 | 2)[];
  /** Asterisks that belong to no pair and stay visible. */
  unused: number;
}

type InlineToken = MarkdownInlineNode | EmphasisMarker;

/**
 * Follows straight quotes, which look the same at both ends, so that `"-"*20` is a product
 * and `"**Text**"` is bold.
 */
class QuoteTracker {
  private readonly input: string;
  private readonly open = new Set<string>();

  constructor(input: string) {
    this.input = input;
  }

  /** Has to be called for every character outside of code and links. */
  visit(index: number): void {
    const ch = this.input[index] ?? "";
    if (ch === "„") {
      this.open.add('"'); // often closed by a straight quote
    } else if (ch === "“" || ch === "”") {
      this.open.delete('"');
    } else if (STRAIGHT_QUOTE_RE.test(ch)) {
      const afterWord = WORD_RE.test(this.input[index - 1] ?? "");
      const isApostrophe = afterWord && WORD_RE.test(this.input[index + 1] ?? "");
      if (this.open.has(ch) && !isApostrophe) {
        this.open.delete(ch);
      } else if (!afterWord) {
        this.open.add(ch);
      }
    }
  }

  /** Whether the quote `ch` was started but not ended yet. */
  isOpen(ch: string): boolean {
    return this.open.has(ch);
  }
}

// Whether the asterisks belong to `/*`, `*/`, `<*>`, `"*"` or a path such as `/*.java`.
function isSymbolPart(input: string, start: number, end: number): boolean {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  if (before === after && /[^\p{L}\p{N}_\s]/u.test(before)) {
    return true;
  }
  const slashEndsWord = /[^\s([{<"'„,;]/.test(input[start - 2] ?? "");
  const wordFollowsSlash = /[^\s)\]}>"'“”.,;:!?]/.test(input[end + 1] ?? "");
  // `src/*`, but `**src/**` is bold.
  const isWildcard = end - start === 1 && !/\S/.test(after);
  return (
    (before === "/" && (after === "." || isWildcard || !slashEndsWord)) ||
    (after === "/" && !wordFollowsSlash)
  );
}

/**
 * Emphasis starts before text, but not after an operand, and ends after text, but not before an
 * operand. So `a * b`, `COUNT(*)`, `a**n`, `2*(a + b)` and `f(*a,*b)` keep their asterisks.
 */
function classifyMarker(
  input: string,
  start: number,
  end: number,
  quotes: QuoteTracker,
): EmphasisMarker {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  const quoteBefore = STRAIGHT_QUOTE_RE.test(before);
  const quoteAfter = STRAIGHT_QUOTE_RE.test(after);
  const followsOperand = OPERAND_END_RE.test(before) || (quoteBefore && !quotes.isOpen(before));
  const precedesOperand =
    OPERAND_START_RE.test(input.slice(end, end + 2)) || (quoteAfter && !quotes.isOpen(after));
  const followsText = /[^\s([{<„]/.test(before) && !(quoteBefore && quotes.isOpen(before));
  const precedesText = /[^\s)\]}>“”,;]/.test(after) && !(quoteAfter && quotes.isOpen(after));
  const isLiteral = isSymbolPart(input, start, end);
  return {
    type: "marker",
    length: end - start,
    ends: [],
    starts: [],
    unused: end - start,
    // `**/*.ts` is a path.
    canStart: !isLiteral && precedesText && !followsOperand && input.slice(end, end + 2) !== "/*",
    // `**Achtung:**Text` is common although a space is missing.
    canEnd: !isLiteral && followsText && (!precedesOperand || /[.:!?]/.test(before)),
  };
}

function appendNode<T extends { readonly type: string }>(
  target: (T | MarkdownInlineNode)[],
  node: MarkdownInlineNode,
): void {
  const last = target.at(-1);
  if (node.type === "text" && last?.type === "text" && "value" in last) {
    target[target.length - 1] = { type: "text", value: last.value + node.value };
  } else {
    target.push(node);
  }
}

/** Splits the input into code, links, emphasis markers and the text between them. */
function tokenizeInline(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const quotes = new QuoteTracker(input);
  let i = 0;

  while (i < input.length) {
    const ch = input[i] ?? "";

    // Inline code: `code`
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        tokens.push({ type: "code", value: input.slice(i + 1, end) });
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
      const length = i - start;
      if (length <= 3) {
        tokens.push(classifyMarker(input, start, i, quotes));
      } else {
        appendNode(tokens, { type: "text", value: "*".repeat(length) });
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
            tokens.push({ type: "link", href: safeHref, children: parseInlineMarkdown(label) });
          } else {
            // Unsafe protocol rejected: render only the plain label text, never a clickable link.
            appendNode(tokens, { type: "text", value: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    quotes.visit(i);
    appendNode(tokens, { type: "text", value: ch });
    i += 1;
  }
  return tokens;
}

/**
 * Pairs start and end markers. An end marker belongs to the nearest start it fits, and
 * emphasis never reaches out of its brackets: `f(*args) und *alle*`.
 */
function matchMarkers(tokens: readonly InlineToken[]): void {
  let open: { readonly marker: EmphasisMarker; readonly bracketDepth: number }[] = [];
  let bracketDepth = 0;

  for (const token of tokens) {
    if (token.type === "text") {
      for (const bracket of token.value.match(/[()[\]{}]/g) ?? []) {
        bracketDepth = Math.max(0, bracketDepth + ("([{".includes(bracket) ? 1 : -1));
        while ((open.at(-1)?.bracketDepth ?? 0) > bracketDepth) {
          open.pop();
        }
      }
    }
    if (token.type !== "marker") {
      continue;
    }
    while (token.canEnd && token.unused > 0) {
      const isBold = token.unused === 2 || (token.unused === 3 && open.at(-1)?.marker.unused !== 1);
      const index = open.findLastIndex(({ marker }) =>
        isBold ? marker.unused >= 2 : marker.unused !== 2,
      );
      const start = open[index]?.marker;
      if (start === undefined) {
        break;
      }
      const width = isBold ? 2 : 1;
      token.ends.push(width);
      token.unused -= width;
      start.starts.unshift(width);
      start.unused -= width;
      open = open.slice(0, start.unused > 0 ? index + 1 : index);
    }
    if (token.canStart && token.unused > 0) {
      open.push({ marker: token, bracketDepth });
      if (open.length > MAX_NESTING) {
        open.shift();
      }
    }
  }
}

/**
 * Whether unpaired markers at `index` and `index + 2` surround a word or code span that is joined
 * to other text, such as `**P**redict`, `*f*(x)` or `Haus**auf**gabe`.
 */
function surroundsJoinedWord(tokens: readonly InlineToken[], index: number, insideBold: boolean): boolean {
  const [marker, word, end, next] = tokens.slice(index, index + 4);
  if (
    marker?.type !== "marker" ||
    end?.type !== "marker" ||
    marker.unused < marker.length ||
    end.unused < end.length
  ) {
    return false;
  }
  const previous = tokens[index - 1];
  const textBefore = previous?.type === "text" ? previous.value : "";
  if (marker.canStart) {
    return (
      end.length >= marker.length &&
      (word?.type === "code" || (word?.type === "text" && WORD_RE.test(word.value))) &&
      !(marker.length === 1 && /[([{]$/.test(textBefore)) // `[*a*2]`
    );
  }
  // Two letters or more in every part, because `a**b**c` is a power.
  return (
    !insideBold &&
    marker.length === 2 &&
    end.length === 2 &&
    /\p{L}{2}$/u.test(textBefore) &&
    word?.type === "text" &&
    /^\p{L}{2,}$/u.test(word.value) &&
    (end.canEnd || (next?.type === "text" && /^\p{L}{2}/u.test(next.value)))
  );
}

/**
 * Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`).
 * Unmatched delimiters and raw HTML tags remain literal text nodes.
 */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  const tokens = tokenizeInline(input);
  matchMarkers(tokens);

  const root: MarkdownInlineNode[] = [];
  const open: { readonly width: 1 | 2; readonly nodes: MarkdownInlineNode[] }[] = [];
  const add = (node: MarkdownInlineNode): void => appendNode(open.at(-1)?.nodes ?? root, node);
  const start = (width: 1 | 2): void => void open.push({ width, nodes: [] });
  const end = (): void => {
    const emphasis = open.pop();
    if (emphasis !== undefined) {
      add({ type: emphasis.width === 2 ? "bold" : "italic", children: emphasis.nodes });
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.type !== "marker") {
      if (token !== undefined) {
        add(token);
      }
      continue;
    }
    const word = tokens[i + 1];
    const wordEnd = tokens[i + 2];
    const insideBold = open.some(({ width }) => width === 2);
    if (word?.type !== "marker" && word !== undefined && surroundsJoinedWord(tokens, i, insideBold)) {
      const widths: (1 | 2)[] = token.length === 3 ? [1, 2] : [token.length === 2 ? 2 : 1];
      widths.forEach(start);
      add(word);
      widths.forEach(end);
      if (wordEnd?.type === "marker" && wordEnd.length > token.length) {
        add({ type: "text", value: "*".repeat(wordEnd.length - token.length) });
      }
      i += 2;
      continue;
    }
    token.ends.forEach(end);
    if (token.unused > 0) {
      add({ type: "text", value: "*".repeat(token.unused) });
    }
    token.starts.forEach(start);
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
const ITEM_WITH_FENCE_RE = /^\s*(?:(?:[-*]|\d{1,9}\.)\s+)+```[a-zA-Z0-9_-]*\s*$/;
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
  return ITEM_WITH_FENCE_RE.test(line);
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
  let inFence = isListItemWithFence(markerLine);
  let end = markerIndex + 1;
  for (let i = end; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (inFence) {
      inFence = !trimmed.startsWith("```");
    } else if (trimmed.length === 0) {
      continue;
    } else if (isListItemContinuation(line, markerLine)) {
      inFence = FENCE_RE.test(trimmed) || isListItemWithFence(line);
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
  // Code, quotes and sub-lists may start on the marker line: `1. > Zitat`.
  let textEnd = isPlainTextLine(itemText) ? 1 : 0;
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
