/**
 * Zero-allocation TypedArray Java 21 Lexer with lossless trivia attachment,
 * GreenTokenPool flyweight interning, iPad smart-quote detection (`J019`),
 * and first-class comment directive extraction.
 */

import {
  buildLineIndex,
  type Diagnostic,
  type FileUri,
  type LineIndex,
  type TextSpan,
} from "../contracts/index.js";
import {
  diagInvalidLiteral,
  diagSmartQuote,
  diagUnexpectedChar,
  diagUnterminatedChar,
  diagUnterminatedComment,
  diagUnterminatedString,
} from "./diagnostics.js";
import { readTextLiteral, type TextLiteralKind } from "./literals.js";
import {
  GreenFlags,
  isTriviaKind,
  lookupKeyword,
  TokenKind,
  type GreenFlagBits,
} from "./token-kind.js";

/** Flat SoA TypedArray buffer produced during zero-alloc scanning. */
export interface TokenBuffer {
  readonly kinds: Uint16Array;
  readonly starts: Uint32Array;
  readonly ends: Uint32Array;
  readonly flags: Uint8Array;
  readonly length: number;
}

export interface TriviaPiece {
  readonly kind: TokenKind;
  readonly text: string;
  readonly flags: GreenFlagBits;
}

export interface GreenToken {
  readonly kind: TokenKind;
  readonly text: string;
  readonly leadingTrivia: readonly TriviaPiece[];
  readonly trailingTrivia: readonly TriviaPiece[];
  readonly fullWidth: number;
  readonly flags: GreenFlagBits;
}

export interface RegionDirective {
  readonly name: string;
  readonly span: TextSpan;
}

export interface ParsedDirectives {
  /** `true` when line 1 contains `// nicht zeigen` (case/whitespace-tolerant). */
  readonly optOutBeamer: boolean;
  /** Normalized, sorted, non-overlapping locked ranges from `@locked-*` / `@editable-*`. */
  readonly lockedRanges: readonly TextSpan[];
  /** Spans marked with `// @hidden-test`. */
  readonly hiddenTestSpans: readonly TextSpan[];
  /** Named code folding / feedback regions from `// @region <name>` .. `// @endregion`. */
  readonly regions: readonly RegionDirective[];
}

export interface LexResult {
  readonly source: string;
  readonly uri: FileUri;
  readonly lineIndex: LineIndex;
  readonly buffer: TokenBuffer;
  readonly tokens: readonly GreenToken[];
  readonly diagnostics: readonly Diagnostic[];
  readonly directives: ParsedDirectives;
}

export interface LexOptions {
  readonly uri?: FileUri;
}

/** Shared empty trivia array to avoid repeated allocations. */
const EMPTY_TRIVIA: readonly TriviaPiece[] = Object.freeze([]);

/** Flyweight pool for common trivia and zero-trivia punctuation/keyword tokens. */
class GreenTokenPool {
  private readonly triviaCache = new Map<string, TriviaPiece>();
  private readonly bareTokenCache = new Map<string, GreenToken>();

  internTrivia(kind: TokenKind, text: string, flags: GreenFlagBits): TriviaPiece {
    if (flags === GreenFlags.None && text.length <= 8) {
      const key = `${kind}:${text}`;
      let cached = this.triviaCache.get(key);
      if (cached === undefined) {
        cached = { kind, text, flags };
        if (this.triviaCache.size < 128) {
          this.triviaCache.set(key, cached);
        }
      }
      return cached;
    }
    return { kind, text, flags };
  }

  internBareToken(kind: TokenKind, text: string, flags: GreenFlagBits): GreenToken {
    if (flags === GreenFlags.None && text.length <= 16) {
      const key = `${kind}:${text}`;
      let cached = this.bareTokenCache.get(key);
      if (cached === undefined) {
        cached = {
          kind,
          text,
          leadingTrivia: EMPTY_TRIVIA,
          trailingTrivia: EMPTY_TRIVIA,
          fullWidth: text.length,
          flags,
        };
        if (this.bareTokenCache.size < 256) {
          this.bareTokenCache.set(key, cached);
        }
      }
      return cached;
    }
    return {
      kind,
      text,
      leadingTrivia: EMPTY_TRIVIA,
      trailingTrivia: EMPTY_TRIVIA,
      fullWidth: text.length,
      flags,
    };
  }
}

const DEFAULT_POOL = new GreenTokenPool();

const DOUBLE_SMART_QUOTES = new Set<number>([
  0x201c, // “
  0x201d, // ”
  0x201e, // „
  0x201f, // ‟
  0x00ab, // «
  0x00bb, // »
]);

const SINGLE_SMART_QUOTES = new Set<number>([
  0x2018, // ‘
  0x2019, // ’
  0x201a, // ‚
  0x201b, // ‛
  0x2039, // ‹
  0x203a, // ›
]);

function isAsciiDigit(ch: number): boolean {
  return ch >= 0x30 && ch <= 0x39;
}

function isHexDigit(ch: number): boolean {
  return (
    (ch >= 0x30 && ch <= 0x39) ||
    (ch >= 0x41 && ch <= 0x46) ||
    (ch >= 0x61 && ch <= 0x66)
  );
}

function isHorizontalWhitespace(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0c || ch === 0x0b || ch === 0xa0;
}

function isLineTerminator(ch: number): boolean {
  return ch === 0x0a || ch === 0x0d;
}

export function isIdentifierStart(ch: number): boolean {
  if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a) || ch === 0x5f || ch === 0x24) {
    return true;
  }
  if (ch >= 0x80) {
    if (
      ch === 0xa0 ||
      DOUBLE_SMART_QUOTES.has(ch) ||
      SINGLE_SMART_QUOTES.has(ch) ||
      ch === 0x2028 ||
      ch === 0x2029 ||
      ch === 0xfeff
    ) {
      return false;
    }
    // Allow Unicode letters (e.g. German umlauts ä, ö, ü, ß, Greek letters) as Java identifiers.
    return (
      (ch >= 0x00c0 && ch <= 0x02af && ch !== 0x00d7 && ch !== 0x00f7) ||
      (ch >= 0x0370 && ch <= 0x1fff) ||
      (ch >= 0x2c00 && ch <= 0xd7ff) ||
      (ch >= 0xf900 && ch <= 0xfdcf)
    );
  }
  return false;
}

export function isIdentifierPart(ch: number): boolean {
  return isIdentifierStart(ch) || isAsciiDigit(ch);
}

/** Dynamic TypedArray writer for zero-alloc token scanning. */
class TokenBufferBuilder {
  kinds: Uint16Array;
  starts: Uint32Array;
  ends: Uint32Array;
  flags: Uint8Array;
  length = 0;

  constructor(initialCapacity: number) {
    const cap = Math.max(32, initialCapacity);
    this.kinds = new Uint16Array(cap);
    this.starts = new Uint32Array(cap);
    this.ends = new Uint32Array(cap);
    this.flags = new Uint8Array(cap);
  }

  push(kind: TokenKind, start: number, end: number, flagBits: GreenFlagBits): void {
    const idx = this.length;
    if (idx >= this.kinds.length) {
      const nextCap = this.kinds.length * 2;
      const nextKinds = new Uint16Array(nextCap);
      const nextStarts = new Uint32Array(nextCap);
      const nextEnds = new Uint32Array(nextCap);
      const nextFlags = new Uint8Array(nextCap);
      nextKinds.set(this.kinds);
      nextStarts.set(this.starts);
      nextEnds.set(this.ends);
      nextFlags.set(this.flags);
      this.kinds = nextKinds;
      this.starts = nextStarts;
      this.ends = nextEnds;
      this.flags = nextFlags;
    }
    this.kinds[idx] = kind;
    this.starts[idx] = start;
    this.ends[idx] = end;
    this.flags[idx] = flagBits;
    this.length = idx + 1;
  }

  freeze(): TokenBuffer {
    return {
      kinds: this.kinds.subarray(0, this.length),
      starts: this.starts.subarray(0, this.length),
      ends: this.ends.subarray(0, this.length),
      flags: this.flags.subarray(0, this.length),
      length: this.length,
    };
  }
}

interface RawDirectiveState {
  optOutBeamer: boolean;
  lockedStarts: number[];
  lockedRanges: TextSpan[];
  editableStarts: number[];
  editableRanges: TextSpan[];
  hiddenTestSpans: TextSpan[];
  openRegions: { name: string; start: number }[];
  regions: RegionDirective[];
}

function normalizeSpans(spans: readonly TextSpan[], sourceLength: number): TextSpan[] {
  if (spans.length === 0) return [];
  const clamped = spans
    .map((s) => ({
      from: Math.max(0, Math.min(sourceLength, s.from)),
      to: Math.max(0, Math.min(sourceLength, s.to)),
    }))
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);

  if (clamped.length === 0) return [];
  const merged: TextSpan[] = [];
  let current = clamped[0]!;
  for (let i = 1; i < clamped.length; i++) {
    const next = clamped[i]!;
    if (next.from <= current.to) {
      current = { from: current.from, to: Math.max(current.to, next.to) };
    } else {
      merged.push(current);
      current = next;
    }
  }
  merged.push(current);
  return merged;
}

function invertSpans(editable: readonly TextSpan[], sourceLength: number): TextSpan[] {
  const normalized = normalizeSpans(editable, sourceLength);
  const locked: TextSpan[] = [];
  let cursor = 0;
  for (const range of normalized) {
    if (range.from > cursor) {
      locked.push({ from: cursor, to: range.from });
    }
    cursor = Math.max(cursor, range.to);
  }
  if (cursor < sourceLength) {
    locked.push({ from: cursor, to: sourceLength });
  }
  return locked;
}

function processLineCommentDirective(
  commentText: string,
  start: number,
  end: number,
  lineIndex: LineIndex,
  state: RawDirectiveState,
): boolean {
  // Strip leading `//` and trim surrounding whitespace
  const body = commentText.slice(2).trim();
  if (body.length === 0) return false;

  // 1. `// nicht zeigen` on line 1 (case- & whitespace-tolerant)
  const line = lineIndex.offsetToLineCol(start).line;
  if (line === 1 && /^nicht\s+zeigen$/i.test(body)) {
    state.optOutBeamer = true;
    return true;
  }

  // 2. `// @locked-start` / `// @oide:locked-start`
  if (/^@(?:oide:)?locked-start\b/i.test(body)) {
    state.lockedStarts.push(start);
    return true;
  }

  // 3. `// @locked-end` / `// @oide:locked-end`
  if (/^@(?:oide:)?locked-end\b/i.test(body)) {
    const open = state.lockedStarts.pop();
    if (open !== undefined) {
      state.lockedRanges.push({ from: open, to: end });
    }
    return true;
  }

  // 4. `// @editable-start` / `// @oide:editable-start`
  if (/^@(?:oide:)?editable-start\b/i.test(body)) {
    // Editable content begins right after the directive comment's line terminator
    state.editableStarts.push(end);
    return true;
  }

  // 5. `// @editable-end` / `// @oide:editable-end`
  if (/^@(?:oide:)?editable-end\b/i.test(body)) {
    const open = state.editableStarts.pop();
    if (open !== undefined) {
      state.editableRanges.push({ from: open, to: start });
    }
    return true;
  }

  // 6. `// @hidden-test` / `// @oide:hidden-test`
  if (/^@(?:oide:)?hidden-test\b/i.test(body)) {
    state.hiddenTestSpans.push({ from: start, to: end });
    return true;
  }

  // 7. `// @region <name>` / `// @oide:region <name>`
  const regionMatch = /^@(?:oide:)?region(?:\s+(.*))?$/i.exec(body);
  if (regionMatch !== null) {
    const name = (regionMatch[1] ?? "").trim() || "region";
    state.openRegions.push({ name, start });
    return true;
  }

  // 8. `// @endregion` / `// @oide:endregion`
  if (/^@(?:oide:)?endregion\b/i.test(body)) {
    const open = state.openRegions.pop();
    if (open !== undefined) {
      state.regions.push({ name: open.name, span: { from: open.start, to: end } });
    }
    return true;
  }

  return false;
}

/**
 * Lex a Java 21 source string into a zero-alloc `TokenBuffer`, lossless `GreenToken[]`,
 * German syntax diagnostics, and extracted comment directives.
 */
export function lexJava(source: string, options: LexOptions = {}): LexResult {
  const uri: FileUri = options.uri ?? "ws:///Unnamed.java";
  const len = source.length;
  const lineIndex = buildLineIndex(source);
  const builder = new TokenBufferBuilder((len >>> 2) + 16);
  const diagnostics: Diagnostic[] = [];

  const directiveState: RawDirectiveState = {
    optOutBeamer: false,
    lockedStarts: [],
    lockedRanges: [],
    editableStarts: [],
    editableRanges: [],
    hiddenTestSpans: [],
    openRegions: [],
    regions: [],
  };

  const checkLiteral = (kind: TextLiteralKind, from: number, to: number): GreenFlagBits => {
    const literal = source.slice(from, to);
    const { problem } = readTextLiteral(kind, literal);
    if (problem === null) return GreenFlags.None;
    // Points to the line inside a text block.
    const isInside = problem.kind === "escape" || problem.kind === "unicodeEscape";
    const at = isInside ? from + Math.max(0, literal.indexOf(problem.text)) : from;
    diagnostics.push(diagInvalidLiteral(uri, { from: at, to: isInside ? at + problem.text.length : to }, lineIndex, problem));
    return GreenFlags.HasError;
  };

  let pos = 0;

  while (pos < len) {
    const start = pos;
    const ch = source.charCodeAt(pos);

    // 1. Horizontal whitespace
    if (isHorizontalWhitespace(ch)) {
      pos++;
      while (pos < len && isHorizontalWhitespace(source.charCodeAt(pos))) {
        pos++;
      }
      builder.push(TokenKind.Whitespace, start, pos, GreenFlags.None);
      continue;
    }

    // 2. Newline (`\r\n`, `\n`, `\r`)
    if (ch === 0x0a) {
      pos++;
      builder.push(TokenKind.Newline, start, pos, GreenFlags.None);
      continue;
    }
    if (ch === 0x0d) {
      pos++;
      if (pos < len && source.charCodeAt(pos) === 0x0a) {
        pos++;
      }
      builder.push(TokenKind.Newline, start, pos, GreenFlags.None);
      continue;
    }

    // 3. Comments or `/` / `/=`
    if (ch === 0x2f /* / */) {
      const next = pos + 1 < len ? source.charCodeAt(pos + 1) : -1;
      if (next === 0x2f /* // */) {
        pos += 2;
        while (pos < len && !isLineTerminator(source.charCodeAt(pos))) {
          pos++;
        }
        const commentText = source.slice(start, pos);
        const isDir = processLineCommentDirective(commentText, start, pos, lineIndex, directiveState);
        builder.push(
          TokenKind.LineComment,
          start,
          pos,
          isDir ? GreenFlags.HasDirective : GreenFlags.None,
        );
        continue;
      }
      if (next === 0x2a /* /* */) {
        const isJavadoc =
          pos + 2 < len &&
          source.charCodeAt(pos + 2) === 0x2a &&
          (pos + 3 >= len || source.charCodeAt(pos + 3) !== 0x2f);
        pos += 2;
        let closed = false;
        while (pos < len) {
          if (
            source.charCodeAt(pos) === 0x2a &&
            pos + 1 < len &&
            source.charCodeAt(pos + 1) === 0x2f
          ) {
            pos += 2;
            closed = true;
            break;
          }
          pos++;
        }
        let flagBits: GreenFlagBits = GreenFlags.None;
        if (!closed) {
          flagBits |= GreenFlags.HasError;
          diagnostics.push(diagUnterminatedComment(uri, { from: start, to: pos }, lineIndex));
        }
        builder.push(
          isJavadoc ? TokenKind.JavadocComment : TokenKind.BlockComment,
          start,
          pos,
          flagBits,
        );
        continue;
      }
      if (next === 0x3d /* = */) {
        pos += 2;
        builder.push(TokenKind.SlashAssign, start, pos, GreenFlags.None);
        continue;
      }
      pos++;
      builder.push(TokenKind.Slash, start, pos, GreenFlags.None);
      continue;
    }

    // 4. Identifiers & Reserved Keywords
    if (isIdentifierStart(ch)) {
      pos++;
      while (pos < len && isIdentifierPart(source.charCodeAt(pos))) {
        pos++;
      }
      const text = source.slice(start, pos);
      const kw = lookupKeyword(text);
      builder.push(kw !== undefined ? kw : TokenKind.Identifier, start, pos, GreenFlags.None);
      continue;
    }

    // 5. Numeric Literals (decimal, hex, binary, octal, floats/doubles, `_` separators)
    if (
      isAsciiDigit(ch) ||
      (ch === 0x2e /* . */ && pos + 1 < len && isAsciiDigit(source.charCodeAt(pos + 1)))
    ) {
      let kind: TokenKind = TokenKind.IntLiteral;

      if (ch === 0x30 /* 0 */ && pos + 1 < len) {
        const prefix = source.charCodeAt(pos + 1);
        if (prefix === 0x78 || prefix === 0x58 /* x/X */) {
          pos += 2;
          while (pos < len && (isHexDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
            pos++;
          }
          if (pos < len && source.charCodeAt(pos) === 0x2e) {
            kind = TokenKind.DoubleLiteral;
            pos++;
            while (pos < len && (isHexDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
              pos++;
            }
          }
          if (pos < len && (source.charCodeAt(pos) === 0x70 || source.charCodeAt(pos) === 0x50)) {
            kind = TokenKind.DoubleLiteral;
            pos++;
            if (pos < len && (source.charCodeAt(pos) === 0x2b || source.charCodeAt(pos) === 0x2d)) {
              pos++;
            }
            while (pos < len && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
              pos++;
            }
          }
          if (pos < len) {
            const suf = source.charCodeAt(pos);
            if (kind === TokenKind.IntLiteral && (suf === 0x6c || suf === 0x4c)) {
              kind = TokenKind.LongLiteral;
              pos++;
            } else if (kind === TokenKind.DoubleLiteral && (suf === 0x66 || suf === 0x46)) {
              kind = TokenKind.FloatLiteral;
              pos++;
            } else if (kind === TokenKind.DoubleLiteral && (suf === 0x64 || suf === 0x44)) {
              pos++;
            }
          }
          builder.push(kind, start, pos, GreenFlags.None);
          continue;
        }
        if (prefix === 0x62 || prefix === 0x42 /* b/B */) {
          pos += 2;
          while (
            pos < len &&
            (source.charCodeAt(pos) === 0x30 ||
              source.charCodeAt(pos) === 0x31 ||
              source.charCodeAt(pos) === 0x5f)
          ) {
            pos++;
          }
          if (pos < len && (source.charCodeAt(pos) === 0x6c || source.charCodeAt(pos) === 0x4c)) {
            kind = TokenKind.LongLiteral;
            pos++;
          }
          builder.push(kind, start, pos, GreenFlags.None);
          continue;
        }
      }

      // Decimal / octal / float
      if (ch !== 0x2e) {
        pos++;
        while (pos < len && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
          pos++;
        }
      }

      // Fractional part `.` (avoid consuming `..` or `...`)
      if (
        pos < len &&
        source.charCodeAt(pos) === 0x2e &&
        (pos + 1 >= len || source.charCodeAt(pos + 1) !== 0x2e)
      ) {
        kind = TokenKind.DoubleLiteral;
        pos++;
        while (pos < len && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
          pos++;
        }
      }

      // Exponent part `e`/`E`
      if (pos < len && (source.charCodeAt(pos) === 0x65 || source.charCodeAt(pos) === 0x45)) {
        kind = TokenKind.DoubleLiteral;
        pos++;
        if (pos < len && (source.charCodeAt(pos) === 0x2b || source.charCodeAt(pos) === 0x2d)) {
          pos++;
        }
        while (pos < len && (isAsciiDigit(source.charCodeAt(pos)) || source.charCodeAt(pos) === 0x5f)) {
          pos++;
        }
      }

      // Type suffix `l`/`L`/`f`/`F`/`d`/`D`
      if (pos < len) {
        const suf = source.charCodeAt(pos);
        if (kind === TokenKind.IntLiteral && (suf === 0x6c || suf === 0x4c)) {
          kind = TokenKind.LongLiteral;
          pos++;
        } else if (suf === 0x66 || suf === 0x46) {
          kind = TokenKind.FloatLiteral;
          pos++;
        } else if (suf === 0x64 || suf === 0x44) {
          kind = TokenKind.DoubleLiteral;
          pos++;
        }
      }

      builder.push(kind, start, pos, GreenFlags.None);
      continue;
    }

    // 6. String Literals & Java 15+ Text Blocks (`"""..."""`)
    if (ch === 0x22 /* " */) {
      if (
        pos + 2 < len &&
        source.charCodeAt(pos + 1) === 0x22 &&
        source.charCodeAt(pos + 2) === 0x22
      ) {
        // Check if followed by optional horizontal whitespace and line terminator (text block)
        let probe = pos + 3;
        while (probe < len && isHorizontalWhitespace(source.charCodeAt(probe))) {
          probe++;
        }
        if (probe < len && isLineTerminator(source.charCodeAt(probe))) {
          pos = probe;
          if (source.charCodeAt(pos) === 0x0d && pos + 1 < len && source.charCodeAt(pos + 1) === 0x0a) {
            pos += 2;
          } else {
            pos++;
          }
          let closed = false;
          while (pos < len) {
            const c = source.charCodeAt(pos);
            if (c === 0x5c /* \ */) {
              pos += pos + 1 < len ? 2 : 1;
              continue;
            }
            if (
              c === 0x22 &&
              pos + 2 < len &&
              source.charCodeAt(pos + 1) === 0x22 &&
              source.charCodeAt(pos + 2) === 0x22
            ) {
              pos += 3;
              closed = true;
              break;
            }
            pos++;
          }
          let flagBits: GreenFlagBits = GreenFlags.None;
          if (!closed) {
            flagBits |= GreenFlags.HasError;
            diagnostics.push(diagUnterminatedString(uri, { from: start, to: pos }, lineIndex, true));
          }
          if (closed) flagBits |= checkLiteral(TokenKind.TextBlockLiteral, start, pos);
          builder.push(TokenKind.TextBlockLiteral, start, pos, flagBits);
          continue;
        }
      }

      // Standard string literal
      pos++;
      let closed = false;
      while (pos < len) {
        const c = source.charCodeAt(pos);
        if (c === 0x5c /* \ */) {
          if (pos + 1 < len && !isLineTerminator(source.charCodeAt(pos + 1))) {
            pos += 2;
          } else {
            pos++;
          }
          continue;
        }
        if (c === 0x22 /* " */) {
          pos++;
          closed = true;
          break;
        }
        if (isLineTerminator(c)) {
          break;
        }
        pos++;
      }
      let flagBits: GreenFlagBits = GreenFlags.None;
      if (!closed) {
        flagBits |= GreenFlags.HasError;
        diagnostics.push(diagUnterminatedString(uri, { from: start, to: pos }, lineIndex, false));
      }
      if (closed) flagBits |= checkLiteral(TokenKind.StringLiteral, start, pos);
      builder.push(TokenKind.StringLiteral, start, pos, flagBits);
      continue;
    }

    // 7. Character Literals (`'...'`)
    if (ch === 0x27 /* ' */) {
      pos++;
      let closed = false;
      while (pos < len) {
        const c = source.charCodeAt(pos);
        if (c === 0x5c /* \ */) {
          if (pos + 1 < len && !isLineTerminator(source.charCodeAt(pos + 1))) {
            pos += 2;
          } else {
            pos++;
          }
          continue;
        }
        if (c === 0x27 /* ' */) {
          pos++;
          closed = true;
          break;
        }
        if (isLineTerminator(c)) {
          break;
        }
        pos++;
      }
      let flagBits: GreenFlagBits = GreenFlags.None;
      if (!closed) {
        flagBits |= GreenFlags.HasError;
        diagnostics.push(diagUnterminatedChar(uri, { from: start, to: pos }, lineIndex));
      }
      if (closed) flagBits |= checkLiteral(TokenKind.CharLiteral, start, pos);
      builder.push(TokenKind.CharLiteral, start, pos, flagBits);
      continue;
    }

    // 8. iPad / Word Typographic Smart Quotes (`J019`)
    if (DOUBLE_SMART_QUOTES.has(ch)) {
      pos++;
      diagnostics.push(
        diagSmartQuote(uri, { from: start, to: pos }, lineIndex, source.slice(start, pos), '"'),
      );
      builder.push(TokenKind.BadChar, start, pos, GreenFlags.HasError);
      continue;
    }
    if (SINGLE_SMART_QUOTES.has(ch)) {
      pos++;
      diagnostics.push(
        diagSmartQuote(uri, { from: start, to: pos }, lineIndex, source.slice(start, pos), "'"),
      );
      builder.push(TokenKind.BadChar, start, pos, GreenFlags.HasError);
      continue;
    }

    // 9. Separators & Operators
    const next = pos + 1 < len ? source.charCodeAt(pos + 1) : -1;
    const next2 = pos + 2 < len ? source.charCodeAt(pos + 2) : -1;
    const next3 = pos + 3 < len ? source.charCodeAt(pos + 3) : -1;

    switch (ch) {
      case 0x28: pos++; builder.push(TokenKind.LParen, start, pos, GreenFlags.None); continue;
      case 0x29: pos++; builder.push(TokenKind.RParen, start, pos, GreenFlags.None); continue;
      case 0x7b: pos++; builder.push(TokenKind.LBrace, start, pos, GreenFlags.None); continue;
      case 0x7d: pos++; builder.push(TokenKind.RBrace, start, pos, GreenFlags.None); continue;
      case 0x5b: pos++; builder.push(TokenKind.LBracket, start, pos, GreenFlags.None); continue;
      case 0x5d: pos++; builder.push(TokenKind.RBracket, start, pos, GreenFlags.None); continue;
      case 0x3b: pos++; builder.push(TokenKind.Semicolon, start, pos, GreenFlags.None); continue;
      case 0x2c: pos++; builder.push(TokenKind.Comma, start, pos, GreenFlags.None); continue;
      case 0x40: pos++; builder.push(TokenKind.At, start, pos, GreenFlags.None); continue;
      case 0x7e: pos++; builder.push(TokenKind.Tilde, start, pos, GreenFlags.None); continue;
      case 0x3f: pos++; builder.push(TokenKind.Question, start, pos, GreenFlags.None); continue;

      case 0x2e: // . or ...
        if (next === 0x2e && next2 === 0x2e) {
          pos += 3;
          builder.push(TokenKind.Ellipsis, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Dot, start, pos, GreenFlags.None);
        }
        continue;

      case 0x3a: // : or ::
        if (next === 0x3a) {
          pos += 2;
          builder.push(TokenKind.DoubleColon, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Colon, start, pos, GreenFlags.None);
        }
        continue;

      case 0x3d: // = or ==
        if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.EqEq, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Assign, start, pos, GreenFlags.None);
        }
        continue;

      case 0x21: // ! or !=
        if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.BangEq, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Bang, start, pos, GreenFlags.None);
        }
        continue;

      case 0x2b: // + ++ +=
        if (next === 0x2b) {
          pos += 2;
          builder.push(TokenKind.PlusPlus, start, pos, GreenFlags.None);
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.PlusAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Plus, start, pos, GreenFlags.None);
        }
        continue;

      case 0x2d: // - -- -= ->
        if (next === 0x2d) {
          pos += 2;
          builder.push(TokenKind.MinusMinus, start, pos, GreenFlags.None);
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.MinusAssign, start, pos, GreenFlags.None);
        } else if (next === 0x3e) {
          pos += 2;
          builder.push(TokenKind.Arrow, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Minus, start, pos, GreenFlags.None);
        }
        continue;

      case 0x2a: // * *=
        if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.StarAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Star, start, pos, GreenFlags.None);
        }
        continue;

      case 0x25: // % %=
        if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.PercentAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Percent, start, pos, GreenFlags.None);
        }
        continue;

      case 0x26: // & && &=
        if (next === 0x26) {
          pos += 2;
          builder.push(TokenKind.AmpAmp, start, pos, GreenFlags.None);
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.AmpAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Amp, start, pos, GreenFlags.None);
        }
        continue;

      case 0x7c: // | || |=
        if (next === 0x7c) {
          pos += 2;
          builder.push(TokenKind.PipePipe, start, pos, GreenFlags.None);
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.PipeAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Pipe, start, pos, GreenFlags.None);
        }
        continue;

      case 0x5e: // ^ ^=
        if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.CaretAssign, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Caret, start, pos, GreenFlags.None);
        }
        continue;

      case 0x3c: // < <= << <<=
        if (next === 0x3c) {
          if (next2 === 0x3d) {
            pos += 3;
            builder.push(TokenKind.LtLtAssign, start, pos, GreenFlags.None);
          } else {
            pos += 2;
            builder.push(TokenKind.LtLt, start, pos, GreenFlags.None);
          }
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.LtEq, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Lt, start, pos, GreenFlags.None);
        }
        continue;

      case 0x3e: // > >= >> >>> >>= >>>=
        if (next === 0x3e) {
          if (next2 === 0x3e) {
            if (next3 === 0x3d) {
              pos += 4;
              builder.push(TokenKind.GtGtGtAssign, start, pos, GreenFlags.None);
            } else {
              pos += 3;
              builder.push(TokenKind.GtGtGt, start, pos, GreenFlags.None);
            }
          } else if (next2 === 0x3d) {
            pos += 3;
            builder.push(TokenKind.GtGtAssign, start, pos, GreenFlags.None);
          } else {
            pos += 2;
            builder.push(TokenKind.GtGt, start, pos, GreenFlags.None);
          }
        } else if (next === 0x3d) {
          pos += 2;
          builder.push(TokenKind.GtEq, start, pos, GreenFlags.None);
        } else {
          pos++;
          builder.push(TokenKind.Gt, start, pos, GreenFlags.None);
        }
        continue;

      default: {
        // Unknown / unexpected character -> BadChar (lossless!)
        pos++;
        diagnostics.push(
          diagUnexpectedChar(uri, { from: start, to: pos }, lineIndex, source.slice(start, pos)),
        );
        builder.push(TokenKind.BadChar, start, pos, GreenFlags.HasError);
        continue;
      }
    }
  }

  const buffer = builder.freeze();
  const tokens = materializeGreenTokens(source, buffer, DEFAULT_POOL);

  // Close any unclosed directive blocks gracefully at EOF
  for (const openStart of directiveState.lockedStarts) {
    directiveState.lockedRanges.push({ from: openStart, to: len });
  }
  for (const openStart of directiveState.editableStarts) {
    directiveState.editableRanges.push({ from: openStart, to: len });
  }
  for (const openRegion of directiveState.openRegions) {
    directiveState.regions.push({ name: openRegion.name, span: { from: openRegion.start, to: len } });
  }

  const combinedLocked: TextSpan[] = [...directiveState.lockedRanges];
  if (directiveState.editableRanges.length > 0) {
    combinedLocked.push(...invertSpans(directiveState.editableRanges, len));
  }

  const directives: ParsedDirectives = {
    optOutBeamer: directiveState.optOutBeamer,
    lockedRanges: normalizeSpans(combinedLocked, len),
    hiddenTestSpans: directiveState.hiddenTestSpans,
    regions: directiveState.regions,
  };

  return {
    source,
    uri,
    lineIndex,
    buffer,
    tokens,
    diagnostics,
    directives,
  };
}

/**
 * Materialize Roslyn-style `GreenToken`s from the flat `TokenBuffer`.
 * Trailing trivia consumes same-line trivia up to and including the first newline;
 * everything else becomes leading trivia of the next token (or `Eof`).
 */
function materializeGreenTokens(
  source: string,
  buffer: TokenBuffer,
  pool: GreenTokenPool,
): GreenToken[] {
  const result: GreenToken[] = [];
  const total = buffer.length;
  let i = 0;

  while (i < total) {
    let leading: TriviaPiece[] | null = null;
    let leadingWidth = 0;
    let leadingFlags: GreenFlagBits = GreenFlags.None;

    while (i < total && isTriviaKind(buffer.kinds[i] as TokenKind)) {
      const k = buffer.kinds[i] as TokenKind;
      const s = buffer.starts[i]!;
      const e = buffer.ends[i]!;
      const f = buffer.flags[i]!;
      const piece = pool.internTrivia(k, source.slice(s, e), f);
      if (leading === null) leading = [];
      leading.push(piece);
      leadingWidth += e - s;
      leadingFlags |= f;
      i++;
    }

    if (i >= total) {
      // Remaining trivia attaches to EOF token
      result.push({
        kind: TokenKind.Eof,
        text: "",
        leadingTrivia: leading ?? EMPTY_TRIVIA,
        trailingTrivia: EMPTY_TRIVIA,
        fullWidth: leadingWidth,
        flags: leadingFlags,
      });
      return result;
    }

    const tokKind = buffer.kinds[i] as TokenKind;
    const tokStart = buffer.starts[i]!;
    const tokEnd = buffer.ends[i]!;
    const tokFlags = buffer.flags[i]!;
    const tokText = source.slice(tokStart, tokEnd);
    i++;

    let trailing: TriviaPiece[] | null = null;
    let trailingWidth = 0;
    let trailingFlags: GreenFlagBits = GreenFlags.None;

    while (i < total && isTriviaKind(buffer.kinds[i] as TokenKind)) {
      const k = buffer.kinds[i] as TokenKind;
      const s = buffer.starts[i]!;
      const e = buffer.ends[i]!;
      const f = buffer.flags[i]!;
      const piece = pool.internTrivia(k, source.slice(s, e), f);
      if (trailing === null) trailing = [];
      trailing.push(piece);
      trailingWidth += e - s;
      trailingFlags |= f;
      i++;
      if (k === TokenKind.Newline) {
        break;
      }
    }

    if (leading === null && trailing === null) {
      result.push(pool.internBareToken(tokKind, tokText, tokFlags));
    } else {
      result.push({
        kind: tokKind,
        text: tokText,
        leadingTrivia: leading ?? EMPTY_TRIVIA,
        trailingTrivia: trailing ?? EMPTY_TRIVIA,
        fullWidth: leadingWidth + (tokEnd - tokStart) + trailingWidth,
        flags: leadingFlags | tokFlags | trailingFlags,
      });
    }
  }

  // Always end with an Eof token
  result.push(pool.internBareToken(TokenKind.Eof, "", GreenFlags.None));
  return result;
}

/** Reconstruct the exact original source string from a `GreenToken` array. */
export function reconstructSource(tokens: readonly GreenToken[]): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    for (let j = 0; j < tok.leadingTrivia.length; j++) {
      out += tok.leadingTrivia[j]!.text;
    }
    out += tok.text;
    for (let j = 0; j < tok.trailingTrivia.length; j++) {
      out += tok.trailingTrivia[j]!.text;
    }
  }
  return out;
}
