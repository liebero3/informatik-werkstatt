/**
 * Pure, clean-room Markdown AST parser for `<SafeMarkdown>`.
 * Zero `innerHTML`, zero raw HTML passthrough, strict URL protocol allowlist.
 *
 * Rule set (based on the public CommonMark specification, https://spec.commonmark.org):
 *
 * Inline
 * 1. Code spans are recognised first and nothing inside them is formatted. A run of backticks ends
 *    at the next run of the same length. One space at both ends belongs to the markers. This holds in
 *    the address of a link as well, so a `)` in a code span does not end it.
 * 2. `\*` is a literal asterisk. Every other backslash is ordinary text.
 * 3. `[label](url)` is a link if the address is allowed, otherwise only the label is shown.
 * 4. `*` and `**` follow the delimiter-run rules of CommonMark: left- and right-flanking runs, an
 *    end marker pairs with the nearest fitting start marker, rule of three. The one deviation: a run
 *    between two characters that are neither whitespace nor punctuation stays literal, as CommonMark
 *    defines it for `_`. So `2*3*4` and `a**b` stay intact, and `**P**redict` is not formatted.
 * 5. `_` and everything that finds no partner stays literal text. To bound the work, at most 16 start
 *    markers wait for their end at a time (the oldest becomes text), and longer runs are literal.
 * There are no rules for code outside of code spans: `f(*a, b*)` is formatted like any other text.
 *
 * Blocks
 * 1. Code fences are recognised first and nothing inside them is parsed. A fence ends at a line that
 *    consists of at least as many of its characters, and may start directly behind a list marker.
 * 2. Headings, rules (`---`), quotes, bullet lists (`-`, `*`, `+`) and numbered lists (`1.`) start a
 *    new block, also directly below a paragraph and directly behind a list marker (`1. > quote`).
 *    Headings of level 4 to 6 look like level 3. Four more columns of indentation make no heading.
 * 3. Lines that are indented at least two columns more than a list marker belong to its item. Blank
 *    lines do not end a list. A number that does not continue the list starts a new one.
 * 4. Sub-tasks such as `a)` and `1)` start a paragraph of their own.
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
  | { readonly type: "rule" }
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

/** Bounds the nesting of blocks and of open emphasis, e.g. for thousands of `> > >` or `*a **b`. */
const MAX_NESTING = 16;

/** A run of asterisks that may start or end emphasis. */
interface DelimiterRun {
  readonly type: "run";
  readonly length: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
}

type InlineToken = MarkdownInlineNode | DelimiterRun;

/** CommonMark counts symbols such as `+` or `=` as punctuation, and the edges of the text as whitespace. */
const PUNCTUATION_RE = /[\p{P}\p{S}]/u;

function readDelimiterRun(input: string, start: number, length: number): DelimiterRun {
  // By code point, because an emoji takes two characters.
  const before = [...input.slice(Math.max(0, start - 2), start)].at(-1) ?? " ";
  const after = [...input.slice(start + length, start + length + 2)][0] ?? " ";
  const isFlanking = (inner: string, outer: string): boolean =>
    /\S/.test(inner) && (!PUNCTUATION_RE.test(inner) || /\s/.test(outer) || PUNCTUATION_RE.test(outer));
  const isLeft = isFlanking(after, before);
  const isRight = isFlanking(before, after);
  return {
    type: "run",
    length,
    canOpen: isLeft && (!isRight || PUNCTUATION_RE.test(before)),
    canClose: isRight && (!isLeft || PUNCTUATION_RE.test(after)),
  };
}

/**
 * Finds the end marker of each run of backticks that has one, and every `)` outside of code spans.
 * Reads the input only twice, however many runs stay without an end marker.
 */
function findCodeSpans(input: string): {
  readonly closers: ReadonlyMap<number, number>;
  readonly parens: readonly number[];
} {
  const closers = new Map<number, number>();
  const nextRuns = new Map<number, number>();
  for (const { 0: run, index } of [...input.matchAll(/`+/g)].reverse()) {
    const close = nextRuns.get(run.length);
    if (close !== undefined) {
      closers.set(index, close);
    }
    nextRuns.set(run.length, index);
  }
  const parens: number[] = [];
  const pattern = /`+|\)/g;
  for (let match = pattern.exec(input); match !== null; match = pattern.exec(input)) {
    const close = closers.get(match.index);
    if (close !== undefined) {
      pattern.lastIndex = close + match[0].length;
    } else if (match[0] === ")") {
      parens.push(match.index);
    }
  }
  return { closers, parens };
}

/** Splits the input into text, code, links and runs of asterisks. */
function tokenizeInline(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const { closers, parens } = findCodeSpans(input);
  let nextParen = 0;
  /** Positions of the `[` tokens that may still start a link. */
  let openBrackets: number[] = [];
  const pattern = /\\\*|`+|\*+|[[\]]|[^\\`*[\]]+|\\/g;
  for (let match = pattern.exec(input); match !== null; match = pattern.exec(input)) {
    const value = match[0];
    const end = pattern.lastIndex;
    if (value === "\\*") {
      tokens.push({ type: "text", value: "*" });
      continue;
    }
    if (value.startsWith("*")) {
      tokens.push(readDelimiterRun(input, match.index, value.length));
      continue;
    }
    if (value.startsWith("`")) {
      const close = closers.get(match.index);
      if (close !== undefined) {
        const code = input.slice(end, close);
        const isPadded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
        tokens.push({ type: "code", value: isPadded ? code.slice(1, -1) : code });
        pattern.lastIndex = close + value.length;
        continue;
      }
    }
    if (value === "]") {
      const open = openBrackets.pop();
      while (parens[nextParen]! < end) {
        nextParen += 1;
      }
      const close = input[end] === "(" ? parens[nextParen] : undefined;
      if (open !== undefined && close !== undefined) {
        const children = resolveEmphasis(tokens.splice(open).slice(1));
        const href = sanitizeLinkUrl(input.slice(end + 1, close));
        // Unsafe protocol rejected: render only the plain label, never a clickable link.
        if (href === null) {
          children.forEach((node) => tokens.push(node));
        } else {
          tokens.push({ type: "link", href, children });
        }
        openBrackets = []; // Links do not contain other links.
        pattern.lastIndex = close + 1;
        continue;
      }
    }
    if (value === "[") {
      openBrackets.push(tokens.length);
    }
    tokens.push({ type: "text", value });
  }
  return tokens;
}

function appendNode(target: MarkdownInlineNode[], node: MarkdownInlineNode): void {
  const last = target.at(-1);
  if (node.type === "text" && last?.type === "text") {
    target[target.length - 1] = { type: "text", value: last.value + node.value };
  } else {
    target.push(node);
  }
}

/** Whether two runs may pair, including the "rule of three" of CommonMark. */
function isPair(opener: DelimiterRun, closer: DelimiterRun): boolean {
  return (
    !(opener.canClose || closer.canOpen) ||
    (opener.length + closer.length) % 3 !== 0 ||
    (opener.length % 3 === 0 && closer.length % 3 === 0)
  );
}

/** Pairs the runs of asterisks and builds the nodes between them. */
function resolveEmphasis(tokens: readonly InlineToken[]): MarkdownInlineNode[] {
  const root: MarkdownInlineNode[] = [];
  /** Runs that wait for an end marker, each with the nodes after it. */
  const open: { readonly run: DelimiterRun; unused: number; nodes: MarkdownInlineNode[] }[] = [];
  const add = (node: MarkdownInlineNode, depth = open.length): void =>
    appendNode(open[depth - 1]?.nodes ?? root, node);
  const addAsterisks = (count: number, depth = open.length): void => {
    if (count > 0) {
      add({ type: "text", value: "*".repeat(count) }, depth);
    }
  };
  /** Turns the open runs from `index` on into text because they have no end marker. */
  const dissolve = (index: number): void => {
    for (const { unused, nodes } of open.splice(index)) {
      addAsterisks(unused);
      nodes.forEach((node) => add(node));
    }
  };

  for (const token of tokens) {
    if (token.type !== "run") {
      add(token);
      continue;
    }
    if (token.length > MAX_NESTING) {
      addAsterisks(token.length);
      continue;
    }
    let unused = token.length;
    while (token.canClose && unused > 0) {
      const index = open.findLastIndex(({ run }) => isPair(run, token));
      const start = open[index];
      if (start === undefined) {
        break;
      }
      dissolve(index + 1);
      const width = Math.min(2, start.unused, unused);
      const node = { type: width === 2 ? "bold" : "italic", children: start.nodes } as const;
      unused -= width;
      start.unused -= width;
      start.nodes = [node];
      if (start.unused === 0) {
        open.pop();
        add(node);
      }
    }
    if (token.canOpen && unused > 0) {
      open.push({ run: token, unused, nodes: [] });
    } else {
      addAsterisks(unused);
    }
    if (open.length > MAX_NESTING) {
      // The oldest run becomes text.
      const { unused: count, nodes } = open.shift()!;
      addAsterisks(count, 0);
      nodes.forEach((node) => add(node, 0));
    }
  }
  dissolve(0);
  return root;
}

/** Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`). */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  return resolveEmphasis(tokenizeInline(input));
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
        case "rule":
          return " ";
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

/** Visible text of inline Markdown without its formatting markers. */
export function inlineMarkdownToText(input: string): string {
  return nodesToText(parseInlineMarkdown(input));
}

/** Visible text of a whole Markdown document on a single line, e.g. for previews. */
export function markdownToText(source: string): string {
  return nodesToText(parseSafeMarkdown(source)).replace(/\s+/g, " ").trim();
}

const FENCE_RE = /^(\s*(?:(?:[-*+]|\d{1,9}\.)\s+)*)(?:(`{3,})([^`]*)|(~{3,})(.*))$/;
const HEADING_RE = /^\s*(#{1,6})\s+(\S.*)$/;
const RULE_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
// `>= 50` and the Python prompt `>>>` at the start of a line are content.
const QUOTE_RE = /^\s*>(?!=|>>)\s?(.*)$/;
const BULLET_ITEM_RE = /^(\s*[-*+]\s+)(\S.*)$/;
const ORDERED_ITEM_RE = /^(\s*\d{1,9}\.\s+)(\S.*)$/;
const SUBTASK_RE = /^\s*(?:[a-zA-Z]|\d{1,3})\)\s+\S/;

type CodeBlock = Extract<MarkdownBlockNode, { readonly type: "code_block" }>;

/** A line of the source, or a whole code block at the line of its opening fence. */
interface SourceLine {
  readonly text: string;
  /** Counted from 1. */
  readonly lineNumber: number;
  readonly code?: CodeBlock;
}

/** Text of a heading, paragraph or list item as written, without the marker of the block. */
export interface MarkdownTextBlock {
  readonly type: "heading" | "paragraph" | "item";
  /** Visible number of an item in an ordered list, such as `2.`. */
  readonly label: string;
  readonly headingLevel: number;
  readonly lines: readonly string[];
  /** Line of the source, counted from 1. */
  readonly lineNumber: number;
}

interface BlockContext {
  readonly depth: number;
  /** Column at which the content of the surrounding list item starts. */
  readonly indent: number;
  /** Collects the text blocks in the order of the source. */
  readonly textBlocks: MarkdownTextBlock[];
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

/** Replaces a list marker by spaces, so that the text behind it keeps its column. */
function blankOut(marker: string): string {
  return " ".repeat(indentWidth(marker.replace(/\S/g, " ")));
}

/** Removes `width` columns of indentation; tabs that are not cut apart stay tabs. */
function stripIndent(line: string, width: number): string {
  let column = 0;
  let i = 0;
  for (; column < width && /[ \t]/.test(line[i] ?? ""); i += 1) {
    column += line[i] === "\t" ? 4 - (column % 4) : 1;
  }
  return " ".repeat(Math.max(0, column - width)) + line.slice(i);
}

/** Joins each code block to one entry, so that no later step looks at the code. */
function joinCodeBlocks(lines: readonly SourceLine[]): SourceLine[] {
  const result: SourceLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const [, prefix = "", backticks, info, tildes, tildeInfo] = FENCE_RE.exec(line.text) ?? [];
    const fence = backticks ?? tildes;
    if (fence === undefined) {
      result.push(line);
      continue;
    }
    const isClosing = (text: string): boolean =>
      text.startsWith(fence) && text.replaceAll(fence[0]!, "") === "";
    const code: string[] = [];
    for (i += 1; i < lines.length && !isClosing(lines[i]!.text.trim()); i += 1) {
      code.push(lines[i]!.text);
    }
    // Code that is indented less than its fence keeps its shape.
    const indent = code.reduce(
      (width, text) => (text.trim() === "" ? width : Math.min(width, indentWidth(text))),
      blankOut(prefix).length,
    );
    const language = /^[\w+#.-]*/.exec((info ?? tildeInfo ?? "").trim())?.[0] ?? "";
    const value = code.map((text) => stripIndent(text, indent)).join("\n");
    result.push({ ...line, code: { type: "code_block", language, code: value } });
  }
  return result;
}

function parseDocument(source: string): {
  readonly blocks: MarkdownBlockNode[];
  readonly textBlocks: readonly MarkdownTextBlock[];
} {
  const lines = source.split(/\r\n?|\n/).map((text, index) => ({ text, lineNumber: index + 1 }));
  const textBlocks: MarkdownTextBlock[] = [];
  return { blocks: parseBlocks(joinCodeBlocks(lines), { depth: 0, indent: 0, textBlocks }), textBlocks };
}

/** Parses a restricted, XSS-safe Markdown subset into block AST nodes. */
export function parseSafeMarkdown(source: string): MarkdownBlockNode[] {
  return parseDocument(source).blocks;
}

/** Lists the text of all blocks in the order in which `parseSafeMarkdown` shows them; code is left out. */
export function listMarkdownTextBlocks(source: string): readonly MarkdownTextBlock[] {
  return parseDocument(source).textBlocks;
}

type LineKind = "blank" | "code" | "heading" | "rule" | "quote" | "bullet" | "ordered" | "text";

function classifyLine({ text, code }: SourceLine, { depth, indent }: BlockContext): LineKind {
  if (text.trim() === "") {
    return "blank";
  }
  if (code !== undefined && /^\s*[`~]/.test(text)) {
    return "code";
  }
  // Four more columns are indented text such as `    # comment`.
  if (HEADING_RE.test(text) && indentWidth(text) < indent + 4) {
    return "heading";
  }
  if (RULE_RE.test(text)) {
    return "rule";
  }
  if (depth < MAX_NESTING) {
    if (QUOTE_RE.test(text)) {
      return "quote";
    }
    if (BULLET_ITEM_RE.test(text)) {
      return "bullet";
    }
    if (ORDERED_ITEM_RE.test(text)) {
      return "ordered";
    }
  }
  return "text";
}

function parseBlocks(lines: readonly SourceLine[], context: BlockContext): MarkdownBlockNode[] {
  const { depth, textBlocks } = context;
  const blocks: MarkdownBlockNode[] = [];
  const kindAt = (index: number): LineKind | undefined =>
    index < lines.length ? classifyLine(lines[index]!, context) : undefined;
  let i = 0;

  while (i < lines.length) {
    const start = i;
    const { text, lineNumber, code } = lines[i]!;
    const kind = kindAt(i);
    i += 1;
    switch (kind) {
      case "code":
        blocks.push(code!);
        break;
      case "rule":
        blocks.push({ type: "rule" });
        break;
      case "heading": {
        const [, hashes = "", content = ""] = HEADING_RE.exec(text) ?? [];
        const level = Math.min(3, hashes.length) as 1 | 2 | 3;
        textBlocks.push({ type: "heading", label: "", headingLevel: level, lines: [content], lineNumber });
        blocks.push({ type: "heading", level, children: parseInlineMarkdown(content.trim()) });
        break;
      }
      case "quote": {
        while (kindAt(i) === "quote") {
          i += 1;
        }
        const quoted = lines
          .slice(start, i)
          .map((line) => ({ text: QUOTE_RE.exec(line.text)?.[1] ?? "", lineNumber: line.lineNumber }));
        const children = parseBlocks(joinCodeBlocks(quoted), { depth: depth + 1, indent: 0, textBlocks });
        blocks.push({ type: "quote", children });
        break;
      }
      case "bullet":
      case "ordered": {
        const list = parseList(lines, start, kind, context);
        blocks.push(list.block);
        i = list.next;
        break;
      }
      case "text": {
        while (kindAt(i) === "text" && !SUBTASK_RE.test(lines[i]!.text)) {
          i += 1;
        }
        const textLines = lines.slice(start, i).map((line) => line.text.trim());
        textBlocks.push({ type: "paragraph", label: "", headingLevel: 0, lines: textLines, lineNumber });
        blocks.push({ type: "paragraph", children: parseInlineMarkdown(textLines.join(" ")) });
        break;
      }
      default: // Blank lines only separate blocks.
    }
  }
  return blocks;
}

/** Parses the list that starts at `lines[index]`. */
function parseList(
  lines: readonly SourceLine[],
  index: number,
  kind: "bullet" | "ordered",
  context: BlockContext,
): { readonly block: MarkdownBlockNode; readonly next: number } {
  const ordered = kind === "ordered";
  const items: MarkdownListItem[] = [];
  let start = 1;
  let previousNumber = 0;
  let next = index;
  for (let i = index; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineKind = classifyLine(line, context);
    if (lineKind === "blank") {
      continue; // Blank lines between items do not end the list.
    }
    if (lineKind !== kind) {
      break;
    }
    const marker = (ordered ? ORDERED_ITEM_RE : BULLET_ITEM_RE).exec(line.text)?.[1] ?? "";
    if (ordered) {
      const number = parseInt(marker, 10);
      if (items.length === 0) {
        start = number;
      } else if (number !== previousNumber + 1 && number !== previousNumber) {
        break; // Restarted or skipped numbers begin a new list so that they show as written.
      }
      previousNumber = number;
    }
    // Blank lines belong to the item only if more of it follows.
    next = i + 1;
    for (let j = next; j < lines.length; j += 1) {
      const { text } = lines[j]!;
      if (text.trim() !== "") {
        if (indentWidth(text) < indentWidth(marker) + 2) {
          break;
        }
        next = j + 1;
      }
    }
    const firstLine = { ...line, text: blankOut(marker) + line.text.slice(marker.length) };
    const label = ordered ? `${start + items.length}.` : "";
    items.push(parseListItem([firstLine, ...lines.slice(i + 1, next)], label, context));
    i = next - 1;
  }
  return { block: { type: "list", ordered, ...(ordered && start !== 1 ? { start } : {}), items }, next };
}

function parseListItem(
  lines: readonly SourceLine[],
  label: string,
  { depth, textBlocks }: BlockContext,
): MarkdownListItem {
  const { text, lineNumber } = lines[0]!;
  const firstText = textBlocks.length;
  const blocks = parseBlocks(lines, { depth: depth + 1, indent: indentWidth(text), textBlocks });
  // The number belongs to the text behind it, also in `1. > quote`.
  const textBlock = textBlocks[firstText];
  if (textBlock?.lineNumber === lineNumber) {
    textBlocks[firstText] = {
      ...textBlock,
      type: textBlock.type === "paragraph" ? "item" : textBlock.type,
      label: `${label} ${textBlock.label}`.trim(),
    };
  }
  const [first, ...others] = blocks;
  return first?.type === "paragraph" ? [...first.children, ...others] : blocks;
}
