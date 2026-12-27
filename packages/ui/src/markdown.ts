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
/** Python string prefix such as in `f"..."` and `rb'...'`. */
const STRING_PREFIX_RE = /(?<![\p{L}\p{N}_])[bfr]{1,2}$/iu;
/** What follows the quote in `r'\\d'` or `r'.*'`, but not in `f'(x)` or at the end of `f'.`. */
const STRING_START_RE = /^(?:[^\s.(),;:!?=*]|\.\S)/;
/** Bold punctuation such as `**;**` or `**(**`; its brackets are not part of a pair. */
const BOLD_SYMBOLS_RE = /\*\*([^\p{L}\p{N}\s*`"'„“”]+)\*\*(?![\p{L}\p{N}*/])/uy;
const WORD_RE = /^[\p{L}\p{N}_]+$/u;

/** Bounds the nesting for input such as thousands of `> > > >` or `*a **b *c`. */
const MAX_NESTING = 16;
const MAX_SCOPES = 64;

/** A pair of brackets or quotes. Emphasis never crosses it: `f(*args) und *alle*`. */
interface Scope {
  readonly closer: string;
  readonly parent: Scope | null;
  /** Position of the closing character; infinite as long as there is none. */
  end: number;
}

const BRACKET_CLOSERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** One to three asterisks that may start or end bold (2) and italic (1) text. */
interface EmphasisMarker {
  readonly type: "marker";
  readonly length: number;
  readonly canStart: boolean;
  readonly canEnd: boolean;
  /** The asterisks are part of a symbol such as `/*` and never a marker. */
  readonly isLiteral: boolean;
  /** Position in the input and innermost bracket or string around it. */
  readonly position: number;
  readonly scope: Scope;
  /** Widths of the emphasis that ends or starts here, in source order. */
  readonly ends: (1 | 2)[];
  readonly starts: (1 | 2)[];
  /** Asterisks that belong to no pair and stay visible. */
  unused: number;
}

type InlineToken = MarkdownInlineNode | EmphasisMarker;

/**
 * Follows the open brackets and quotes. Straight quotes look the same at both ends, but
 * `"-"*20` is a product and `"**Text**"` is bold.
 */
class ScopeTracker {
  private readonly input: string;
  private readonly open: Scope[] = [{ closer: "", parent: null, end: Infinity }];

  constructor(input: string) {
    this.input = input;
  }

  current(): Scope {
    return this.open[this.open.length - 1]!;
  }

  /** Whether the straight quote `ch` was started but not ended yet. */
  isQuoteOpen(ch: string): boolean {
    return this.open.some((scope) => scope.closer === ch);
  }

  /** Has to be called for every character outside of code and links. */
  visit(index: number): void {
    const ch = this.input[index] ?? "";
    const closer = BRACKET_CLOSERS[ch];
    if (closer !== undefined) {
      this.start(closer);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      this.close(ch, index);
    } else if (ch === "„") {
      this.start('"'); // often closed by a straight quote
    } else if (ch === "“" || ch === "”") {
      this.close('"', index);
    } else if (STRAIGHT_QUOTE_RE.test(ch)) {
      // `geht's` and `f'(x)` contain an apostrophe and `5"` a unit, but `f'...'` is a string.
      const next = this.input[index + 1] ?? "";
      const startsString =
        STRING_START_RE.test(this.input.slice(index + 1, index + 3)) &&
        STRING_PREFIX_RE.test(this.input.slice(Math.max(0, index - 3), index));
      const afterWord =
        (ch === "'" ? WORD_RE : /\d/).test(this.input[index - 1] ?? "") && !startsString;
      const isApostrophe = ch === "'" && afterWord && WORD_RE.test(next);
      if (this.isQuoteOpen(ch) && !isApostrophe) {
        this.close(ch, index);
      } else if (!afterWord) {
        this.start(ch);
      }
    }
  }

  private start(closer: string): void {
    if (this.open.length < MAX_SCOPES) {
      this.open.push({ closer, parent: this.current(), end: Infinity });
    }
  }

  private close(closer: string, index: number): void {
    const start = this.open.findLastIndex((scope) => scope.closer === closer);
    if (start > 0) {
      // Pairs inside that are still open were none, as in `(Rock 'n Roll)`.
      this.open[start]!.end = index;
      this.open.length = start;
    }
  }
}

// Whether the asterisks belong to `/*`, `*/`, `<*>`, `"*"` or a path such as `/*.java`.
function isSymbolPart(input: string, start: number, end: number): boolean {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  if (before === after && /[^\p{L}\p{N}_\s`]/u.test(before)) {
    return true;
  }
  const slashEndsWord = /[^\s([{<"'„,;]/.test(input[start - 2] ?? "");
  const wordFollowsSlash = /[^\s)\]}>"'“”.,;:!?]/.test(input[end + 1] ?? "");
  // `src/*` and `src/*.java`, but `**src/**.` is bold.
  const isWildcard = end - start === 1 && /^[\s.]?$/.test(after);
  return (
    (before === "/" && (isWildcard || !slashEndsWord)) ||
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
  scopes: ScopeTracker,
): EmphasisMarker {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  const quoteBefore = STRAIGHT_QUOTE_RE.test(before);
  const quoteAfter = STRAIGHT_QUOTE_RE.test(after);
  const followsOperand = OPERAND_END_RE.test(before) || (quoteBefore && !scopes.isQuoteOpen(before));
  const precedesOperand =
    OPERAND_START_RE.test(input.slice(end, end + 2)) || (quoteAfter && !scopes.isQuoteOpen(after));
  const followsText = /[^\s([{<„]/.test(before) && !(quoteBefore && scopes.isQuoteOpen(before));
  // `**>= 50**` is bold, but `(**)` and `„**“` are symbols.
  const isEnclosed = /^(?:\(\)|\[\]|\{\}|<>|„[“”]|[([{<„][,;])$/.test(before + after);
  const precedesText =
    (end - start === 1 ? /[^\s)\]},;]/ : /\S/).test(after) &&
    !/^=\s/.test(input.slice(end, end + 2)) && // `x *= 2`
    !isEnclosed &&
    !(quoteAfter && scopes.isQuoteOpen(after));
  const isLiteral = isSymbolPart(input, start, end);
  return {
    type: "marker",
    length: end - start,
    ends: [],
    starts: [],
    unused: end - start,
    isLiteral,
    position: start,
    scope: scopes.current(),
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
  const scopes = new ScopeTracker(input);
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
    BOLD_SYMBOLS_RE.lastIndex = i;
    const symbols = /[^\s(„]/.test(input[i - 1] ?? "") ? undefined : BOLD_SYMBOLS_RE.exec(input)?.[1];
    if (symbols !== undefined) {
      tokens.push({ type: "bold", children: [{ type: "text", value: symbols }] });
      i += symbols.length + 4;
      continue;
    }
    if (ch === "*") {
      const start = i;
      while (input[i] === "*") {
        i += 1;
      }
      const length = i - start;
      if (length <= 3) {
        tokens.push(classifyMarker(input, start, i, scopes));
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

    scopes.visit(i);
    appendNode(tokens, { type: "text", value: ch });
    i += 1;
  }
  return tokens;
}

/** Innermost pair around the marker; brackets and quotes that are never closed do not count. */
function closedScope(marker: EmphasisMarker): Scope {
  let scope = marker.scope;
  while (scope.end === Infinity && scope.parent !== null) {
    scope = scope.parent;
  }
  return scope;
}

/** Pairs start and end markers. An end marker belongs to the nearest start it fits. */
function matchMarkers(tokens: readonly InlineToken[]): void {
  let open: EmphasisMarker[] = [];

  for (const token of tokens) {
    if (token.type !== "marker") {
      continue;
    }
    while (open.length > 0 && closedScope(open.at(-1)!).end < token.position) {
      open.pop();
    }
    const scope = closedScope(token);
    while (token.canEnd && token.unused > 0) {
      const isBold = token.unused === 2 || (token.unused === 3 && open.at(-1)?.unused !== 1);
      const index = open.findLastIndex(
        (start) => (isBold ? start.unused >= 2 : start.unused !== 2) && closedScope(start) === scope,
      );
      const start = open[index];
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
      open.push(token);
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
    end.unused < end.length ||
    end.isLiteral
  ) {
    return false;
  }
  const textAfter = next?.type === "text" ? next.value : "";
  if (marker.canStart) {
    return (
      end.length >= marker.length &&
      (word?.type === "code" || (word?.type === "text" && WORD_RE.test(word.value))) &&
      // `*p*2`, `*p*-1` and `[*a*n]` are calculations.
      !/^[-+.]?\p{N}/u.test(textAfter) &&
      !(marker.length === 1 && marker.scope.closer !== "")
    );
  }
  const previous = tokens[index - 1];
  // Two letters or more in every part, because `a**b**c` is a power.
  return (
    !insideBold &&
    marker.length === 2 &&
    end.length === 2 &&
    previous?.type === "text" &&
    /\p{L}{2}$/u.test(previous.value) &&
    word?.type === "text" &&
    /^\p{L}{2,}$/u.test(word.value) &&
    (end.canEnd || /^\p{L}{2}/u.test(textAfter))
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

const HEADING_RE = /^ {0,3}(#{1,3})\s+(.+)$/;
const UNORDERED_ITEM_RE = /^\s*[-*]\s+(.+)$/;
const ORDERED_ITEM_RE = /^\s*(\d{1,9})\.\s+(.+)$/;
/** Opening fence with an optional language and title, as in `` ```python title="a.py" ``. */
const FENCE_RE = /^(`{3,}|~{3,})([^`~]*)$/;
/** A code fence may open directly after list markers, as in `` 1. ```python ``. */
const FENCE_IN_ITEM_RE = /^\s*(?:(?:[-*]|\d{1,9}\.)\s+)*(`{3,}|~{3,})[^`~]*$/;
/** A code block ends at a line that consists of its fence: `` ```x``` `` inside of it is code. */
function isClosingFence(trimmed: string, fence: string): boolean {
  return trimmed.startsWith(fence) && trimmed.replaceAll(fence[0]!, "") === "";
}

/** Sub-tasks such as `a) …` and `1) …` start on their own line. */
const SUBTASK_LINE_RE = /^\s*(?:[a-zA-Z]|\d{1,3})\)\s+\S/;
// `>=` and the Python prompt `>>>` at the start of a line are content, not quote markers.
const QUOTE_RE = /^\s*>(?!>?=|>>)\s?(.*)$/;

/** Returns the content of a `> quoted` line, or `null` if the line is not a quote. */
function matchQuoteLine(line: string): string | null {
  return QUOTE_RE.exec(line)?.[1] ?? null;
}

/**
 * Whether `line` is indented far enough to belong to the item whose marker is on `markerLine`.
 */
function isListItemContinuation(line: string, markerLine: string): boolean {
  return indentWidth(line) >= indentWidth(markerLine) + 2;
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

/** Removes up to `width` columns of indentation; tabs that are not cut apart stay tabs. */
function stripIndent(line: string, width: number): string {
  let column = 0;
  let i = 0;
  for (; column < width && (line[i] === " " || line[i] === "\t"); i += 1) {
    column += line[i] === "\t" ? 4 - (column % 4) : 1;
  }
  return " ".repeat(Math.max(0, column - width)) + line.slice(i);
}

/** Smallest indentation of all lines that are not blank, but not more than `maxWidth`. */
function sharedIndent(lines: readonly string[], maxWidth = Infinity): number {
  return lines.reduce(
    (width, line) => (line.trim().length === 0 ? width : Math.min(width, indentWidth(line))),
    maxWidth,
  );
}

interface ListItemLine {
  readonly line: string;
  readonly kind: "text" | "code" | "fence_end";
}

/** Removes the indentation of the item. Code that is indented less keeps its shape. */
function dedentItemBody(body: readonly ListItemLine[], maxWidth: number): string[] {
  const linesOf = (part: readonly ListItemLine[]): string[] => part.map(({ line }) => line);
  const width = sharedIndent(linesOf(body.filter(({ kind }) => kind === "text")), maxWidth);
  const result: string[] = [];
  for (let start = 0, end = 0; start < body.length; start = end) {
    const { kind } = body[start]!;
    for (end = start + 1; kind === "code" && body[end]?.kind === kind; ) {
      end += 1;
    }
    const lines = linesOf(body.slice(start, end));
    const blockWidth = kind === "code" ? sharedIndent(lines, width) : width;
    result.push(...lines.map((line) => stripIndent(line, blockWidth)));
  }
  return result;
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
  return isPlainTextLine(line) && !SUBTASK_LINE_RE.test(line);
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
): { readonly body: readonly ListItemLine[]; readonly next: number } {
  const body: ListItemLine[] = [];
  const markerLine = lines[markerIndex] ?? "";
  let fence = FENCE_IN_ITEM_RE.exec(markerLine)?.[1];
  let end = markerIndex + 1;
  for (let i = end; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    let kind: ListItemLine["kind"] = "text";
    if (fence !== undefined) {
      kind = isClosingFence(trimmed, fence) ? "fence_end" : "code";
      fence = kind === "code" ? fence : undefined;
    } else if (trimmed.length === 0) {
      body.push({ line, kind });
      continue;
    } else if (isListItemContinuation(line, markerLine)) {
      fence = FENCE_IN_ITEM_RE.exec(line)?.[1];
    } else {
      break;
    }
    body.push({ line, kind });
    end = i + 1;
  }
  return { body: body.slice(0, end - markerIndex - 1), next: end };
}

/** Text of a heading, paragraph or list item as written, without the marker of the block. */
export interface MarkdownTextBlock {
  readonly type: "heading" | "paragraph" | "item";
  /** Visible number of an item in an ordered list, such as `2.`. */
  readonly label: string;
  readonly headingLevel: number;
  /** Empty for an item that starts with another block, as in `1. > quote`. */
  readonly lines: readonly string[];
  /** Line of the source, counted from 1. */
  readonly lineNumber: number;
}

interface BlockContext {
  readonly depth: number;
  /** Line number of the first line that is parsed. */
  readonly firstLine: number;
  /** Collects the text blocks in the order of the source. */
  readonly textBlocks: MarkdownTextBlock[];
}

function parseListItem(
  itemText: string,
  textColumn: number,
  label: string,
  body: readonly ListItemLine[],
  context: BlockContext,
): MarkdownListItem {
  // Code, quotes and sub-lists may start on the marker line: `1. > Zitat`. The lines below keep
  // their indentation relative to that block.
  const startsWithText = isPlainTextLine(itemText);
  const lines = [itemText, ...dedentItemBody(body, startsWithText ? Infinity : textColumn)];
  let textEnd = startsWithText ? 1 : 0;
  while (textEnd > 0 && textEnd < lines.length && continuesParagraph(lines[textEnd] ?? "")) {
    textEnd += 1;
  }
  const textLines = lines.slice(0, textEnd);
  const { depth, firstLine, textBlocks } = context;
  textBlocks.push({ type: "item", label, headingLevel: 0, lines: textLines, lineNumber: firstLine });
  return [
    ...parseTextLines(textLines),
    ...parseBlocks(lines.slice(textEnd), {
      depth: depth + 1,
      firstLine: firstLine + textEnd,
      textBlocks,
    }),
  ];
}

/**
 * Parses a restricted, XSS-safe Markdown subset into block AST nodes.
 */
export function parseSafeMarkdown(source: string): MarkdownBlockNode[] {
  return parseDocument(source).blocks;
}

/** Lists the text of all blocks in the order in which `parseSafeMarkdown` shows them; code is left out. */
export function listMarkdownTextBlocks(source: string): readonly MarkdownTextBlock[] {
  return parseDocument(source).textBlocks;
}

function parseDocument(source: string): {
  readonly blocks: MarkdownBlockNode[];
  readonly textBlocks: readonly MarkdownTextBlock[];
} {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const textBlocks: MarkdownTextBlock[] = [];
  return { blocks: parseBlocks(lines, { depth: 0, firstLine: 1, textBlocks }), textBlocks };
}

function parseBlocks(lines: readonly string[], context: BlockContext): MarkdownBlockNode[] {
  const { depth, firstLine, textBlocks } = context;
  const parseParagraph = (start: number, end: number): MarkdownBlockNode => {
    const textLines = lines.slice(start, end);
    textBlocks.push({
      type: "paragraph",
      label: "",
      headingLevel: 0,
      lines: textLines,
      lineNumber: firstLine + start,
    });
    return { type: "paragraph", children: parseTextLines(textLines) };
  };
  if (depth > MAX_NESTING) {
    return lines.some((line) => line.trim().length > 0) ? [parseParagraph(0, lines.length)] : [];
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
      const fence = fenceMatch[1] ?? "";
      const language = /^[\w+#.-]*/.exec((fenceMatch[2] ?? "").trim())?.[0] ?? "";
      const fenceStart = i;
      i += 1;
      while (i < lines.length && !isClosingFence((lines[i] ?? "").trim(), fence)) {
        i += 1;
      }
      // The fence line takes part so that only its own indentation is removed from the code.
      const indent = sharedIndent(lines.slice(fenceStart, i));
      const code = lines.slice(fenceStart + 1, i).map((codeLine) => stripIndent(codeLine, indent));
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
      textBlocks.push({
        type: "heading",
        label: "",
        headingLevel: level,
        lines: [content],
        lineNumber: firstLine + i,
      });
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
      const quoteStart = i;
      while (i < lines.length) {
        const content = matchQuoteLine(lines[i] ?? "");
        if (content === null) {
          break;
        }
        quoted.push(content);
        i += 1;
      }
      blocks.push({
        type: "quote",
        children: parseBlocks(quoted, {
          depth: depth + 1,
          firstLine: firstLine + quoteStart,
          textBlocks,
        }),
      });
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
        const { body, next } = collectListItemBody(lines, markerIndex);
        const textColumn = indentWidth(markerLine.slice(0, -itemText.length).replace(/\S/g, " "));
        const label = ordered ? `${start + items.length}.` : "";
        items.push(
          parseListItem(itemText, textColumn, label, body, {
            depth,
            firstLine: firstLine + markerIndex,
            textBlocks,
          }),
        );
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
    blocks.push(parseParagraph(paraStart, i));
  }

  return blocks;
}
