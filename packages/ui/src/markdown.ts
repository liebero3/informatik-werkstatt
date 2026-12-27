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

/** Start of an operand: a word, bracket or number, but not the exponent in `*n*²`. */
const OPERAND_START_RE = /^(?:[\p{L}_([]|[-+.]?\p{Nd})/u;
/** End of an operand: a word or bracket. */
const OPERAND_END_RE = /[\p{L}\p{N}_)\]]$/u;
const WORD_RE = /^[\p{L}\p{N}_]+$/u;

/** Bounds the nesting for input such as thousands of `> > > >`, `((((` or `*a **b *c`. */
const MAX_NESTING = 16;

const BRACKET_CLOSERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/**
 * Complete strings by their opening quote. Escaped quotes, code and the apostrophe in `geht's`
 * do not end them. The limited length keeps the search fast when quotes are never closed.
 */
const STRING_RES: Readonly<Record<string, readonly RegExp[]>> = {
  '"': [/"((?:\\.|`[^`]+`|[^"\\`]){0,400})"/y],
  "'": [/'((?:\\.|`[^`]+`|[^'\\`]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}])){0,400})'(?![\p{L}\p{N}(])/uy],
  "„": [/„((?:`[^`]+`|[^„“”`]){0,400})[“”]/y, /„((?:`[^`]+`|[^„“”"`]){0,400})"/y],
  "“": [/“((?:`[^`]+`|[^„“”`]){0,400})”/y],
};
/** Interval that is open on one or both sides: `[0, 1)`, `(0; 1]` or `]0, 1[`. */
const INTERVAL_RE =
  /(?<![\p{L}\p{N}_)\]])(?:\[(?=[^\])]*[)[])|\((?=[^\])]*\])|\])[^\s()[\]{}*`"';]{1,20}[,;]\s?[^\s()[\]{}*`"';]{1,20}[)[\]]/uy;
/** Python string prefix such as in `f'...'` and `rb'...'`. */
const STRING_PREFIX_RE = /(?<![\p{L}\p{N}_])[bfr]{1,2}$/u;
/** A passage without further asterisks, except in code and bold text: `*z. B.*` or `*Das ist **neu**.*`. */
const PASSAGE_RE = /(\*{1,3})(?![\s*])((?:`[^`]+`|[^*`]|\*\*(?![\s*])[^*`]+(?<!\s)\*\*)+)(?<!\s)\1(?!\*)/y;
/** A bold passage may also contain operators and italic text: `**a) Nutze *x* oder 2*n**`. */
const BOLD_PASSAGE_RE = /(\*\*)(?![\s*])((?:`[^`]+`|[^*`]|(?<!\*)\*(?!\*(?!\*(?!\*))))+)(?<!\s)\1(?!\*)/y;
/** The bracket after `a`, `12`, `1a` or `ii` numbers a sub-task: `Teil a)`. */
const ENUMERATOR_RE = /(?:^|[^\s,]\s+)(?:\p{L}|\d{1,2}\p{L}?|[ivx]{2,4})$/u;
/** Further sub-tasks after the first one, as in `a), b)` and `a)–c)`. */
const NEXT_ENUMERATOR_RE = /[\s,/+–-](?:\p{L}|\d{1,2}\p{L}?|[ivx]{2,4})$/u;

/** One to three asterisks that may start or end bold (2) and italic (1) text. */
interface EmphasisMarker {
  readonly type: "marker";
  readonly length: number;
  canStart: boolean;
  canEnd: boolean;
  /** Widths of the emphasis that ends or starts here, in source order. */
  readonly ends: (1 | 2)[];
  readonly starts: (1 | 2)[];
  /** Asterisks that belong to no pair and stay visible. */
  unused: number;
}

/** Where markers stand: in brackets such as `f(…)` and `[…]`, in other brackets and strings, or outside. */
type EmphasisScope = "code" | "group" | "text";

/** A complete string or pair of brackets. Emphasis never crosses it: `f(*args) und *alle*`. */
interface InlineGroup {
  readonly type: "group";
  readonly isBracket: boolean;
  readonly nodes: readonly MarkdownInlineNode[];
}

type InlineToken = MarkdownInlineNode | InlineGroup | EmphasisMarker;

/** An open bracket and the tokens after it. */
interface Frame {
  readonly opener: string;
  readonly closer: string;
  /** Whether the bracket follows a name, as in `f(…)`. */
  readonly isCall: boolean;
  readonly tokens: InlineToken[];
}

function appendNode<T extends { readonly type: string }>(
  target: (T | MarkdownInlineNode)[],
  node: T | MarkdownInlineNode,
): void {
  const last = target.at(-1);
  if (node.type === "text" && "value" in node && last?.type === "text" && "value" in last) {
    target[target.length - 1] = { type: "text", value: last.value + node.value };
  } else {
    target.push(node);
  }
}

/** Returns the interval that starts at `index`, or an empty string. */
function matchInterval(input: string, index: number): string {
  INTERVAL_RE.lastIndex = index;
  return INTERVAL_RE.exec(input)?.[0] ?? "";
}

/** Returns the content of the string that starts at `index`, or `null` if there is none. */
function matchString(input: string, index: number): string | null {
  const quote = input[index] ?? "";
  const before = input.slice(Math.max(0, index - 3), index);
  const hasPrefix = quote === "'" && STRING_PREFIX_RE.test(before);
  // `5"` is a unit, `Jens'` ends with an apostrophe.
  if ((quote === '"' && /\d$/.test(before)) || (quote === "'" && !hasPrefix && /[\p{L}\p{N}_]$/u.test(before))) {
    return null;
  }
  for (const pattern of STRING_RES[quote] ?? []) {
    pattern.lastIndex = index;
    const content = pattern.exec(input)?.[1];
    if (content !== undefined) {
      // `f'(x)` is a derivative.
      return hasPrefix && before.endsWith("f") && content.startsWith("(") ? null : content;
    }
  }
  return null;
}

// Whether the asterisks belong to `/*`, `*/`, `<*>`, `|*|`, `java.util.*;` or a path such as `/*.java`.
function isSymbolPart(input: string, start: number, end: number): boolean {
  const before = input[start - 1] ?? "";
  const after = input[end] ?? "";
  if ((before === after && /[^\p{L}\p{N}_\s`()[\]{}]/u.test(before)) || before + after === "<>") {
    return true;
  }
  if (end - start === 1 && before === "." && /[,:;]/.test(after)) {
    return true;
  }
  const slashEndsWord = /[^\s([{<"'„,;]/.test(input[start - 2] ?? "");
  const wordFollowsSlash = /[^\s)\]}>"'“”.,;:!?]/.test(input[end + 1] ?? "");
  // `src/*` and `src/*.java`
  const isWildcard = end - start === 1 && /^[\s.]?$/.test(after);
  return (
    (before === "/" && (isWildcard || !slashEndsWord)) ||
    (after === "/" && !wordFollowsSlash) ||
    (/^[\s([{]?$/.test(before) && input.slice(end, end + 2) === "/*")
  );
}

/**
 * Whether the content of a passage stands on its own: no bracket or string starts or ends outside
 * of it. The brackets of sub-tasks such as `a)` do not count, except in a call such as `f(*a)`.
 */
function isSelfContained(content: string, isCall: boolean): boolean {
  if (/^[^\p{L}\p{N}\s]+$/u.test(content)) {
    return true; // `**(**`, `**"**`
  }
  const closers: string[] = [];
  let hasEnumerator = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    const before = content.slice(Math.max(0, i - 12), i);
    const quoted = matchString(content, i);
    const interval = matchInterval(content, i);
    if (interval !== "") {
      i += interval.length - 1;
    } else if (ch === "`") {
      i = Math.max(i, content.indexOf("`", i + 1));
    } else if (quoted !== null) {
      i += quoted.length + 1;
    } else if (/["„“”]/.test(ch) || (ch === "'" && /(?:^|[^\p{L}\p{N}])$/u.test(before))) {
      // `5"` is a unit, `geht's` and `u'` contain an apostrophe.
      if (ch !== '"' || !/\d$/.test(before)) {
        return false;
      }
    } else if (ch === "'" && STRING_PREFIX_RE.test(before) && /[^\s().,;:!?]/.test(content[i + 1] ?? " ")) {
      return false;
    } else if (ch in BRACKET_CLOSERS) {
      closers.push(BRACKET_CLOSERS[ch]!);
    } else if (ch === closers.at(-1)) {
      closers.pop();
    } else if (/[)\]}]/.test(ch)) {
      const pattern = hasEnumerator ? NEXT_ENUMERATOR_RE : ENUMERATOR_RE;
      if (ch !== ")" || isCall || !pattern.test(before)) {
        return false;
      }
      hasEnumerator = true;
    }
  }
  return closers.length === 0;
}

/** Whether the next marker in `rest` ends emphasis of this width, as in `*Kopiere src/* nach lib*`. */
function endsLater(rest: string, width: number): boolean {
  const text = rest.slice(0, 300).replace(/`[^`]+`/g, "x");
  for (const { 0: marker, index } of text.matchAll(/\*+/g)) {
    const before = text[index - 1] ?? " ";
    const after = text.slice(index + marker.length);
    const isOperator =
      after.startsWith("/") ||
      (/^\s/.test(after) ? /\s/.test(before) : OPERAND_END_RE.test(before) && OPERAND_START_RE.test(after));
    if (marker.length === width && !isOperator) {
      return !/[\s([{"'„‚»«‹–—]/.test(before) && /^(?:$|[\s.,:;!?)\]}"'“”«»…–—/-])/.test(after);
    }
  }
  return false;
}

/**
 * Reads bold or italic text that stands on its own, whatever surrounds it. Everything that could
 * be code, such as `*a*2` or `src/*.java`, is left to the rules for single markers.
 */
function matchPassage(input: string, index: number, isCall: boolean): { width: number; content: string } | null {
  const pattern = /^\*\*(?!\*)/.test(input.slice(index, index + 3)) ? BOLD_PASSAGE_RE : PASSAGE_RE;
  pattern.lastIndex = index;
  const [source = "", marker = "", content = ""] = pattern.exec(input) ?? [];
  const width = marker.length;
  const rest = input.slice(index + source.length);
  const before = input.slice(Math.max(0, index - 2), index);
  // `**Java**-21`, but not `*p*-1` or `**Berechne wert**-1**`
  const isHyphenated =
    /^-\d/.test(rest) && (width > 1 || !/^\p{L}$|\d$/u.test(content)) && !endsLater(rest, width);
  if (
    source === "" ||
    // Also `**a**/**b**`, `**a)**-**c)**` and `21-**SDK**`, but not `src/*.java`.
    !(
      /(?:^|[\s([{»›«‹‚–—]|(?:^|[\s*)])\/|\*-)$/.test(before) ||
      (width > 1 && /[\p{L}\p{N}][/:-]$/u.test(before))
    ) ||
    /^["'„“”`*]/.test(rest) ||
    (OPERAND_START_RE.test(rest) && !isHyphenated) ||
    (/\s/.test(content) && content.endsWith("/") && endsLater(rest, width)) ||
    // `/*x*/`, `**/**/*.java`
    (rest.startsWith("/") && (before.endsWith("/") || content.startsWith("/"))) ||
    // `**kwargs und /** Doku */`, `**= 2`
    /[\s([{»]\/$|^=\s/.test(content) ||
    // `*b **c***`: the last asterisk belongs to the text around the passage.
    (width === 2 && content.endsWith("*") && !/(?:^|[\s(])\*(?![\s*])(?:`[^`]+`|[^*`])+(?<!\s)\*$/.test(content))
  ) {
    return null;
  }
  if (width === 1) {
    const isCode =
      // `*, t.*`, `*.java und Main*`, `*/*`, `*p; import java.util.*`
      /^(?:[)},;/]|\](?![\d-])|\.\p{L})|\b(?:import\s(?:static\s)?\w+(?:\.\w+)+|SELECT\s(?:[\w.]+,\s)*\w{1,2})\.$/u.test(content) ||
      // `*p und src/*.java`
      /^\.\p{L}/u.test(rest) ||
      // `/* siehe *a*/`
      rest === "/" ||
      (rest.startsWith("/") && /\/\*(?!\*\S|.*\*\/)/.test(input.slice(Math.max(0, index - 200), index)));
    if (isCode) {
      return null;
    }
  }
  return isSelfContained(content, isCall) ? { width, content } : null;
}

/** Splits the input into code, links, strings, brackets, emphasis markers and the text between them. */
function tokenizeInline(input: string): InlineToken[] {
  const root: Frame = { opener: "", closer: "", isCall: false, tokens: [] };
  const frames = [root];
  const add = (token: InlineToken): void => appendNode(frames.at(-1)!.tokens, token);
  /** Turns the brackets from `index` on into text because they are never closed. */
  const dissolveFrames = (index: number): void => {
    for (const { opener, tokens } of frames.splice(index)) {
      add({ type: "text", value: opener });
      tokens.forEach(add);
    }
  };
  const closeFrame = (closer: string): boolean => {
    const index = frames.findLastIndex((frame) => frame.closer === closer);
    if (index === -1) {
      return false;
    }
    dissolveFrames(index + 1);
    const { opener, isCall, tokens } = frames.pop()!;
    addGroup(opener, resolveEmphasis(tokens, isCall || opener !== "(" ? "code" : "group"), closer);
    return true;
  };
  const addGroup = (opener: string, content: readonly MarkdownInlineNode[], closer: string): void => {
    const nodes: MarkdownInlineNode[] = [{ type: "text", value: opener }];
    [...content, { type: "text", value: closer } as const].forEach((node) => appendNode(nodes, node));
    add({ type: "group", isBracket: opener in BRACKET_CLOSERS, nodes });
  };
  let i = 0;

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
      const passage = matchPassage(input, i, frames.at(-1)!.isCall);
      if (passage !== null) {
        const { width, content } = passage;
        let nodes = resolveEmphasis(tokenizeInline(content), "text");
        if (width > 1) {
          nodes = [{ type: "bold", children: nodes }];
        }
        nodes = width === 2 ? nodes : [{ type: "italic", children: nodes }];
        nodes.forEach(add);
        i += content.length + 2 * width;
        continue;
      }
      const start = i;
      while (input[i] === "*") {
        i += 1;
      }
      const length = i - start;
      if (length <= 3 && !isSymbolPart(input, start, i)) {
        add({ type: "marker", length, canStart: false, canEnd: false, ends: [], starts: [], unused: length });
      } else {
        add({ type: "text", value: "*".repeat(length) });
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
        const isIndex =
          OPERAND_END_RE.test(input[i - 1] ?? "") || frames.at(-1)!.tokens.at(-1)?.type === "code";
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

    const content = matchString(input, i);
    if (content !== null) {
      const end = i + content.length + 1;
      addGroup(ch, resolveEmphasis(tokenizeInline(content), "group"), input[end] ?? "");
      i = end + 1;
      continue;
    }

    const interval = matchInterval(input, i);
    if (interval !== "") {
      add({ type: "text", value: interval });
      i += interval.length;
      continue;
    }

    i += 1;
    const closer = BRACKET_CLOSERS[ch];
    if (closer !== undefined && frames.length <= MAX_NESTING) {
      const isCall = frames.at(-1)!.isCall || OPERAND_END_RE.test(input[i - 2] ?? "");
      frames.push({ opener: ch, closer, isCall, tokens: [] });
      continue;
    }
    if (!/[)\]}]/.test(ch) || !closeFrame(ch)) {
      add({ type: "text", value: ch });
    }
  }
  dissolveFrames(1);
  return root.tokens;
}

/**
 * Emphasis starts before text, but not after an operand, and ends after text, but not before an
 * operand. So `a * b`, `COUNT(*)`, `a**n`, `2*(a + b)` and `f(*a,*b)` keep their asterisks.
 */
function classifyMarker(marker: EmphasisMarker, previous?: InlineToken, next?: InlineToken): void {
  const before = previous?.type === "text" ? previous.value.slice(-1) : "";
  const after = next?.type === "text" ? next.value.slice(0, 2) : "";
  const followsOperand =
    previous?.type === "group" || previous?.type === "code" || OPERAND_END_RE.test(before);
  const precedesOperand = next?.type === "group" || next?.type === "code" || OPERAND_START_RE.test(after);
  // `*, x` and `*= 2` are code, `**, **` is not.
  const precedesText = !/^(?:\s|=\s)/.test(after) && !(marker.length === 1 && /^[)\]},;]/.test(after));
  marker.canStart = next !== undefined && precedesText && !followsOperand;
  // `**Achtung:**Text` is common although a space is missing.
  marker.canEnd = previous !== undefined && !/\s/.test(before) && (!precedesOperand || /[.:!?]/.test(before));
}

/** Pairs start and end markers. An end marker belongs to the nearest start it fits. */
function matchMarkers(tokens: readonly InlineToken[]): void {
  let open: EmphasisMarker[] = [];

  for (const token of tokens) {
    if (token.type !== "marker") {
      continue;
    }
    while (token.canEnd && token.unused > 0) {
      const isBold = token.unused === 2 || (token.unused === 3 && open.at(-1)?.unused !== 1);
      const index = open.findLastIndex(({ unused }) => (isBold ? unused >= 2 : unused !== 2));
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

/** Whether the text joined to `tokens[index - 1]` runs up to a space without another marker. */
function endsBeforeMarker(tokens: readonly InlineToken[], index: number): boolean {
  for (const token of tokens.slice(index, index + MAX_NESTING)) {
    if (token.type === "marker") {
      return false;
    }
    if (token.type === "text" && /\s/.test(token.value)) {
      return true;
    }
  }
  return true;
}

/**
 * Whether unpaired markers at `index` and `index + 2` surround a word or code span that is joined
 * to other text, such as `**P**redict`, `*f*(x)` or `Haus**auf**gabe`. With `onlyCertain` the
 * word must not look like an operand of a longer passage, such as `**a**n + 1**`.
 */
function surroundsJoinedWord(
  tokens: readonly InlineToken[],
  index: number,
  { onlyCertain, scope, insideBold }: { onlyCertain: boolean; scope: EmphasisScope; insideBold: boolean },
): boolean {
  const [marker, word, end, next] = tokens.slice(index, index + 4);
  if (
    marker?.type !== "marker" ||
    end?.type !== "marker" ||
    marker.unused < marker.length ||
    end.unused < end.length ||
    (word?.type !== "code" && word?.type !== "text")
  ) {
    return false;
  }
  const isWord = WORD_RE.test(word.value);
  const textAfter = next?.type === "text" ? next.value : "";
  if (marker.canStart) {
    const isLong = word.type === "code" || word.value.length > 1;
    const isCall = next?.type === "group" && next.isBracket && (isLong || marker.length === 1);
    // `*R*un`, `*Klasse*n` and `*f*(x)`, but not `*a*n`
    const looksLikeWord =
      end.length === marker.length && (isCall || (isLong ? /^\p{L}/u : /^\p{L}{2}/u).test(textAfter));
    const isJoined =
      end.length >= marker.length &&
      (word.type === "code" || isWord) &&
      // `*p*2`, `*p*-1` and `[*a*n]` are calculations.
      !/^[-+.]?\p{Nd}/u.test(textAfter) &&
      (marker.length > 1 || scope === "text" || (scope === "group" && looksLikeWord));
    if (!isJoined || !onlyCertain) {
      return isJoined;
    }
    return !end.canEnd && looksLikeWord && endsBeforeMarker(tokens, index + 3);
  }
  const previous = tokens[index - 1];
  // Two letters or more in every part, because `a**b**c` is a power.
  return (
    !onlyCertain &&
    !insideBold &&
    marker.length === 2 &&
    end.length === 2 &&
    previous?.type === "text" &&
    /\p{L}{2}$/u.test(previous.value) &&
    word.type === "text" &&
    /^\p{L}{2,}$/u.test(word.value) &&
    (end.canEnd || /^\p{L}{2}/u.test(textAfter))
  );
}

/** Pairs the markers at `index` and `index + 2` with each other. */
function pairJoinedWord(tokens: readonly InlineToken[], index: number): void {
  const start = tokens[index] as EmphasisMarker;
  const end = tokens[index + 2] as EmphasisMarker;
  start.starts.push(...(start.length === 3 ? ([1, 2] as const) : [start.length === 2 ? 2 : 1] as const));
  end.ends.push(...[...start.starts].reverse());
  end.unused -= start.length;
  start.unused = 0;
}

/** Builds the nodes of one level: the whole input or the content of one group. */
function resolveEmphasis(tokens: readonly InlineToken[], scope: EmphasisScope): MarkdownInlineNode[] {
  tokens.forEach((token, index) => {
    if (token.type === "marker") {
      classifyMarker(token, tokens[index - 1], tokens[index + 1]);
    }
  });
  for (let i = 0; i < tokens.length; i += 1) {
    if (surroundsJoinedWord(tokens, i, { onlyCertain: true, scope, insideBold: false })) {
      pairJoinedWord(tokens, i);
    }
  }
  matchMarkers(tokens);

  const root: MarkdownInlineNode[] = [];
  const open: { readonly width: 1 | 2; readonly nodes: MarkdownInlineNode[] }[] = [];
  const add = (node: MarkdownInlineNode): void => appendNode(open.at(-1)?.nodes ?? root, node);

  tokens.forEach((token, index) => {
    if (token.type === "group") {
      token.nodes.forEach(add);
      return;
    }
    if (token.type !== "marker") {
      add(token);
      return;
    }
    const insideBold = open.some(({ width }) => width === 2);
    if (surroundsJoinedWord(tokens, index, { onlyCertain: false, scope, insideBold })) {
      pairJoinedWord(tokens, index);
    }
    for (const width of token.ends) {
      const nodes = open.pop()?.nodes ?? [];
      add({ type: width === 2 ? "bold" : "italic", children: nodes });
    }
    if (token.unused > 0) {
      add({ type: "text", value: "*".repeat(token.unused) });
    }
    token.starts.forEach((width) => open.push({ width, nodes: [] }));
  });
  return root;
}

/**
 * Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`).
 * Unmatched delimiters and raw HTML tags remain literal text nodes.
 */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  return resolveEmphasis(tokenizeInline(input), "text");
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

/** Visible text of inline Markdown without its formatting markers; code stays unchanged. */
export function inlineMarkdownToText(input: string): string {
  return nodesToText(parseInlineMarkdown(input));
}

/** Visible text of a whole Markdown document on a single line, e.g. for previews. */
export function markdownToText(source: string): string {
  return nodesToText(parseSafeMarkdown(source)).replace(/\s+/g, " ").trim();
}

const HEADING_RE = /^ {0,3}(#{1,3})\s+(.+)$/;
/** Horizontal rule such as `---` or `* * *`. */
const RULE_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const UNORDERED_ITEM_RE = /^\s*[-*]\s+(.+)$/;
const ORDERED_ITEM_RE = /^\s*(\d{1,9})\.\s+(.+)$/;
/** Opening fence with an optional language and title, as in `` ```python title="a.py" ``. */
const FENCE_RE = /^(?:(`{3,})([^`]*)|(~{3,})((?:(?!~~~).)*))$/;
const ITEM_MARKERS_RE = /^\s*(?:(?:[-*]|\d{1,9}\.)\s+)*/;

function matchFence(line: string): { readonly fence: string; readonly info: string } | null {
  const match = FENCE_RE.exec(line.trim());
  return match === null ? null : { fence: match[1] ?? match[3] ?? "", info: (match[2] ?? match[4] ?? "").trim() };
}

/** Returns the fence of a code block that opens on this line, also after list markers. */
function openingFence(line: string): string | undefined {
  return matchFence(line.replace(ITEM_MARKERS_RE, ""))?.fence;
}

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
    matchFence(line) !== null ||
    HEADING_RE.test(line) ||
    RULE_RE.test(line) ||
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
  let fence = openingFence(markerLine);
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
      fence = openingFence(line);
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
    const fenceMatch = matchFence(line);
    if (fenceMatch !== null) {
      const { fence, info } = fenceMatch;
      const language = /^[\w+#.-]*/.exec(info)?.[0] ?? "";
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

    // Horizontal rule
    if (RULE_RE.test(line)) {
      blocks.push({ type: "rule" });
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
        if (match === null || RULE_RE.test(markerLine)) {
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
