/**
 * Lossless Java 21 Recursive-Descent + Pratt CST Parser with:
 * - Packrat memoization for speculative lookaheads (`<...>`, lambdas, casts, local var decls)
 * - Hard recursion cap `MAX_NESTING = 128`
 * - Strict monotonicity & hard step budget (`maxParserSteps = Math.max(2_000, tokenCount * 20)`)
 * - German 4-layer syntax diagnostics (`J001`, `J002`, `J110`, `J120`, `J121`)
 * - Guaranteed lossless round-trip: `reconstructText(result.root) === source` ALWAYS.
 */

import type {
  CompilationUnitMode,
  Diagnostic,
  FileUri,
  LineIndex,
  TextSpan,
} from "../contracts/index.js";
import {
  createGreenNode,
  createRedRoot,
  isGreenNode,
  SyntaxKind,
  type GreenChild,
  type GreenNode,
  type SyntaxNode,
} from "./cst.js";
import {
  diagElseCondition,
  diagExpectedSyntax,
  diagMaxNestingExceeded,
  diagMisplacedMember,
  diagMissingSemicolon,
  diagNotAStatement,
  diagParserStepLimit,
  diagSurplusBracket,
  diagUnmatchedDelimiter,
} from "./diagnostics.js";
import { lexJava, type GreenToken, type ParsedDirectives } from "./lexer.js";
import { GreenFlags, isPrimitiveTypeKeyword, TokenKind } from "./token-kind.js";

/** Hard recursion depth cap to prevent JS stack overflow (`RangeError`) on hostile input. */
export const MAX_NESTING = 128;

const MEMO_UNKNOWN = -2;
const MEMO_FAIL = -1;

const PROD_GENERIC_ARGS = 0;
const PROD_LAMBDA = 1;
const PROD_CAST = 2;
const PROD_LOCAL_VAR_DECL = 3;
const PROD_MEMBER_DECL = 4;
const PROD_COUNT = 5;

const MAX_DIAGNOSTICS = 64;

export interface ParseOptions {
  readonly uri?: FileUri;
  readonly compilationMode?: CompilationUnitMode;
}

export interface ParseResult {
  readonly source: string;
  readonly uri: FileUri;
  readonly lineIndex: LineIndex;
  readonly greenRoot: GreenNode;
  readonly root: SyntaxNode;
  readonly tokens: readonly GreenToken[];
  readonly diagnostics: readonly Diagnostic[];
  readonly directives: ParsedDirectives;
  readonly stepsUsed: number;
}

function isAssignmentOperator(kind: TokenKind): boolean {
  return (
    kind === TokenKind.Assign ||
    kind === TokenKind.PlusAssign ||
    kind === TokenKind.MinusAssign ||
    kind === TokenKind.StarAssign ||
    kind === TokenKind.SlashAssign ||
    kind === TokenKind.PercentAssign ||
    kind === TokenKind.AmpAssign ||
    kind === TokenKind.PipeAssign ||
    kind === TokenKind.CaretAssign ||
    kind === TokenKind.LtLtAssign ||
    kind === TokenKind.GtGtAssign ||
    kind === TokenKind.GtGtGtAssign
  );
}

function getBinaryPrecedence(kind: TokenKind): number {
  switch (kind) {
    case TokenKind.PipePipe:
      return 3;
    case TokenKind.AmpAmp:
      return 4;
    case TokenKind.Pipe:
      return 5;
    case TokenKind.Caret:
      return 6;
    case TokenKind.Amp:
      return 7;
    case TokenKind.EqEq:
    case TokenKind.BangEq:
      return 8;
    case TokenKind.Lt:
    case TokenKind.LtEq:
    case TokenKind.Gt:
    case TokenKind.GtEq:
    case TokenKind.InstanceofKeyword:
      return 9;
    case TokenKind.LtLt:
    case TokenKind.GtGt:
    case TokenKind.GtGtGt:
      return 10;
    case TokenKind.Plus:
    case TokenKind.Minus:
      return 11;
    case TokenKind.Star:
    case TokenKind.Slash:
    case TokenKind.Percent:
      return 12;
    default:
      return 0;
  }
}

function isStandardModifierKeyword(kind: TokenKind): boolean {
  return (
    kind === TokenKind.PublicKeyword ||
    kind === TokenKind.PrivateKeyword ||
    kind === TokenKind.ProtectedKeyword ||
    kind === TokenKind.StaticKeyword ||
    kind === TokenKind.FinalKeyword ||
    kind === TokenKind.AbstractKeyword ||
    kind === TokenKind.DefaultKeyword ||
    kind === TokenKind.SynchronizedKeyword ||
    kind === TokenKind.NativeKeyword ||
    kind === TokenKind.StrictfpKeyword ||
    kind === TokenKind.TransientKeyword ||
    kind === TokenKind.VolatileKeyword
  );
}

function isLiteralKind(kind: TokenKind): boolean {
  return (
    kind === TokenKind.IntLiteral ||
    kind === TokenKind.LongLiteral ||
    kind === TokenKind.FloatLiteral ||
    kind === TokenKind.DoubleLiteral ||
    kind === TokenKind.CharLiteral ||
    kind === TokenKind.StringLiteral ||
    kind === TokenKind.TextBlockLiteral ||
    kind === TokenKind.TrueKeyword ||
    kind === TokenKind.FalseKeyword ||
    kind === TokenKind.NullKeyword
  );
}

/** Modifiers that never start a statement inside a method body. */
function isMemberOnlyModifier(kind: TokenKind): boolean {
  return (
    isStandardModifierKeyword(kind) &&
    kind !== TokenKind.FinalKeyword &&
    kind !== TokenKind.AbstractKeyword &&
    kind !== TokenKind.DefaultKeyword &&
    kind !== TokenKind.SynchronizedKeyword
  );
}

/** Keywords that continue a surrounding statement. */
const CLAUSE_KEYWORDS: ReadonlySet<TokenKind> = new Set([
  TokenKind.ElseKeyword,
  TokenKind.CaseKeyword,
  TokenKind.DefaultKeyword,
  TokenKind.CatchKeyword,
  TokenKind.FinallyKeyword,
]);

/** Keywords that start a statement or a declaration, but never an expression. */
const NON_EXPRESSION_KEYWORDS: ReadonlySet<TokenKind> = new Set([
  TokenKind.IfKeyword,
  TokenKind.WhileKeyword,
  TokenKind.DoKeyword,
  TokenKind.ForKeyword,
  TokenKind.TryKeyword,
  TokenKind.ReturnKeyword,
  TokenKind.ThrowKeyword,
  TokenKind.BreakKeyword,
  TokenKind.ContinueKeyword,
  TokenKind.AssertKeyword,
  TokenKind.SynchronizedKeyword,
  TokenKind.ClassKeyword,
  TokenKind.InterfaceKeyword,
  TokenKind.EnumKeyword,
]);

const CLOSING_ANGLES: ReadonlySet<TokenKind> = new Set([TokenKind.Gt, TokenKind.GtGt, TokenKind.GtGtGt]);

interface BracketEnds {
  /** Per token, the index of the next `)`, `]` or `}` whose bracket starts in front of the token, or `MEMO_FAIL`. */
  readonly ends: Int32Array;
  /** Whether there is a `;` in front of it that is not inside of other brackets. */
  readonly hasSemicolon: Uint8Array;
}

/** Looks at every token once, from the last to the first. Any closer ends any bracket; nesting beyond `MAX_NESTING` has no end. */
function findBracketEnds(tokens: readonly GreenToken[]): BracketEnds {
  const eofIndex = tokens.length - 1;
  const ends = new Int32Array(tokens.length).fill(MEMO_FAIL);
  const hasSemicolon = new Uint8Array(tokens.length);
  /** Brackets inside of each other between a token and its end */
  const depths = new Uint8Array(tokens.length);
  for (let i = eofIndex - 1; i >= 0; i--) {
    switch (tokens[i]!.kind) {
      case TokenKind.RParen:
      case TokenKind.RBracket:
      case TokenKind.RBrace:
        ends[i] = i;
        break;
      case TokenKind.LParen:
      case TokenKind.LBracket:
      case TokenKind.LBrace: {
        const close = ends[i + 1]!;
        if (close === MEMO_FAIL) break;
        depths[i] = Math.max(depths[i + 1]! + 1, depths[close + 1]!);
        hasSemicolon[i] = hasSemicolon[close + 1]!;
        if (depths[i]! <= MAX_NESTING) ends[i] = ends[close + 1]!;
        break;
      }
      default:
        ends[i] = ends[i + 1]!;
        depths[i] = depths[i + 1]!;
        hasSemicolon[i] = tokens[i]!.kind === TokenKind.Semicolon ? 1 : hasSemicolon[i + 1]!;
    }
  }
  return { ends, hasSemicolon };
}

/** Whether whitespace or a comment contains a line break. */
function breaksLine(trivia: { readonly text: string }): boolean {
  return /[\r\n]/.test(trivia.text);
}

function isCommentKind(kind: TokenKind): boolean {
  return (
    kind === TokenKind.LineComment ||
    kind === TokenKind.BlockComment ||
    kind === TokenKind.JavadocComment
  );
}

function isTextLiteral(token: GreenToken): boolean {
  return token.kind === TokenKind.StringLiteral || token.kind === TokenKind.CharLiteral;
}

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

function smartQuoteOf(token: GreenToken): "double" | "single" | null {
  if (token.kind !== TokenKind.BadChar) return null;
  if (/[“”„‟«»]/.test(token.text)) return "double";
  return /[‘’‚‛‹›]/.test(token.text) ? "single" : null;
}

/** Expressions that may be used as a statement (JLS §14.8). Broken ones were already reported. */
function isStatementExpression(expr: GreenNode): boolean {
  if ((expr.flags & GreenFlags.HasError) !== 0) return true;
  switch (expr.kind) {
    case SyntaxKind.AssignmentExpr:
    case SyntaxKind.PostfixExpr:
    case SyntaxKind.CallExpr:
    case SyntaxKind.NewExpr:
      return true;
    case SyntaxKind.UnaryExpr: {
      const op = expr.children[0]!.kind;
      return op === TokenKind.PlusPlus || op === TokenKind.MinusMinus;
    }
    case SyntaxKind.MemberAccessExpr: {
      // `outer.new Inner()`
      const member = expr.children[expr.children.length - 1]!;
      return isGreenNode(member) && member.kind === SyntaxKind.NewExpr;
    }
    default:
      return false;
  }
}

class JavaParser {
  private readonly tokens: readonly GreenToken[];
  private readonly tokenOffsets: Uint32Array;
  private readonly tokenTextStarts: Uint32Array;
  /** 1 for every token that is the first one on its line. */
  private readonly startsLine: Uint8Array;
  /** 1 for every token on a line with a damaged token: which quote is wrong there is unknown. */
  private readonly damaged: Uint8Array;
  /** From this token on, an unclosed literal or comment has swallowed braces: the structure is unknown. */
  private structureUnknownFrom: number;
  private readonly source: string;
  private readonly uri: FileUri;
  private readonly lineIndex: LineIndex;
  private readonly compilationMode: CompilationUnitMode;
  private readonly diagnostics: Diagnostic[];
  private readonly memo: Int32Array;
  private readonly maxSteps: number;

  private cursor = 0;
  private nesting = 0;
  private steps = 0;
  private aborted = false;
  private nestingReported = false;
  /** Remaining `>` characters when a `>>` or `>>>` token closed an inner generic argument list. */
  private pendingGtCount = 0;
  /** Current nesting depth of active `TypeArgumentList` / `TypeParameterList` parses. */
  private genericDepth = 0;
  /** Token index of the `<` that starts the outermost of them. */
  private genericStart = 0;
  /** Number of `{` minus number of `}` in the file, corrected by every brace reported as missing. */
  private braceBalance = 0;
  /** Token index of the latest parse error. Further errors at the same token are only consequences. */
  private lastErrorCursor = -1;
  /** Token index of the latest missing `;` or bracket. Only one is reported at a time per place. */
  private lastMissingTextCursor = -1;
  /** Token index right behind the latest `else`. */
  private elseBranchCursor = -1;
  /** Token index where the latest branch directly behind an `if` condition starts. */
  private thenBranchCursor = -1;
  /** Name of the innermost type declaration that is being parsed. */
  private enclosingTypeName: string | undefined;
  private isInInterface = false;
  /** What closes the brackets around the cursor, the innermost one last; `undefined` for nesting without any. */
  private readonly expectedClosers: (TokenKind | undefined)[] = [];
  /** Computed when it is first needed. */
  private bracketEnds: BracketEnds | undefined;
  /** Once this is set, more messages about unexpected text outside of a class do not help. */
  private isClassStructureLost = false;

  constructor(
    source: string,
    tokens: readonly GreenToken[],
    uri: FileUri,
    lineIndex: LineIndex,
    compilationMode: CompilationUnitMode,
    lexDiagnostics: readonly Diagnostic[],
  ) {
    this.source = source;
    this.tokens = tokens;
    this.uri = uri;
    this.lineIndex = lineIndex;
    this.compilationMode = compilationMode;
    this.maxSteps = Math.max(2_000, tokens.length * 20);

    // Precompute exact UTF-16 offsets of every token for O(1) diagnostic spans
    const count = tokens.length;
    this.tokenOffsets = new Uint32Array(count);
    this.tokenTextStarts = new Uint32Array(count);
    this.startsLine = new Uint8Array(count);
    this.damaged = new Uint8Array(count);
    let lineEnded = true;
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const tok = tokens[i]!;
      this.tokenOffsets[i] = offset;
      let lead = 0;
      for (let j = 0; j < tok.leadingTrivia.length; j++) {
        lead += tok.leadingTrivia[j]!.text.length;
        if (breaksLine(tok.leadingTrivia[j]!)) lineEnded = true;
      }
      this.tokenTextStarts[i] = offset + lead;
      offset += tok.fullWidth;

      if (lineEnded) this.startsLine[i] = 1;
      lineEnded = tok.trailingTrivia.some(breaksLine);
    }

    this.structureUnknownFrom = count;
    const doubtful = { opening: 0, closing: 0 };
    // An open comment or text block has swallowed the real `}` up to the end of the file, but any `{` may be text
    const swallowRest = (textFrom: number, tokenIndex: number) => {
      this.structureUnknownFrom = Math.min(this.structureUnknownFrom, tokenIndex);
      const rest = source.slice(textFrom);
      this.braceBalance -= countOf(rest, "}");
      doubtful.opening += countOf(rest, "{");
    };
    const openLiterals = new Set<number>();
    for (const { code, span } of lexDiagnostics) {
      if (code === "J101") swallowRest(span.from, count - 1);
      else if (code === "J102" || code === "J103") openLiterals.add(span.from);
    }
    /** Per line, where it becomes unclear what is text and what is code */
    const unsureParts = new Map<number, number>();
    for (let from = 0, to = 1; from < count; from = to++) {
      while (to < count && this.startsLine[to] === 0) to++;
      const openIndex = this.tokenTextStarts.subarray(from, to).findIndex((start) => openLiterals.has(start));
      const open = openIndex < 0 ? undefined : tokens[from + openIndex]!;
      if (open?.kind === TokenKind.TextBlockLiteral) {
        swallowRest(this.tokenTextStarts[from + openIndex]!, from + openIndex + 1);
      }
      const unsureFrom = this.inspectLine(from, to, open, doubtful);
      if (unsureFrom !== undefined) unsureParts.set(this.lineIndex.offsetToLineCol(unsureFrom).line, unsureFrom);
    }
    this.diagnostics = lexDiagnostics.filter(({ code, span, lineCol }) => {
      const unsureFrom = code === "J105" ? unsureParts.get(lineCol.start.line) : undefined;
      return unsureFrom === undefined || span.from < unsureFrom;
    });
    // Assume whatever leaves fewer braces missing or surplus
    this.braceBalance =
      Math.max(this.braceBalance - doubtful.closing, 0) + Math.min(this.braceBalance + doubtful.opening, 0);

    this.memo = new Int32Array(count * PROD_COUNT);
    this.memo.fill(MEMO_UNKNOWN);
  }

  /**
   * Count the braces of the line with the tokens `from` to `to` (exclusive) and mark it if it is damaged.
   * `open` is the unclosed literal of the line. Returns where it becomes unclear what is text and what is code.
   */
  private inspectLine(
    from: number,
    to: number,
    open: GreenToken | undefined,
    doubtful: { opening: number; closing: number },
  ): number | undefined {
    const line = this.tokens.slice(from, to);
    if (open !== undefined || line.some((t) => t.kind === TokenKind.BadChar)) this.damaged.fill(1, from, to);
    // The missing quote may belong to any literal like this. Behind the first one, text and code may be swapped.
    const firstUnsure =
      open !== undefined && isTextLiteral(open) ? line.findIndex((t) => t.kind === open.kind) : line.length;
    let openSmartQuote: "double" | "single" | null = null;
    let balanceInSmartQuotes = 0;
    const addDoubtful = (balance: number) => {
      doubtful.opening += Math.max(balance, 0);
      doubtful.closing += Math.max(-balance, 0);
    };
    line.forEach((tok, i) => {
      const smartQuote = smartQuoteOf(tok);
      if (openSmartQuote === null) {
        openSmartQuote = smartQuote;
      } else if (openSmartQuote === smartQuote) {
        // The braces in between were only text
        openSmartQuote = null;
        balanceInSmartQuotes = 0;
      }
      const isBrace = tok.kind === TokenKind.LBrace || tok.kind === TokenKind.RBrace;
      if (!isBrace && !isTextLiteral(tok)) return;
      const balance = countOf(tok.text, "{") - countOf(tok.text, "}");
      if (i < firstUnsure && openSmartQuote === null) {
        if (isBrace) this.braceBalance += balance;
        return;
      }
      if (/[{}]/.test(tok.text)) {
        this.structureUnknownFrom = Math.min(this.structureUnknownFrom, from + i + 1);
      }
      if (i >= firstUnsure) addDoubtful(balance);
      else balanceInSmartQuotes += balance;
    });
    addDoubtful(balanceInSmartQuotes);
    return firstUnsure < line.length ? this.tokenTextStarts[from + firstUnsure] : undefined;
  }

  getStepsUsed(): number {
    return this.steps;
  }

  getDiagnostics(): readonly Diagnostic[] {
    return this.diagnostics;
  }

  private get eofIndex(): number {
    return this.tokens.length - 1;
  }

  private isAtEof(): boolean {
    return this.cursor >= this.eofIndex;
  }

  private peek(offset = 0): GreenToken {
    const idx = this.cursor + offset;
    if (idx < 0) return this.tokens[0]!;
    if (idx >= this.tokens.length) return this.tokens[this.eofIndex]!;
    return this.tokens[idx]!;
  }

  /** The kind of a token ahead; each `>` that is left of a `>>` or `>>>` comes first as one of its own. */
  private peekKind(offset = 0): TokenKind {
    return offset < this.pendingGtCount ? TokenKind.Gt : this.peek(offset - this.pendingGtCount).kind;
  }

  private isContextual(word: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === TokenKind.Identifier && tok.text === word;
  }

  private isNonSealedAt(offset = 0): boolean {
    return (
      this.isContextual("non", offset) &&
      this.peekKind(offset + 1) === TokenKind.Minus &&
      this.isContextual("sealed", offset + 2)
    );
  }

  private currentSpan(): TextSpan {
    return this.tokenSpan(Math.min(this.cursor, this.eofIndex));
  }

  private tokenSpan(idx: number): TextSpan {
    const start = this.tokenTextStarts[idx]!;
    const tok = this.tokens[idx]!;
    return { from: start, to: start + tok.text.length };
  }

  private previousTokenEndOffset(): number {
    if (this.cursor <= 0) return 0;
    const prevIdx = Math.min(this.cursor - 1, this.eofIndex);
    const tok = this.tokens[prevIdx]!;
    return this.tokenTextStarts[prevIdx]! + tok.text.length;
  }

  private bump(): GreenToken {
    const tok = this.tokens[Math.min(this.cursor, this.eofIndex)]!;
    if (this.cursor < this.eofIndex) {
      this.cursor++;
    }
    return tok;
  }

  /** Skip a token that caused an error. What follows directly is part of the same error. */
  private bumpErroneous(): GreenToken {
    const isReported = this.lastErrorCursor === this.cursor;
    const tok = this.bump();
    if (isReported) this.lastErrorCursor = this.cursor;
    return tok;
  }

  private addDiag(diag: Diagnostic): void {
    if (this.diagnostics.length < MAX_DIAGNOSTICS) {
      this.diagnostics.push(diag);
    }
  }

  /** Whether the lexer or the step limit already reported the reason for an error at this token. */
  private isExplainedByEarlierError(): boolean {
    return this.isStructureLost() || this.damaged[this.cursor] === 1;
  }

  private isStructureLost(): boolean {
    return this.aborted || this.cursor >= this.structureUnknownFrom;
  }

  /** Report a parse error unless it is only the consequence of an error reported before. */
  private pushDiag(diag: Diagnostic): void {
    if (this.lastErrorCursor === this.cursor) return;
    this.lastErrorCursor = this.cursor;
    if (!this.isExplainedByEarlierError()) this.addDiag(diag);
  }

  /** Like `pushDiag` for text missing behind the previous token. Only damage on that line explains it. */
  private pushMissingAfterPrevious(diag: Diagnostic): void {
    if (this.lastErrorCursor === this.cursor) return;
    this.lastErrorCursor = this.cursor;
    if (!this.isStructureLost() && this.damaged[this.cursor - 1] !== 1) this.addDiag(diag);
  }

  /** Report a missing `;` or bracket. */
  private reportMissingText(diag: Diagnostic): void {
    const count = this.diagnostics.length;
    this.pushMissingAfterPrevious(diag);
    if (this.diagnostics.length > count) this.lastMissingTextCursor = this.cursor;
  }

  private step(): boolean {
    this.steps++;
    if (this.steps > this.maxSteps) {
      if (!this.aborted) {
        this.aborted = true;
        this.addDiag(diagParserStepLimit(this.uri, this.currentSpan(), this.lineIndex));
      }
      return false;
    }
    return true;
  }

  /** `closer` ends the brackets that are entered, if there are any. */
  private enterNesting(closer?: TokenKind): boolean {
    if (this.aborted) return false;
    if (this.nesting >= MAX_NESTING) {
      if (!this.nestingReported) {
        this.nestingReported = true;
        this.addDiag(
          diagMaxNestingExceeded(this.uri, this.currentSpan(), this.lineIndex, MAX_NESTING),
        );
      }
      this.lastErrorCursor = this.cursor;
      return false;
    }
    this.nesting++;
    this.expectedClosers.push(closer);
    return true;
  }

  private exitNesting(): void {
    if (this.nesting > 0) {
      this.nesting--;
      this.expectedClosers.pop();
    }
  }

  private expect(kind: TokenKind, expectedText: string, children: GreenChild[]): boolean {
    if (this.peekKind() === kind) {
      children.push(this.bump());
      return true;
    }
    if (kind === TokenKind.RBrace) this.braceBalance--;
    if (kind === TokenKind.Semicolon) {
      this.reportMissingText(
        diagMissingSemicolon(this.uri, this.previousTokenEndOffset(), this.lineIndex),
      );
    } else if (
      kind === TokenKind.RBrace ||
      kind === TokenKind.RParen ||
      kind === TokenKind.RBracket ||
      kind === TokenKind.LBrace ||
      kind === TokenKind.LParen ||
      kind === TokenKind.LBracket
    ) {
      this.reportMissingDelimiter(kind, expectedText);
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(
        diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, expectedText, found),
      );
    }
    return false;
  }

  /** Whether the current token stands on a later line than the previous one. */
  private isPreviousLineFinished(): boolean {
    return this.isAtEof() || this.startsLine[this.cursor] === 1;
  }

  /**
   * Where text missing at `offset` is reported: there, or up to the unexpected token on the same line.
   * The span has to touch the insertion, because the editor assigns quick fixes by position.
   */
  private missingTextSpan(offset: number): TextSpan {
    return { from: offset, to: this.isPreviousLineFinished() ? offset : this.currentSpan().to };
  }

  private reportMissingDelimiter(kind: TokenKind, delimiter: string): void {
    const offset = this.previousTokenEndOffset();
    const isCloser =
      kind === TokenKind.RBrace || kind === TokenKind.RParen || kind === TokenKind.RBracket;
    this.reportMissingText(
      diagUnmatchedDelimiter(
        this.uri,
        this.missingTextSpan(offset),
        this.lineIndex,
        delimiter,
        this.isPreviousLineFinished() ? undefined : this.peek().text,
        isCloser ? { offset, text: delimiter } : undefined,
      ),
    );
  }

  /** `)` behind values. In `f(x - > g(x))`, what stands between the error and this `)` is part of the error. */
  private expectClosingParen(children: GreenChild[]): void {
    if (this.lastErrorCursor === this.cursor && this.lastMissingTextCursor !== this.cursor) {
      const close = this.findBracketEnd(this.cursor, TokenKind.RParen);
      while (this.cursor < close) children.push(this.makeErrorToken());
    }
    this.expect(TokenKind.RParen, ")", children);
  }

  /** Whether a block without its `}` ends here, because the `)`, `]` or `,` belongs to the code around the block. */
  private isAtOuterCloser(): boolean {
    const k = this.peekKind();
    if (this.braceBalance <= 0 || (k !== TokenKind.RParen && k !== TokenKind.RBracket && k !== TokenKind.Comma)) return false;
    const isNoBrace = (closer: TokenKind | undefined): boolean => closer !== undefined && closer !== TokenKind.RBrace;
    // Behind a `,`, there is another argument
    if (this.expectedClosers.findLast(isNoBrace) !== (k === TokenKind.Comma ? TokenKind.RParen : k)) return false;
    // In `f(x -> { g(x)); });` it is surplus: behind it, every block and bracket up to the outermost `(` still has its end.
    const outermost = this.expectedClosers.findIndex(isNoBrace);
    let i = this.cursor + 1;
    for (let level = this.expectedClosers.length - 1; level >= outermost; level--) {
      const closer = this.expectedClosers[level];
      if (closer === undefined) continue;
      const end = this.findBracketEnd(i, closer);
      if (end === MEMO_FAIL) return true;
      i = end + 1;
    }
    return false;
  }

  /** `;` at the end of a statement or declaration. A stray `)` in front of it is the actual error. */
  private expectTerminator(children: GreenChild[]): void {
    const k = this.peekKind();
    if ((k === TokenKind.RParen || k === TokenKind.RBracket) && !this.isAtOuterCloser()) {
      this.pushDiag(
        diagSurplusBracket(this.uri, this.currentSpan(), this.lineIndex, this.peek().text),
      );
      children.push(this.makeErrorToken());
      if (this.peekKind() !== TokenKind.Semicolon) return;
    }
    this.expect(TokenKind.Semicolon, ";", children);
  }

  /**
   * `{` of a body. If it is missing and the file has a `}` too many, the body is parsed anyway,
   * so that its `}` does not close the surrounding class.
   */
  private expectBodyStart(children: GreenChild[]): boolean {
    if (this.peekKind() === TokenKind.LBrace) {
      children.push(this.bump());
      return true;
    }
    this.reportMissingDelimiter(TokenKind.LBrace, "{");
    if (this.braceBalance >= 0) return false;
    this.braceBalance++;
    return true;
  }

  /** `}` of a body that was opened at token `openIndex`. */
  private expectBodyEnd(openIndex: number, children: GreenChild[]): void {
    if (this.peekKind() === TokenKind.RBrace) {
      children.push(this.bump());
      return;
    }
    this.braceBalance--;
    // Reported even after another error at this token, unless other text has to be inserted here first
    if (this.lastMissingTextCursor === this.cursor) return;
    this.lastMissingTextCursor = this.cursor;
    this.lastErrorCursor = this.cursor;
    const needsOwnLine = this.isPreviousLineFinished();
    // On its own line, the `}` is independent of damage in the lines around it
    if (needsOwnLine ? this.isStructureLost() : this.isExplainedByEarlierError()) return;
    const insertion = needsOwnLine
      ? { offset: this.previousLineContentEnd(), text: `\n${this.lineIndentAt(openIndex)}}` }
      : { offset: this.previousTokenEndOffset(), text: " }" };
    this.addDiag(
      diagUnmatchedDelimiter(
        this.uri,
        this.missingTextSpan(insertion.offset),
        this.lineIndex,
        "}",
        this.isAtEof() ? undefined : this.peek().text,
        insertion,
      ),
    );
  }

  /** End of the previous token including comments behind it on the same line. */
  private previousLineContentEnd(): number {
    let end = this.previousTokenEndOffset();
    let pos = end;
    for (const trivia of this.peek(-1).trailingTrivia) {
      if (trivia.kind === TokenKind.Newline) break;
      pos += trivia.text.length;
      if (isCommentKind(trivia.kind)) end = pos;
    }
    return end;
  }

  /** Leading whitespace of the line that contains the given token. */
  private lineIndentAt(tokenIndex: number): string {
    const line = this.lineIndex.offsetToLineCol(this.tokenTextStarts[tokenIndex]!).line;
    const start = this.lineIndex.lineStartOffset(line);
    let end = start;
    while (this.source[end] === " " || this.source[end] === "\t") end++;
    return this.source.slice(start, end);
  }

  private makeErrorToken(): GreenNode {
    const tok = this.bumpErroneous();
    return createGreenNode(SyntaxKind.ErrorNode, [tok], GreenFlags.HasError);
  }

  // =========================================================================
  // Packrat-Memoized Speculative Lookaheads (O(1) cached per (index, prodId))
  // =========================================================================

  private memoGet(index: number, prodId: number): number {
    if (index < 0 || index >= this.tokens.length) return MEMO_FAIL;
    return this.memo[index * PROD_COUNT + prodId]!;
  }

  private memoSet(index: number, prodId: number, value: number): number {
    if (index >= 0 && index < this.tokens.length) {
      this.memo[index * PROD_COUNT + prodId] = value;
    }
    return value;
  }

  /**
   * Speculatively scan generic type arguments `<Type, ...>` starting at `startIndex`.
   * Returns the token index immediately after the matching `>` (or `MEMO_FAIL`).
   * Memoized per token index so nested `<` bombs like `a < b < c < ...` run in O(N).
   */
  private tryScanGenericTypeArguments(startIndex: number): number {
    const cached = this.memoGet(startIndex, PROD_GENERIC_ARGS);
    if (cached !== MEMO_UNKNOWN) return cached;

    const packed = this.scanGenericTypeArgumentsPacked(startIndex, 0);
    if (packed === MEMO_FAIL) {
      return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
    }
    const rem = packed & 3;
    if (rem !== 0) {
      // Unbalanced extra `>` at top level (e.g. `List<String>>`) — not a clean top-level match
      return MEMO_FAIL;
    }
    const endIndex = packed >>> 2;
    return this.memoSet(startIndex, PROD_GENERIC_ARGS, endIndex);
  }

  /**
   * Internal packed scanner returning `(index << 2) | remainingGt` (or `MEMO_FAIL`).
   * Tracks exact remaining `>` count from `>` (1), `>>` (2), `>>>` (3) so arbitrarily
   * nested generics (`List<List<String>>`, `A<B<C<D<E>>>>`) resolve accurately.
   */
  private scanGenericTypeArgumentsPacked(startIndex: number, depth: number): number {
    if (depth === 0) {
      const cached = this.memoGet(startIndex, PROD_GENERIC_ARGS);
      if (cached !== MEMO_UNKNOWN) {
        return cached === MEMO_FAIL ? MEMO_FAIL : (cached << 2);
      }
    } else {
      const cached = this.memoGet(startIndex, PROD_GENERIC_ARGS);
      if (cached >= 0) {
        return cached << 2;
      }
      if (cached === MEMO_FAIL) {
        return MEMO_FAIL;
      }
    }

    if (depth > MAX_NESTING || startIndex >= this.eofIndex) {
      return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
    }
    if (this.tokens[startIndex]!.kind !== TokenKind.Lt) {
      return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
    }

    let i = startIndex + 1;

    // Diamond `<>` (or `<<>>` when nested)
    if (i < this.eofIndex) {
      const k = this.tokens[i]!.kind;
      if (k === TokenKind.Gt) {
        const endIdx = i + 1;
        this.memoSet(startIndex, PROD_GENERIC_ARGS, endIdx);
        return endIdx << 2;
      }
      if (depth > 0 && k === TokenKind.GtGt) {
        return (i << 2) | 1;
      }
      if (depth > 0 && k === TokenKind.GtGtGt) {
        return (i << 2) | 2;
      }
    }

    while (i < this.eofIndex) {
      // Optional annotations before type arg
      while (i < this.eofIndex && this.tokens[i]!.kind === TokenKind.At) {
        i++;
        if (i < this.eofIndex && this.tokens[i]!.kind === TokenKind.Identifier) {
          i++;
        } else {
          return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
        }
      }

      let rem = 0;
      const kind = this.tokens[i]!.kind;
      if (kind === TokenKind.Question) {
        i++;
        if (
          i < this.eofIndex &&
          (this.tokens[i]!.kind === TokenKind.ExtendsKeyword ||
            this.tokens[i]!.kind === TokenKind.SuperKeyword)
        ) {
          i++;
          const packedType = this.scanTypePacked(i, depth + 1);
          if (packedType === MEMO_FAIL) {
            return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
          }
          i = packedType >>> 2;
          rem = packedType & 3;
        }
      } else {
        const packedType = this.scanTypePacked(i, depth + 1);
        if (packedType === MEMO_FAIL) {
          return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
        }
        i = packedType >>> 2;
        rem = packedType & 3;
      }

      // If an inner generic left remaining `>` characters on token `i`, consume one now
      if (rem > 0) {
        const nextRem = rem - 1;
        if (nextRem === 0) {
          const endIdx = i + 1;
          this.memoSet(startIndex, PROD_GENERIC_ARGS, endIdx);
          return endIdx << 2;
        }
        if (depth > 0) {
          return (i << 2) | nextRem;
        }
        return MEMO_FAIL;
      }

      if (i >= this.eofIndex) {
        return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
      }

      const sep = this.tokens[i]!.kind;
      if (sep === TokenKind.Comma) {
        i++;
        continue;
      }
      if (sep === TokenKind.Gt) {
        const endIdx = i + 1;
        this.memoSet(startIndex, PROD_GENERIC_ARGS, endIdx);
        return endIdx << 2;
      }
      if (sep === TokenKind.GtGt) {
        if (depth > 0) {
          return (i << 2) | 1;
        }
        return MEMO_FAIL;
      }
      if (sep === TokenKind.GtGtGt) {
        if (depth > 0) {
          return (i << 2) | 2;
        }
        return MEMO_FAIL;
      }
      return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
    }

    return this.memoSet(startIndex, PROD_GENERIC_ARGS, MEMO_FAIL);
  }

  /** Helper for speculative lookaheads: scan a Java type returning `(index << 2) | remainingGt`. */
  private scanTypePacked(startIndex: number, depth: number): number {
    if (depth > MAX_NESTING || startIndex >= this.eofIndex) return MEMO_FAIL;
    let i = startIndex;
    const first = this.tokens[i]!.kind;

    if (isPrimitiveTypeKeyword(first)) {
      i++;
    } else if (first === TokenKind.Identifier) {
      i++;
      while (i < this.eofIndex) {
        if (this.tokens[i]!.kind === TokenKind.Lt) {
          const genPacked = this.scanGenericTypeArgumentsPacked(i, depth + 1);
          if (genPacked === MEMO_FAIL) return MEMO_FAIL;
          i = genPacked >>> 2;
          const rem = genPacked & 3;
          if (rem > 0) {
            return (i << 2) | rem;
          }
        }
        if (
          i + 1 < this.eofIndex &&
          this.tokens[i]!.kind === TokenKind.Dot &&
          this.tokens[i + 1]!.kind === TokenKind.Identifier
        ) {
          i += 2;
        } else {
          break;
        }
      }
    } else {
      return MEMO_FAIL;
    }

    // Array dimensions `[]`
    while (
      i + 1 < this.eofIndex &&
      this.tokens[i]!.kind === TokenKind.LBracket &&
      this.tokens[i + 1]!.kind === TokenKind.RBracket
    ) {
      i += 2;
    }

    return i << 2;
  }

  /** Helper for top-level speculative lookaheads requiring `remainingGt === 0`. */
  private scanTypeAt(startIndex: number, depth: number): number {
    const packed = this.scanTypePacked(startIndex, depth);
    if (packed === MEMO_FAIL || (packed & 3) !== 0) return MEMO_FAIL;
    return packed >>> 2;
  }

  /** Speculatively check if `startIndex` starts a lambda (`x ->` or `(...) ->`). */
  private tryScanLambda(startIndex: number): number {
    const cached = this.memoGet(startIndex, PROD_LAMBDA);
    if (cached !== MEMO_UNKNOWN) return cached;

    if (startIndex >= this.eofIndex) {
      return this.memoSet(startIndex, PROD_LAMBDA, MEMO_FAIL);
    }

    // Single unparenthesized parameter: `x -> ...`
    if (
      (this.tokens[startIndex]!.kind === TokenKind.Identifier ||
        this.tokens[startIndex]!.kind === TokenKind.UnderscoreKeyword) &&
      startIndex + 1 < this.eofIndex &&
      this.tokens[startIndex + 1]!.kind === TokenKind.Arrow
    ) {
      return this.memoSet(startIndex, PROD_LAMBDA, startIndex + 2);
    }

    // Parenthesized parameter list: `(...) -> ...`
    if (this.tokens[startIndex]!.kind !== TokenKind.LParen) {
      return this.memoSet(startIndex, PROD_LAMBDA, MEMO_FAIL);
    }

    let i = startIndex + 1;
    let parenDepth = 1;
    while (i < this.eofIndex && parenDepth > 0) {
      const k = this.tokens[i]!.kind;
      if (k === TokenKind.LParen) {
        parenDepth++;
        if (parenDepth > MAX_NESTING) {
          return this.memoSet(startIndex, PROD_LAMBDA, MEMO_FAIL);
        }
      } else if (k === TokenKind.RParen) {
        parenDepth--;
      } else if (k === TokenKind.LBrace || k === TokenKind.RBrace || k === TokenKind.Semicolon) {
        return this.memoSet(startIndex, PROD_LAMBDA, MEMO_FAIL);
      }
      i++;
    }

    if (parenDepth === 0 && i < this.eofIndex && this.tokens[i]!.kind === TokenKind.Arrow) {
      return this.memoSet(startIndex, PROD_LAMBDA, i + 1);
    }

    return this.memoSet(startIndex, PROD_LAMBDA, MEMO_FAIL);
  }

  /** Speculatively check if `startIndex` starts a cast expression `(Type) expr`. */
  private tryScanCast(startIndex: number): number {
    const cached = this.memoGet(startIndex, PROD_CAST);
    if (cached !== MEMO_UNKNOWN) return cached;

    if (startIndex >= this.eofIndex || this.tokens[startIndex]!.kind !== TokenKind.LParen) {
      return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
    }

    let i = startIndex + 1;
    const isPrim = i < this.eofIndex && isPrimitiveTypeKeyword(this.tokens[i]!.kind);
    // Per JLS §3.9, `yield` is a restricted identifier and cannot be a type name
    if (
      i < this.eofIndex &&
      this.tokens[i]!.kind === TokenKind.Identifier &&
      this.tokens[i]!.text === "yield"
    ) {
      return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
    }

    const typeEnd = this.scanTypeAt(i, 1);
    if (typeEnd === MEMO_FAIL || typeEnd >= this.eofIndex) {
      return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
    }
    i = typeEnd;

    // Intersection cast bounds `(A & B)`
    while (i < this.eofIndex && this.tokens[i]!.kind === TokenKind.Amp) {
      const boundEnd = this.scanTypeAt(i + 1, 1);
      if (boundEnd === MEMO_FAIL) {
        return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
      }
      i = boundEnd;
    }

    if (i >= this.eofIndex || this.tokens[i]!.kind !== TokenKind.RParen) {
      return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
    }
    i++; // past `)`

    if (i >= this.eofIndex) {
      return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
    }

    const next = this.tokens[i]!.kind;
    if (isPrim) {
      // Primitive cast `(int) x`, `(double) -1`, `(char) (a + b)`
      if (
        next === TokenKind.Identifier ||
        next === TokenKind.LParen ||
        next === TokenKind.ThisKeyword ||
        next === TokenKind.SuperKeyword ||
        next === TokenKind.NewKeyword ||
        next === TokenKind.Plus ||
        next === TokenKind.Minus ||
        next === TokenKind.PlusPlus ||
        next === TokenKind.MinusMinus ||
        next === TokenKind.Bang ||
        next === TokenKind.Tilde ||
        next === TokenKind.SwitchKeyword ||
        isLiteralKind(next)
      ) {
        return this.memoSet(startIndex, PROD_CAST, i);
      }
      return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
    }

    // Reference type cast: cannot be followed by binary-only operators like `+`, `-`, `*`, `/`
    if (
      next === TokenKind.Identifier ||
      next === TokenKind.UnderscoreKeyword ||
      next === TokenKind.LParen ||
      next === TokenKind.ThisKeyword ||
      next === TokenKind.SuperKeyword ||
      next === TokenKind.NewKeyword ||
      next === TokenKind.Bang ||
      next === TokenKind.Tilde ||
      next === TokenKind.SwitchKeyword ||
      isLiteralKind(next)
    ) {
      return this.memoSet(startIndex, PROD_CAST, i);
    }

    return this.memoSet(startIndex, PROD_CAST, MEMO_FAIL);
  }

  /** Speculatively check if `startIndex` starts a local variable declaration (`[final] Type name`). */
  private tryScanLocalVarDecl(startIndex: number): number {
    const cached = this.memoGet(startIndex, PROD_LOCAL_VAR_DECL);
    if (cached !== MEMO_UNKNOWN) return cached;

    let i = startIndex;
    while (i < this.eofIndex) {
      const k = this.tokens[i]!.kind;
      if (k === TokenKind.FinalKeyword) {
        i++;
      } else if (k === TokenKind.At) {
        i++;
        if (i < this.eofIndex && this.tokens[i]!.kind === TokenKind.Identifier) {
          i++;
          if (i < this.eofIndex && this.tokens[i]!.kind === TokenKind.LParen) {
            const close = this.findBracketEnd(i + 1, TokenKind.RParen);
            if (close === MEMO_FAIL) return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
            i = close + 1;
          }
        } else {
          return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
        }
      } else {
        break;
      }
    }

    // Per JLS §3.9, `yield` is a restricted identifier and cannot be a type name
    if (
      i < this.eofIndex &&
      this.tokens[i]!.kind === TokenKind.Identifier &&
      this.tokens[i]!.text === "yield"
    ) {
      return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
    }

    const typeEnd = this.scanTypeAt(i, 1);
    if (typeEnd === MEMO_FAIL || typeEnd >= this.eofIndex) {
      return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
    }

    const nameKind = this.tokens[typeEnd]!.kind;
    if (nameKind === TokenKind.Identifier || nameKind === TokenKind.UnderscoreKeyword) {
      return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, typeEnd + 1);
    }

    return this.memoSet(startIndex, PROD_LOCAL_VAR_DECL, MEMO_FAIL);
  }

  // =========================================================================
  // Top-Level Compilation Unit
  // =========================================================================

  parseCompilationUnit(): GreenNode {
    const children: GreenChild[] = [];

    if (this.compilationMode === "snippet") {
      while (!this.isAtEof() && this.step()) {
        const prev = this.cursor;
        children.push(this.parseStatement());
        if (this.cursor === prev && !this.isAtEof()) {
          children.push(this.makeErrorToken());
        }
      }
    } else {
      // Optional package declaration (may have annotations before it)
      if (this.peekKind() === TokenKind.PackageKeyword) {
        children.push(this.parsePackageDecl());
      }

      // Imports
      while (!this.isAtEof() && this.peekKind() === TokenKind.ImportKeyword && this.step()) {
        const prev = this.cursor;
        children.push(this.parseImportDecl());
        if (this.cursor === prev && !this.isAtEof()) {
          children.push(this.makeErrorToken());
        }
      }

      // Type declarations (and in `compact_source` mode: top-level methods/fields)
      while (!this.isAtEof() && this.step()) {
        const prev = this.cursor;
        if (this.peekKind() === TokenKind.Semicolon) {
          children.push(createGreenNode(SyntaxKind.EmptyStmt, [this.bump()]));
        } else if (this.peekKind() === TokenKind.ImportKeyword) {
          children.push(this.parseImportDecl());
        } else if (this.peekKind() === TokenKind.PackageKeyword) {
          children.push(this.parsePackageDecl());
        } else if (this.compilationMode === "compact_source") {
          children.push(this.parseTopLevelOrMember(true));
        } else {
          children.push(this.parseTypeDecl());
        }
        if (this.cursor === prev && !this.isAtEof()) {
          children.push(this.makeErrorToken());
        }
      }
    }

    // Lossless safety net: if aborted early, sweep all remaining non-EOF tokens into an ErrorNode
    if (this.cursor < this.eofIndex) {
      const leftover: GreenChild[] = [];
      while (this.cursor < this.eofIndex) {
        leftover.push(this.bump());
      }
      children.push(createGreenNode(SyntaxKind.ErrorNode, leftover, GreenFlags.HasError));
    }

    // Always attach the final EOF token (with any trailing file trivia)
    children.push(this.tokens[this.eofIndex]!);
    return createGreenNode(SyntaxKind.CompilationUnit, children);
  }

  private parsePackageDecl(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `package`
    children.push(this.parseQualifiedName());
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.PackageDecl, children);
  }

  private parseImportDecl(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `import`
    if (this.peekKind() === TokenKind.StaticKeyword) {
      children.push(this.bump());
    }
    children.push(this.parseQualifiedName(true));
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.ImportDecl, children);
  }

  private parseQualifiedName(allowWildcard = false): GreenNode {
    const children: GreenChild[] = [];
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Bezeichner", found));
      return createGreenNode(SyntaxKind.QualifiedName, children, GreenFlags.HasError);
    }

    while (!this.isAtEof() && this.peekKind() === TokenKind.Dot && this.step()) {
      children.push(this.bump()); // `.`
      if (allowWildcard && this.peekKind() === TokenKind.Star) {
        children.push(this.bump());
        break;
      }
      if (this.peekKind() === TokenKind.Identifier) {
        children.push(this.bump());
      } else {
        const found = this.isAtEof() ? undefined : this.peek().text;
        this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Bezeichner nach `.`", found));
        return createGreenNode(SyntaxKind.QualifiedName, children, GreenFlags.HasError);
      }
    }

    return createGreenNode(SyntaxKind.QualifiedName, children);
  }

  // =========================================================================
  // Modifiers & Annotations
  // =========================================================================

  private isModifierStart(): boolean {
    const k = this.peekKind();
    if (k === TokenKind.At || isStandardModifierKeyword(k)) return true;
    if (this.isContextual("sealed")) {
      const next = this.peekKind(1);
      return (
        next === TokenKind.ClassKeyword ||
        next === TokenKind.InterfaceKeyword ||
        isStandardModifierKeyword(next) ||
        this.isContextual("sealed", 1) ||
        this.isNonSealedAt(1) ||
        next === TokenKind.At
      );
    }
    if (this.isNonSealedAt()) return true;
    return false;
  }

  private parseModifiers(): GreenNode | null {
    if (!this.isModifierStart()) return null;
    const children: GreenChild[] = [];

    while (!this.isAtEof() && this.isModifierStart() && this.step()) {
      const prev = this.cursor;
      if (this.peekKind() === TokenKind.At) {
        // Distinguish `@interface` annotation type declaration from annotation usage
        if (this.peekKind(1) === TokenKind.InterfaceKeyword) {
          break;
        }
        children.push(this.parseAnnotation());
      } else if (this.isNonSealedAt()) {
        children.push(this.bump()); // `non`
        children.push(this.bump()); // `-`
        children.push(this.bump()); // `sealed`
      } else {
        children.push(this.bump());
      }
      if (this.cursor === prev) break;
    }

    if (children.length === 0) return null;
    return createGreenNode(SyntaxKind.ModifierList, children);
  }

  private parseAnnotation(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `@`
    children.push(this.parseQualifiedName());
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseAnnotationArgumentList());
    }
    return createGreenNode(SyntaxKind.Annotation, children);
  }

  private parseAnnotationArgumentList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `(`
    if (!this.enterNesting()) {
      return createGreenNode(SyntaxKind.AnnotationArgumentList, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtEof() && this.peekKind() !== TokenKind.RParen && this.step()) {
        const prev = this.cursor;
        if (
          this.peekKind() === TokenKind.Identifier &&
          this.peekKind(1) === TokenKind.Assign
        ) {
          children.push(this.bump());
          children.push(this.bump());
        }
        if (this.peekKind() === TokenKind.LBrace) {
          children.push(this.parseArrayInitializer());
        } else {
          children.push(this.parseExpression());
        }
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expect(TokenKind.RParen, ")", children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.AnnotationArgumentList, children);
  }

  // =========================================================================
  // Type Declarations (Class, Interface, Enum, Record)
  // =========================================================================

  private isTypeDeclKeyword(): boolean {
    const k = this.peekKind();
    return (
      k === TokenKind.ClassKeyword ||
      k === TokenKind.InterfaceKeyword ||
      k === TokenKind.EnumKeyword ||
      (k === TokenKind.At && this.peekKind(1) === TokenKind.InterfaceKeyword) ||
      (this.isContextual("record") && this.peekKind(1) === TokenKind.Identifier)
    );
  }

  private parseTypeDecl(existingModifiers?: GreenNode | null): GreenNode {
    const modifiers = existingModifiers !== undefined ? existingModifiers : this.parseModifiers();
    const outerTypeName = this.enclosingTypeName;
    const isOuterInterface = this.isInInterface;
    this.enclosingTypeName = this.peek(1).text;
    this.isInInterface = this.peekKind() === TokenKind.InterfaceKeyword || this.peekKind() === TokenKind.At;
    const decl = this.parseTypeDeclBehindModifiers(modifiers);
    this.enclosingTypeName = outerTypeName;
    this.isInInterface = isOuterInterface;
    return decl;
  }

  private parseTypeDeclBehindModifiers(modifiers: GreenNode | null): GreenNode {
    const k = this.peekKind();

    if (k === TokenKind.ClassKeyword) {
      return this.parseClassOrInterfaceDecl(SyntaxKind.ClassDecl, modifiers);
    }
    if (k === TokenKind.InterfaceKeyword) {
      return this.parseClassOrInterfaceDecl(SyntaxKind.InterfaceDecl, modifiers);
    }
    if (k === TokenKind.At && this.peekKind(1) === TokenKind.InterfaceKeyword) {
      return this.parseAnnotationTypeDecl(modifiers);
    }
    if (k === TokenKind.EnumKeyword) {
      return this.parseEnumDecl(modifiers);
    }
    if (this.isContextual("record") && this.peekKind(1) === TokenKind.Identifier) {
      return this.parseRecordDecl(modifiers);
    }

    // Recovery: unexpected token at top level
    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);
    if (!this.isClassStructureLost) {
      const count = this.diagnostics.length;
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(
        diagExpectedSyntax(
          this.uri,
          this.currentSpan(),
          this.lineIndex,
          "eine Klassen-, Interface-, Enum- oder Record-Deklaration",
          found,
        ),
      );
      // `pubic class A {`: only this word is wrong
      this.isClassStructureLost = this.diagnostics.length > count && !this.isTypeDeclAt(this.cursor + 1);
    }
    if (!this.isAtEof()) {
      children.push(this.bumpErroneous());
    }
    return createGreenNode(SyntaxKind.ErrorNode, children, GreenFlags.HasError);
  }

  private isTypeDeclAt(index: number): boolean {
    let i = index;
    while (i < this.eofIndex && isStandardModifierKeyword(this.tokens[i]!.kind)) i++;
    if (i >= this.eofIndex) return false;
    const k = this.tokens[i]!.kind;
    return k === TokenKind.ClassKeyword || k === TokenKind.InterfaceKeyword || k === TokenKind.EnumKeyword || this.isRecordDeclAt(i);
  }

  private parseClassOrInterfaceDecl(
    nodeKind: typeof SyntaxKind.ClassDecl | typeof SyntaxKind.InterfaceDecl,
    modifiers: GreenNode | null,
  ): GreenNode {
    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);
    children.push(this.bump()); // `class` or `interface`

    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Klassennamen", found));
    }

    if (this.peekKind() === TokenKind.Lt) {
      children.push(this.parseTypeParameterList());
    }

    if (this.peekKind() === TokenKind.ExtendsKeyword) {
      children.push(this.bump());
      this.parseTypeList(children);
    }

    if (this.peekKind() === TokenKind.ImplementsKeyword) {
      children.push(this.bump());
      this.parseTypeList(children);
    }

    if (this.isContextual("permits")) {
      children.push(this.bump());
      this.parseTypeList(children);
    }

    children.push(this.parseClassBody());
    return createGreenNode(nodeKind, children);
  }

  private parseAnnotationTypeDecl(modifiers: GreenNode | null): GreenNode {
    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);
    children.push(this.bump()); // `@`
    children.push(this.bump()); // `interface`
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    }
    children.push(this.parseClassBody());
    return createGreenNode(SyntaxKind.InterfaceDecl, children);
  }

  private parseRecordDecl(modifiers: GreenNode | null): GreenNode {
    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);
    children.push(this.bump()); // `record`
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    }
    if (this.peekKind() === TokenKind.Lt) {
      children.push(this.parseTypeParameterList());
    }
    children.push(this.parseRecordHeader());

    if (this.peekKind() === TokenKind.ImplementsKeyword) {
      children.push(this.bump());
      this.parseTypeList(children);
    }

    children.push(this.parseClassBody());
    return createGreenNode(SyntaxKind.RecordDecl, children);
  }

  private parseRecordHeader(): GreenNode {
    const children: GreenChild[] = [];
    if (!this.expect(TokenKind.LParen, "(", children)) {
      return createGreenNode(SyntaxKind.RecordHeader, children, GreenFlags.HasError);
    }
    if (!this.enterNesting()) {
      return createGreenNode(SyntaxKind.RecordHeader, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtEof() && this.peekKind() !== TokenKind.RParen && this.step()) {
        const prev = this.cursor;
        children.push(this.parseRecordComponent());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expect(TokenKind.RParen, ")", children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.RecordHeader, children);
  }

  private parseRecordComponent(): GreenNode {
    const children: GreenChild[] = [];
    const mods = this.parseModifiers();
    if (mods !== null) children.push(mods);
    children.push(this.parseType());
    if (this.peekKind() === TokenKind.Ellipsis) {
      children.push(this.bump());
    }
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Komponentennamen"));
    }
    return createGreenNode(SyntaxKind.RecordComponent, children);
  }

  private parseEnumDecl(modifiers: GreenNode | null): GreenNode {
    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);
    children.push(this.bump()); // `enum`
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Enum-Namen"));
    }
    if (this.peekKind() === TokenKind.ImplementsKeyword) {
      children.push(this.bump());
      this.parseTypeList(children);
    }
    children.push(this.parseEnumBody());
    return createGreenNode(SyntaxKind.EnumDecl, children);
  }

  private parseEnumBody(): GreenNode {
    const children: GreenChild[] = [];
    const openIndex = this.cursor;
    if (!this.expectBodyStart(children)) {
      // The end of an inner type does not tell anything about the text behind the outer one
      if (this.nesting === 0) this.isClassStructureLost = true;
      return createGreenNode(SyntaxKind.EnumBody, children, GreenFlags.HasError);
    }
    if (!this.enterNesting(TokenKind.RBrace)) {
      return createGreenNode(SyntaxKind.EnumBody, children, GreenFlags.HasError);
    }
    try {
      // Enum constants
      while (
        !this.isAtEof() &&
        this.peekKind() !== TokenKind.RBrace &&
        this.peekKind() !== TokenKind.Semicolon &&
        this.step()
      ) {
        const prev = this.cursor;
        children.push(this.parseEnumConstant());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }

      if (this.peekKind() === TokenKind.Semicolon) {
        children.push(this.bump());
        while (!this.isAtEof() && this.peekKind() !== TokenKind.RBrace && this.step()) {
          const prev = this.cursor;
          children.push(this.parseClassMember());
          if (this.cursor === prev && !this.isAtEof() && this.peekKind() !== TokenKind.RBrace) {
            children.push(this.makeErrorToken());
          }
        }
      }

      this.expectBodyEnd(openIndex, children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.EnumBody, children);
  }

  private parseEnumConstant(): GreenNode {
    const children: GreenChild[] = [];
    while (this.peekKind() === TokenKind.At && this.step()) {
      children.push(this.parseAnnotation());
    }
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "eine Enum-Konstante"));
      return createGreenNode(SyntaxKind.EnumConstant, children, GreenFlags.HasError);
    }
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseArgumentList());
    }
    if (this.peekKind() === TokenKind.LBrace) {
      children.push(this.parseClassBody());
    }
    return createGreenNode(SyntaxKind.EnumConstant, children);
  }

  private parseClassBody(): GreenNode {
    const children: GreenChild[] = [];
    const openIndex = this.cursor;
    if (!this.expectBodyStart(children)) {
      // The end of an inner type does not tell anything about the text behind the outer one
      if (this.nesting === 0) this.isClassStructureLost = true;
      return createGreenNode(SyntaxKind.ClassBody, children, GreenFlags.HasError);
    }
    if (!this.enterNesting(TokenKind.RBrace)) {
      return createGreenNode(SyntaxKind.ClassBody, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtEof() && this.peekKind() !== TokenKind.RBrace && !this.isAtOuterCloser() && this.step()) {
        const prev = this.cursor;
        children.push(this.parseClassMember());
        if (this.cursor === prev && !this.isAtEof() && this.peekKind() !== TokenKind.RBrace) {
          children.push(this.makeErrorToken());
        }
      }
      this.expectBodyEnd(openIndex, children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.ClassBody, children);
  }

  private parseTopLevelOrMember(isCompactTopLevel: boolean): GreenNode {
    const modifiers = this.parseModifiers();
    if (this.isTypeDeclKeyword()) {
      return this.parseTypeDecl(modifiers);
    }
    return this.parseClassMemberWithModifiers(modifiers, isCompactTopLevel);
  }

  private parseClassMember(): GreenNode {
    if (this.peekKind() === TokenKind.Semicolon) {
      return createGreenNode(SyntaxKind.EmptyStmt, [this.bump()]);
    }
    const modifiers = this.parseModifiers();
    if (this.isTypeDeclKeyword()) {
      return this.parseTypeDecl(modifiers);
    }
    return this.parseClassMemberWithModifiers(modifiers, false);
  }

  /** Whether a method with these modifiers may have a block (JLS §8.4.7, §9.4.3). */
  private mayHaveBody(modifiers: GreenNode | null): boolean {
    const kinds = modifiers?.children.map((c) => c.kind) ?? [];
    return this.isInInterface
      ? [TokenKind.DefaultKeyword, TokenKind.StaticKeyword, TokenKind.PrivateKeyword].some((k) => kinds.includes(k))
      : !kinds.includes(TokenKind.AbstractKeyword) && !kinds.includes(TokenKind.NativeKeyword);
  }

  private parseClassMemberWithModifiers(
    modifiers: GreenNode | null,
    _isCompactTopLevel: boolean,
  ): GreenNode {
    // Static or instance initializer block: `static { ... }` or `{ ... }`
    if (this.peekKind() === TokenKind.LBrace) {
      const children: GreenChild[] = [];
      if (modifiers !== null) children.push(modifiers);
      children.push(this.parseBlock());
      return createGreenNode(SyntaxKind.InitializerBlock, children);
    }

    const children: GreenChild[] = [];
    if (modifiers !== null) children.push(modifiers);

    // Optional generic method/constructor type parameters `<T>`
    if (this.peekKind() === TokenKind.Lt) {
      children.push(this.parseTypeParameterList());
    }

    // Constructor: `Name(...) { ... }` or compact record constructor `Name { ... }`
    if (
      this.peekKind() === TokenKind.Identifier &&
      (this.peekKind(1) === TokenKind.LParen || this.peekKind(1) === TokenKind.LBrace)
    ) {
      children.push(this.bump()); // constructor name
      if (this.peekKind() === TokenKind.LParen) {
        children.push(this.parseParameterList());
      }
      if (this.peekKind() === TokenKind.ThrowsKeyword) {
        children.push(this.parseThrowsClause());
      }
      children.push(this.parseBlock());
      return createGreenNode(SyntaxKind.ConstructorDecl, children);
    }

    // Return type or field type (`void` or Type)
    if (this.peekKind() === TokenKind.VoidKeyword) {
      children.push(this.bump());
    } else if (
      isPrimitiveTypeKeyword(this.peekKind()) ||
      this.peekKind() === TokenKind.Identifier
    ) {
      children.push(this.parseType());
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(
        diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Typ oder eine Deklaration", found),
      );
      if (!this.isAtEof() && this.peekKind() !== TokenKind.RBrace) {
        children.push(this.bumpErroneous());
      }
      return createGreenNode(SyntaxKind.ErrorNode, children, GreenFlags.HasError);
    }

    // Member name
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Namen", found));
      return createGreenNode(SyntaxKind.ErrorNode, children, GreenFlags.HasError);
    }

    // Method declaration: `name(...) [throws ...] ({ ... } | ;)`
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseParameterList());
      // C-style trailing array dims on method return type
      while (this.peekKind() === TokenKind.LBracket && this.peekKind(1) === TokenKind.RBracket) {
        children.push(this.bump());
        children.push(this.bump());
      }
      if (this.peekKind() === TokenKind.ThrowsKeyword) {
        children.push(this.parseThrowsClause());
      }
      if (this.peekKind() === TokenKind.DefaultKeyword && !this.isMemberDeclStart()) {
        // Annotation element default value
        children.push(this.bump());
        children.push(this.parseVariableInitializer());
        this.expectTerminator(children);
      } else if (
        this.peekKind() === TokenKind.LBrace ||
        (this.braceBalance < 0 && this.peekKind() !== TokenKind.Semicolon && this.mayHaveBody(modifiers))
      ) {
        children.push(this.parseBlock());
      } else {
        this.expectTerminator(children);
      }
      return createGreenNode(SyntaxKind.MethodDecl, children);
    }

    // Field declaration: `Type a = 1, b[] = ...;`
    const firstVarChildren: GreenChild[] = [];
    this.parseVariableDeclaratorTail(firstVarChildren);
    if (firstVarChildren.length > 0) {
      children.push(createGreenNode(SyntaxKind.VariableDeclarator, firstVarChildren));
    }
    while (this.peekKind() === TokenKind.Comma && this.step()) {
      children.push(this.bump());
      children.push(this.parseVariableDeclarator());
    }
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.FieldDecl, children);
  }

  private parseParameterList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `(`
    if (!this.enterNesting()) {
      return createGreenNode(SyntaxKind.ParameterList, children, GreenFlags.HasError);
    }
    try {
      // `void f( {`: only the `)` is missing
      const isEmpty = this.peekKind() === TokenKind.LBrace;
      while (
        !isEmpty &&
        !this.isAtEof() &&
        this.peekKind() !== TokenKind.RParen &&
        this.step()
      ) {
        const prev = this.cursor;
        children.push(this.parseParameter());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expect(TokenKind.RParen, ")", children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.ParameterList, children);
  }

  private parseParameter(): GreenNode {
    const children: GreenChild[] = [];
    const mods = this.parseModifiers();
    if (mods !== null) children.push(mods);
    children.push(this.parseType());
    if (this.peekKind() === TokenKind.Ellipsis) {
      children.push(this.bump());
    }
    if (
      this.peekKind() === TokenKind.Identifier ||
      this.peekKind() === TokenKind.UnderscoreKeyword ||
      this.peekKind() === TokenKind.ThisKeyword
    ) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Parameternamen"));
    }
    while (this.peekKind() === TokenKind.LBracket && this.peekKind(1) === TokenKind.RBracket) {
      children.push(this.bump());
      children.push(this.bump());
    }
    return createGreenNode(SyntaxKind.Parameter, children);
  }

  private parseThrowsClause(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `throws`
    this.parseTypeList(children);
    return createGreenNode(SyntaxKind.ThrowsClause, children);
  }

  // =========================================================================
  // Types & Generics
  // =========================================================================

  private parseTypeList(target: GreenChild[]): void {
    target.push(this.parseType());
    while (this.peekKind() === TokenKind.Comma && this.step()) {
      target.push(this.bump());
      target.push(this.parseType());
    }
  }

  private parseTypeParameterList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `<`
    if (!this.enterNesting()) {
      return createGreenNode(SyntaxKind.TypeParameterList, children, GreenFlags.HasError);
    }
    if (this.genericDepth === 0) this.genericStart = this.cursor;
    this.genericDepth++;
    try {
      while (!this.isAtEof() && !this.isAtClosingGt() && this.step()) {
        const prev = this.cursor;
        children.push(this.parseTypeParameter());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.consumeClosingGt(children);
    } finally {
      this.genericDepth--;
      if (this.genericDepth === 0) {
        this.reportSpareGt();
      }
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.TypeParameterList, children);
  }

  private parseTypeParameter(): GreenNode {
    const children: GreenChild[] = [];
    while (this.peekKind() === TokenKind.At && this.step()) {
      children.push(this.parseAnnotation());
    }
    if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Typparameter"));
    }
    if (this.peekKind() === TokenKind.ExtendsKeyword) {
      children.push(this.bump());
      children.push(this.parseType());
      while (this.peekKind() === TokenKind.Amp && this.step()) {
        children.push(this.bump());
        children.push(this.parseType());
      }
    }
    return createGreenNode(SyntaxKind.TypeParameter, children);
  }

  private isAtClosingGt(): boolean {
    const k = this.peekKind();
    return k === TokenKind.Gt || k === TokenKind.GtGt || k === TokenKind.GtGtGt;
  }

  private consumeClosingGt(children: GreenChild[]): void {
    if (this.pendingGtCount > 0) {
      this.pendingGtCount--;
      return;
    }
    const k = this.peekKind();
    if (k === TokenKind.Gt) {
      children.push(this.bump());
    } else if (k === TokenKind.GtGt) {
      children.push(this.bump());
      this.pendingGtCount = 1;
    } else if (k === TokenKind.GtGtGt) {
      children.push(this.bump());
      this.pendingGtCount = 2;
    } else {
      this.reportMissingDelimiter(TokenKind.Gt, ">");
    }
  }

  /** `Box<String>>`: of the `>>`, only one closes something. */
  private reportSpareGt(): void {
    if (this.pendingGtCount === 0) return;
    this.pendingGtCount = 0;
    // An error inside of the brackets is the better message.
    if (this.lastErrorCursor >= this.genericStart) return;
    const end = this.previousTokenEndOffset();
    this.pushDiag(diagExpectedSyntax(this.uri, { from: end - 1, to: end }, this.lineIndex, "weniger `>`"));
  }

  private parseTypeArgumentList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `<`
    if (!this.enterNesting()) {
      return createGreenNode(SyntaxKind.TypeArgumentList, children, GreenFlags.HasError);
    }
    if (this.genericDepth === 0) this.genericStart = this.cursor;
    this.genericDepth++;
    try {
      while (!this.isAtEof() && !this.isAtClosingGt() && this.step()) {
        const prev = this.cursor;
        if (this.peekKind() === TokenKind.Question) {
          children.push(this.parseWildcardType());
        } else {
          children.push(this.parseType());
        }
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.consumeClosingGt(children);
    } finally {
      this.genericDepth--;
      if (this.genericDepth === 0) {
        this.reportSpareGt();
      }
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.TypeArgumentList, children);
  }

  private parseWildcardType(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `?`
    if (
      this.peekKind() === TokenKind.ExtendsKeyword ||
      this.peekKind() === TokenKind.SuperKeyword
    ) {
      children.push(this.bump());
      children.push(this.parseType());
    }
    return createGreenNode(SyntaxKind.WildcardType, children);
  }

  private parseType(): GreenNode {
    const children: GreenChild[] = [];
    while (this.peekKind() === TokenKind.At && this.step()) {
      children.push(this.parseAnnotation());
    }

    let baseNode: GreenNode;
    if (isPrimitiveTypeKeyword(this.peekKind())) {
      children.push(this.bump());
      baseNode = createGreenNode(SyntaxKind.PrimitiveType, children);
    } else if (this.peekKind() === TokenKind.Identifier) {
      children.push(this.bump());
      if (this.peekKind() === TokenKind.Lt) {
        children.push(this.parseTypeArgumentList());
      }
      while (
        this.peekKind() === TokenKind.Dot &&
        this.peekKind(1) === TokenKind.Identifier &&
        this.step()
      ) {
        children.push(this.bump()); // `.`
        children.push(this.bump()); // identifier
        if (this.peekKind() === TokenKind.Lt) {
          children.push(this.parseTypeArgumentList());
        }
      }
      baseNode = createGreenNode(SyntaxKind.TypeReference, children);
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Typ", found));
      return createGreenNode(SyntaxKind.TypeReference, children, GreenFlags.HasError);
    }

    // Array dimensions `[]`
    while (
      this.peekKind() === TokenKind.LBracket &&
      this.peekKind(1) === TokenKind.RBracket &&
      this.step()
    ) {
      const lb = this.bump();
      const rb = this.bump();
      baseNode = createGreenNode(SyntaxKind.ArrayType, [baseNode, lb, rb]);
    }

    return baseNode;
  }

  // =========================================================================
  // Statements
  // =========================================================================

  private parseBlock(): GreenNode {
    const children: GreenChild[] = [];
    const openIndex = this.cursor;
    const isThenBranch = openIndex === this.thenBranchCursor;
    if (!this.expectBodyStart(children)) {
      return createGreenNode(SyntaxKind.Block, children, GreenFlags.HasError);
    }
    if (!this.enterNesting(TokenKind.RBrace)) {
      return createGreenNode(SyntaxKind.Block, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtBlockEnd(isThenBranch) && this.step()) {
        const prev = this.cursor;
        children.push(this.parseBlockStatement());
        if (this.cursor === prev && !this.isAtEof() && this.peekKind() !== TokenKind.RBrace) {
          children.push(this.makeErrorToken());
        }
      }
      this.expectBodyEnd(openIndex, children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.Block, children);
  }

  /**
   * If a `}` is missing in the file, a block also ends in front of a class member,
   * the block of an `if` in front of its `else`, and that of a lambda expression in front of the `)` or `]` behind it.
   */
  private isAtBlockEnd(isThenBranch = false): boolean {
    return (
      this.isAtEof() ||
      this.peekKind() === TokenKind.RBrace ||
      (this.braceBalance > 0 &&
        ((isThenBranch && this.peekKind() === TokenKind.ElseKeyword) ||
          this.isAtOuterCloser() ||
          this.isMemberDeclStart()))
    );
  }

  /** Whether a declaration starts here that is only allowed directly in a class. */
  private isMemberDeclStart(): boolean {
    const start = this.cursor;
    if (this.memoGet(start, PROD_MEMBER_DECL) === MEMO_UNKNOWN) {
      this.memoSet(start, PROD_MEMBER_DECL, this.scanMemberDeclStart(start) ? start : MEMO_FAIL);
    }
    return this.memoGet(start, PROD_MEMBER_DECL) !== MEMO_FAIL;
  }

  private scanMemberDeclStart(startIndex: number): boolean {
    let i = startIndex;
    let isAbstract = false;
    // The limit keeps the lookahead linear for thousands of modifiers in a row
    for (let skipped = 0; ; skipped++) {
      const k = this.tokens[i]!.kind;
      const next = this.tokens[i + 1]?.kind;
      if (k === TokenKind.At && next === TokenKind.Identifier) {
        i += 2;
        if (this.tokens[i]!.kind === TokenKind.LParen) {
          const close = this.findBracketEnd(i + 1, TokenKind.RParen);
          if (close === MEMO_FAIL) return false;
          i = close + 1;
        }
      } else if (
        k === TokenKind.FinalKeyword ||
        k === TokenKind.AbstractKeyword ||
        k === TokenKind.DefaultKeyword ||
        (k === TokenKind.SynchronizedKeyword && next !== TokenKind.LParen)
      ) {
        if (k === TokenKind.AbstractKeyword) isAbstract = true;
        i++;
      } else {
        break;
      }
      if (skipped === MAX_NESTING) return false;
    }
    if (isMemberOnlyModifier(this.tokens[i]!.kind)) return true;
    if (this.tokens[i]!.kind === TokenKind.Lt) {
      i = this.findTypeParametersEnd(i);
      if (i === MEMO_FAIL) return false;
    }
    // Local records are allowed (JLS 14.3)
    return !this.isRecordDeclAt(i) && this.isMethodHeaderAt(i, isAbstract);
  }

  /**
   * Whether something starts here that cannot be part of an expression, so that the expression is
   * missing. On the same line, a keyword like `if` may also be meant as a name.
   */
  private isExpressionCutOff(): boolean {
    const k = this.peekKind();
    if (CLAUSE_KEYWORDS.has(k) || this.isMemberDeclStart()) return true;
    return this.startsLine[this.cursor] === 1 && (NON_EXPRESSION_KEYWORDS.has(k) || this.isVarDeclOnThisLine());
  }

  /** Whether `Type name` starts here, does not continue on the next line and is no parameter. */
  private isVarDeclOnThisLine(): boolean {
    const end = this.tryScanLocalVarDecl(this.cursor);
    if (end === MEMO_FAIL || this.startsLine.subarray(this.cursor + 1, end).includes(1)) return false;
    const next = this.tokens[end]!.kind;
    if (next === TokenKind.Assign || next === TokenKind.Semicolon) return true;
    // `a < b, c > d` may also be two arguments, and `RED when x` a guard
    if (this.tokens.slice(this.cursor, end).some((t) => t.kind === TokenKind.Lt || t.text === "when")) return false;
    const isParameter =
      next === TokenKind.RParen ||
      (next === TokenKind.Comma && this.tryScanLocalVarDecl(end + 1) !== MEMO_FAIL);
    return !isParameter;
  }

  /** `ArrayList<ArrayList<Integer> list =` on one line: a declaration, but the number of `>` does not match. */
  private isVarDeclWithWrongGt(): boolean {
    if (this.peekKind() !== TokenKind.Identifier || this.lastErrorCursor === this.cursor) return false;
    let depth = 0;
    let isInside = false;
    // The limit keeps the lookahead linear for thousands of tokens on one line
    const end = Math.min(this.cursor + MAX_NESTING, this.eofIndex);
    for (let i = this.cursor + 1; i < end && this.startsLine[i] === 0; i++) {
      const token = this.tokens[i]!;
      const previous = this.tokens[i - 1]!.kind;
      switch (token.kind) {
        case TokenKind.Lt:
          isInside = true;
          depth++;
          break;
        case TokenKind.Gt:
        case TokenKind.GtGt:
        case TokenKind.GtGtGt:
          if (!isInside) return false;
          depth -= token.text.length;
          break;
        case TokenKind.Identifier: {
          const next = this.tokens[i + 1]!.kind;
          if (next !== TokenKind.Assign && next !== TokenKind.Semicolon) break;
          // In `a < b;` or `a < b, c = 1;`, the last name belongs to a value.
          const isName = previous === TokenKind.Identifier || previous === TokenKind.RBracket || CLOSING_ANGLES.has(previous);
          return depth !== 0 && isName;
        }
        case TokenKind.Dot:
        case TokenKind.Comma:
        case TokenKind.Question:
        case TokenKind.ExtendsKeyword:
        case TokenKind.SuperKeyword:
        case TokenKind.LBracket:
        case TokenKind.RBracket:
          break;
        default:
          return false;
      }
    }
    return false;
  }

  /** Index behind the `>` that closes the type parameters starting at token `index`. */
  private findTypeParametersEnd(index: number): number {
    let depth = 0;
    for (let i = index; depth <= MAX_NESTING; i++) {
      switch (this.tokens[i]!.kind) {
        case TokenKind.Lt:
          depth++;
          break;
        case TokenKind.Gt:
        case TokenKind.GtGt:
        case TokenKind.GtGtGt:
          depth -= this.tokens[i]!.text.length;
          if (depth <= 0) return i + 1;
          break;
        case TokenKind.Identifier:
        case TokenKind.Comma:
        case TokenKind.Dot:
        case TokenKind.Amp:
        case TokenKind.Question:
        case TokenKind.ExtendsKeyword:
        case TokenKind.SuperKeyword:
          break;
        default:
          return MEMO_FAIL;
      }
    }
    return MEMO_FAIL;
  }

  private isRecordDeclAt(index: number): boolean {
    return this.tokens[index]!.text === "record" && this.tokens[index + 1]!.kind === TokenKind.Identifier;
  }

  /**
   * `void name(`, `Type name(...) {` or the constructor `Name(...) {` of the surrounding class.
   * `Type name(...);` only counts with `allowsNoBody` or in an interface if it cannot be a
   * misspelled statement like `retrun name();`.
   */
  private isMethodHeaderAt(index: number, allowsNoBody: boolean): boolean {
    const first = this.tokens[index]!;
    // Per JLS §3.9, `yield` cannot be a type name
    if (first.text === "yield") return false;
    const isVoid = first.kind === TokenKind.VoidKeyword;
    const isConstructor =
      first.kind === TokenKind.Identifier &&
      first.text === this.enclosingTypeName &&
      this.tokens[index + 1]!.kind === TokenKind.LParen;
    const nameIndex = isVoid ? index + 1 : isConstructor ? index : this.scanTypeAt(index, 1);
    if (nameIndex === MEMO_FAIL || nameIndex + 1 >= this.eofIndex) return false;
    if (
      this.tokens[nameIndex]!.kind !== TokenKind.Identifier ||
      this.tokens[nameIndex + 1]!.kind !== TokenKind.LParen
    ) {
      return false;
    }
    if (isVoid) return true;
    const firstParam = nameIndex + 2;
    if (
      this.tokens[firstParam]!.kind !== TokenKind.RParen &&
      !this.isParameterAt(firstParam)
    ) {
      return false;
    }
    const close = this.findBracketEnd(nameIndex + 2, TokenKind.RParen);
    if (close === MEMO_FAIL) return false;
    const next = this.tokens[close + 1]!.kind;
    const mayBeStatement =
      isConstructor ||
      (first.kind === TokenKind.Identifier &&
        /^[a-z]/.test(first.text) &&
        nameIndex === index + 1 &&
        close === firstParam);
    return (
      next === TokenKind.LBrace ||
      next === TokenKind.ThrowsKeyword ||
      ((allowsNoBody || (this.isInInterface && !mayBeStatement)) && next === TokenKind.Semicolon)
    );
  }

  /** `[final] Type name` or `[final] Type... name`. */
  private isParameterAt(index: number): boolean {
    if (this.tryScanLocalVarDecl(index) !== MEMO_FAIL) return true;
    const start = this.tokens[index]!.kind === TokenKind.FinalKeyword ? index + 1 : index;
    const typeEnd = this.scanTypeAt(start, 1);
    return typeEnd !== MEMO_FAIL && this.tokens[typeEnd]!.kind === TokenKind.Ellipsis;
  }

  /** Index of the `closer` that ends the bracket around the token at `index`. Only a `}` may have statements in front of it. */
  private findBracketEnd(index: number, closer: TokenKind): number {
    this.bracketEnds ??= findBracketEnds(this.tokens);
    const { ends, hasSemicolon } = this.bracketEnds;
    const end = ends[index] ?? MEMO_FAIL;
    if (end === MEMO_FAIL || this.tokens[end]!.kind !== closer) return MEMO_FAIL;
    return hasSemicolon[index] === 1 && closer !== TokenKind.RBrace ? MEMO_FAIL : end;
  }

  /** A class member inside a method although no `}` is missing. */
  private parseMisplacedMember(): GreenNode {
    this.pushDiag(diagMisplacedMember(this.uri, this.currentSpan(), this.lineIndex));
    // `private int x = 1;` still declares a usable variable
    let i = this.cursor;
    while (isStandardModifierKeyword(this.tokens[i]!.kind)) i++;
    const declEnd = this.tryScanLocalVarDecl(i);
    if (
      declEnd !== MEMO_FAIL &&
      !this.isRecordDeclAt(i) &&
      this.tokens[declEnd]!.kind !== TokenKind.LParen
    ) {
      return this.parseLocalVarDeclStmt();
    }
    return createGreenNode(SyntaxKind.ErrorNode, [this.parseClassMember()], GreenFlags.HasError);
  }

  private parseBlockStatement(): GreenNode {
    if (this.isMemberDeclStart()) {
      return this.parseMisplacedMember();
    }
    // Local class/record/interface/enum declaration
    if (
      this.peekKind() === TokenKind.ClassKeyword ||
      this.peekKind() === TokenKind.InterfaceKeyword ||
      this.peekKind() === TokenKind.EnumKeyword ||
      (this.isContextual("record") && this.peekKind(1) === TokenKind.Identifier)
    ) {
      return this.parseTypeDecl(null);
    }
    // Contextual `yield expr;` before local variable check (JLS §3.9: `yield` is not a type name)
    if (this.isContextual("yield") && this.isYieldStatementStart()) {
      return this.parseYieldStmt();
    }
    // Local variable declaration (Packrat-memoized)
    if (this.tryScanLocalVarDecl(this.cursor) !== MEMO_FAIL) {
      return this.parseLocalVarDeclStmt();
    }
    return this.parseStatement();
  }

  private parseStatement(): GreenNode {
    if (!this.enterNesting()) {
      return this.isAtEof()
        ? createGreenNode(SyntaxKind.ErrorNode, [], GreenFlags.HasError)
        : this.makeErrorToken();
    }
    try {
      const k = this.peekKind();
      switch (k) {
        case TokenKind.LBrace:
          return this.parseBlock();
        case TokenKind.Semicolon:
          return createGreenNode(SyntaxKind.EmptyStmt, [this.bump()]);
        case TokenKind.IfKeyword:
          return this.parseIfStmt();
        case TokenKind.WhileKeyword:
          return this.parseWhileStmt();
        case TokenKind.DoKeyword:
          return this.parseDoWhileStmt();
        case TokenKind.ForKeyword:
          return this.parseForStmt();
        case TokenKind.SwitchKeyword:
          return this.parseSwitchStmt();
        case TokenKind.TryKeyword:
          return this.parseTryStmt();
        case TokenKind.ReturnKeyword:
          return this.parseReturnStmt();
        case TokenKind.ThrowKeyword:
          return this.parseThrowStmt();
        case TokenKind.BreakKeyword:
          return this.parseBreakOrContinueStmt(SyntaxKind.BreakStmt);
        case TokenKind.ContinueKeyword:
          return this.parseBreakOrContinueStmt(SyntaxKind.ContinueStmt);
        case TokenKind.AssertKeyword:
          return this.parseAssertStmt();
        case TokenKind.SynchronizedKeyword:
          return this.parseSynchronizedStmt();
        default:
          break;
      }

      // Contextual `yield expr;`
      if (this.isContextual("yield") && this.isYieldStatementStart()) {
        return this.parseYieldStmt();
      }

      // Labeled statement: `label: stmt`
      if (k === TokenKind.Identifier && this.peekKind(1) === TokenKind.Colon) {
        const label = this.bump();
        const colon = this.bump();
        const stmt = this.parseStatement();
        return createGreenNode(SyntaxKind.LabeledStmt, [label, colon, stmt]);
      }

      // Local variable declaration in snippet / statement position
      if (this.tryScanLocalVarDecl(this.cursor) !== MEMO_FAIL || this.isVarDeclWithWrongGt()) {
        return this.parseLocalVarDeclStmt();
      }

      // Expression statement
      const start = this.cursor;
      const errorCursorBefore = this.lastErrorCursor;
      const expr = this.parseExpression();
      const children: GreenChild[] = [expr];
      // An error inside the expression is the better message
      if (this.lastErrorCursor === errorCursorBefore) {
        if (this.isElseCondition(start, expr)) {
          return this.parseElseCondition(start, expr);
        }
        if (!isStatementExpression(expr)) {
          return this.parseNonStatement(start, expr, errorCursorBefore === start);
        }
      }
      this.expectTerminator(children);
      return createGreenNode(SyntaxKind.ExprStmt, children);
    } finally {
      this.exitNesting();
    }
  }

  /** `else (x < 1) { ... }`: whether the expression behind `else` is meant as a condition. */
  private isElseCondition(start: number, expr: GreenNode): boolean {
    if (start !== this.elseBranchCursor) return false;
    if (this.peekKind() === TokenKind.LBrace) {
      return !isStatementExpression(expr) || !this.isPreviousLineFinished();
    }
    return (
      expr.kind === SyntaxKind.ParenthesizedExpr &&
      this.peekKind() !== TokenKind.Semicolon &&
      !this.isAtBlockEnd()
    );
  }

  /** Report the missing `if` behind `else` and go on as if it was there. */
  private parseElseCondition(start: number, expr: GreenNode): GreenNode {
    this.pushMissingAfterPrevious(
      diagElseCondition(
        this.uri,
        this.tokenSpan(start - 1),
        { from: this.tokenTextStarts[start]!, to: this.previousTokenEndOffset() },
        this.lineIndex,
        expr.kind === SyntaxKind.ParenthesizedExpr,
      ),
    );
    const children: GreenChild[] = [expr];
    this.parseIfBranches(children);
    return createGreenNode(SyntaxKind.IfStmt, children);
  }

  /** Report an expression that is no statement, unless its start was reported before, and skip the rest of its line. */
  private parseNonStatement(start: number, expr: GreenNode, isReported: boolean): GreenNode {
    if (!isReported) {
      this.pushMissingAfterPrevious(
        diagNotAStatement(
          this.uri,
          { from: this.tokenTextStarts[start]!, to: this.previousTokenEndOffset() },
          this.lineIndex,
        ),
      );
    }
    const children: GreenChild[] = [expr];
    while (
      !this.isPreviousLineFinished() &&
      !this.isAtOuterCloser() &&
      this.peekKind() !== TokenKind.Semicolon &&
      this.peekKind() !== TokenKind.LBrace &&
      this.peekKind() !== TokenKind.RBrace &&
      this.step()
    ) {
      children.push(this.makeErrorToken());
    }
    if (this.peekKind() === TokenKind.Semicolon) children.push(this.bump());
    return createGreenNode(SyntaxKind.ExprStmt, children, GreenFlags.HasError);
  }

  private isYieldStatementStart(): boolean {
    const next = this.peekKind(1);
    // `yield ++x;` gives a value, `yield++;` changes a variable.
    if (next === TokenKind.PlusPlus || next === TokenKind.MinusMinus) return this.peekKind(2) !== TokenKind.Semicolon;
    return (
      next !== TokenKind.Semicolon &&
      next !== TokenKind.Assign &&
      next !== TokenKind.Dot &&
      next !== TokenKind.Colon &&
      next !== TokenKind.LBracket &&
      !isAssignmentOperator(next) &&
      next !== TokenKind.Eof
    );
  }

  private parseYieldStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `yield`
    children.push(this.parseExpression());
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.YieldStmt, children);
  }

  private parseLocalVarDeclStmt(): GreenNode {
    const children: GreenChild[] = [];
    const mods = this.parseModifiers();
    if (mods !== null) children.push(mods);
    children.push(this.parseType());
    children.push(this.parseVariableDeclarator());
    while (this.peekKind() === TokenKind.Comma && this.step()) {
      children.push(this.bump());
      children.push(this.parseVariableDeclarator());
    }
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.LocalVarDeclStmt, children);
  }

  private parseVariableDeclarator(): GreenNode {
    const children: GreenChild[] = [];
    if (
      this.peekKind() === TokenKind.Identifier ||
      this.peekKind() === TokenKind.UnderscoreKeyword
    ) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Variablennamen"));
    }
    this.parseVariableDeclaratorTail(children);
    return createGreenNode(SyntaxKind.VariableDeclarator, children);
  }

  private parseVariableDeclaratorTail(children: GreenChild[]): void {
    while (
      this.peekKind() === TokenKind.LBracket &&
      this.peekKind(1) === TokenKind.RBracket &&
      this.step()
    ) {
      children.push(this.bump());
      children.push(this.bump());
    }
    if (this.peekKind() === TokenKind.Assign) {
      children.push(this.bump());
      children.push(this.parseVariableInitializer());
    }
  }

  private parseVariableInitializer(): GreenNode {
    if (this.peekKind() === TokenKind.LBrace) {
      return this.parseArrayInitializer();
    }
    return this.parseExpression();
  }

  private parseArrayInitializer(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `{`
    if (!this.enterNesting(TokenKind.RBrace)) {
      return createGreenNode(SyntaxKind.ArrayInitializer, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtEof() && this.peekKind() !== TokenKind.RBrace && this.step()) {
        const prev = this.cursor;
        children.push(this.parseVariableInitializer());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expect(TokenKind.RBrace, "}", children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.ArrayInitializer, children);
  }

  /** `(…)` behind `if`, `while`, `switch` or `synchronized` */
  private parseParenthesized(children: GreenChild[]): void {
    this.expect(TokenKind.LParen, "(", children);
    children.push(this.parseInside(TokenKind.RParen, () => this.parseExpression()));
    this.expect(TokenKind.RParen, ")", children);
  }

  private parseIfStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `if`
    this.parseParenthesized(children);
    this.parseIfBranches(children);
    return createGreenNode(SyntaxKind.IfStmt, children);
  }

  private parseIfBranches(children: GreenChild[]): void {
    this.thenBranchCursor = this.cursor;
    children.push(this.parseStatement());
    if (this.peekKind() === TokenKind.ElseKeyword) {
      children.push(this.bump());
      this.elseBranchCursor = this.cursor;
      children.push(this.parseStatement());
    }
  }

  private parseWhileStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `while`
    this.parseParenthesized(children);
    children.push(this.parseStatement());
    return createGreenNode(SyntaxKind.WhileStmt, children);
  }

  private parseDoWhileStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `do`
    children.push(this.parseStatement());
    this.expect(TokenKind.WhileKeyword, "while", children);
    this.parseParenthesized(children);
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.DoWhileStmt, children);
  }

  private parseForStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `for`
    this.expect(TokenKind.LParen, "(", children);

    // Check for enhanced-for: `for ([final] Type name : iterable)`
    const declEnd = this.tryScanLocalVarDecl(this.cursor);
    if (declEnd !== MEMO_FAIL) {
      // Skip optional `[]` after variable name
      let probe = declEnd;
      while (
        probe + 1 < this.eofIndex &&
        this.tokens[probe]!.kind === TokenKind.LBracket &&
        this.tokens[probe + 1]!.kind === TokenKind.RBracket
      ) {
        probe += 2;
      }
      if (probe < this.eofIndex && this.tokens[probe]!.kind === TokenKind.Colon) {
        const mods = this.parseModifiers();
        if (mods !== null) children.push(mods);
        children.push(this.parseType());
        children.push(this.bump()); // identifier
        while (this.peekKind() === TokenKind.LBracket && this.peekKind(1) === TokenKind.RBracket) {
          children.push(this.bump());
          children.push(this.bump());
        }
        children.push(this.bump()); // `:`
        children.push(this.parseInside(TokenKind.RParen, () => this.parseExpression()));
        this.expect(TokenKind.RParen, ")", children);
        children.push(this.parseStatement());
        return createGreenNode(SyntaxKind.EnhancedForStmt, children);
      }
    }

    // Classic `for (init; cond; update)`
    if (this.peekKind() !== TokenKind.Semicolon) {
      if (declEnd !== MEMO_FAIL) {
        const initChildren: GreenChild[] = [];
        const mods = this.parseModifiers();
        if (mods !== null) initChildren.push(mods);
        initChildren.push(this.parseType());
        initChildren.push(this.parseVariableDeclarator());
        while (this.peekKind() === TokenKind.Comma && this.step()) {
          initChildren.push(this.bump());
          initChildren.push(this.parseVariableDeclarator());
        }
        children.push(createGreenNode(SyntaxKind.LocalVarDeclStmt, initChildren));
      } else {
        children.push(this.parseExpression());
        while (this.peekKind() === TokenKind.Comma && this.step()) {
          children.push(this.bump());
          children.push(this.parseExpression());
        }
      }
    }
    this.expect(TokenKind.Semicolon, ";", children);

    if (this.peekKind() !== TokenKind.Semicolon && this.peekKind() !== TokenKind.RParen) {
      children.push(this.parseExpression());
    }
    this.expect(TokenKind.Semicolon, ";", children);

    if (this.peekKind() !== TokenKind.RParen) {
      children.push(this.parseExpression());
      while (this.peekKind() === TokenKind.Comma && this.step()) {
        children.push(this.bump());
        children.push(this.parseExpression());
      }
    }
    this.expect(TokenKind.RParen, ")", children);
    children.push(this.parseStatement());
    return createGreenNode(SyntaxKind.ForStmt, children);
  }

  private parseSwitchStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `switch`
    this.parseParenthesized(children);
    children.push(this.parseSwitchBlock());
    return createGreenNode(SyntaxKind.SwitchStmt, children);
  }

  private parseSwitchExpr(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `switch`
    this.parseParenthesized(children);
    children.push(this.parseSwitchBlock());
    return createGreenNode(SyntaxKind.SwitchExpr, children);
  }

  private parseSwitchBlock(): GreenNode {
    const children: GreenChild[] = [];
    const openIndex = this.cursor;
    if (!this.expectBodyStart(children)) {
      return createGreenNode(SyntaxKind.SwitchBlock, children, GreenFlags.HasError);
    }
    if (!this.enterNesting(TokenKind.RBrace)) {
      return createGreenNode(SyntaxKind.SwitchBlock, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtBlockEnd() && this.step()) {
        const prev = this.cursor;
        if (
          this.peekKind() === TokenKind.CaseKeyword ||
          this.peekKind() === TokenKind.DefaultKeyword
        ) {
          children.push(this.parseSwitchRule());
        } else {
          children.push(this.parseBlockStatement());
        }
        if (this.cursor === prev && !this.isAtEof() && this.peekKind() !== TokenKind.RBrace) {
          children.push(this.makeErrorToken());
        }
      }
      this.expectBodyEnd(openIndex, children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.SwitchBlock, children);
  }

  private parseSwitchRule(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.parseSwitchLabel());

    if (this.peekKind() === TokenKind.Arrow) {
      children.push(this.bump()); // `->`
      if (this.peekKind() === TokenKind.LBrace) {
        children.push(this.parseBlock());
      } else if (this.peekKind() === TokenKind.ThrowKeyword) {
        children.push(this.parseThrowStmt());
      } else {
        children.push(this.parseExpression());
        this.expectTerminator(children);
      }
    } else if (this.peekKind() === TokenKind.Colon) {
      children.push(this.bump()); // `:`
      while (
        !this.isAtBlockEnd() &&
        this.peekKind() !== TokenKind.CaseKeyword &&
        this.peekKind() !== TokenKind.DefaultKeyword &&
        this.step()
      ) {
        const prev = this.cursor;
        children.push(this.parseBlockStatement());
        if (this.cursor === prev) break;
      }
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "`->` oder `:`"));
    }

    return createGreenNode(SyntaxKind.SwitchRule, children);
  }

  private parseSwitchLabel(): GreenNode {
    const children: GreenChild[] = [];
    if (this.peekKind() === TokenKind.DefaultKeyword) {
      children.push(this.bump());
      return createGreenNode(SyntaxKind.SwitchLabel, children);
    }
    children.push(this.bump()); // `case`

    // Pattern or comma-separated case constants
    while (!this.isAtEof() && this.step()) {
      const prev = this.cursor;
      if (this.peekKind() === TokenKind.DefaultKeyword) {
        children.push(this.bump());
      } else {
        const patEnd = this.tryScanLocalVarDecl(this.cursor);
        const afterPatTok = patEnd !== MEMO_FAIL && patEnd < this.eofIndex ? this.tokens[patEnd] : undefined;
        const isValidPatternFollower =
          afterPatTok !== undefined &&
          (afterPatTok.kind === TokenKind.Arrow ||
            afterPatTok.kind === TokenKind.Colon ||
            afterPatTok.kind === TokenKind.Comma ||
            (afterPatTok.kind === TokenKind.Identifier && afterPatTok.text === "when"));

        if (patEnd !== MEMO_FAIL && isValidPatternFollower) {
          const patChildren: GreenChild[] = [];
          const mods = this.parseModifiers();
          if (mods !== null) patChildren.push(mods);
          patChildren.push(this.parseType());
          patChildren.push(this.bump());
          children.push(createGreenNode(SyntaxKind.TypePattern, patChildren));
        } else {
          // Use `parseTernaryExpression` so `case RED -> ...` and `case (1) -> ...` do not parse as lambdas
          children.push(this.parseTernaryExpression());
        }
      }

      if (this.isContextual("when")) {
        children.push(this.bump()); // `when`
        children.push(this.parseTernaryExpression());
      }

      if (this.peekKind() === TokenKind.Comma) {
        children.push(this.bump());
      } else {
        break;
      }
      if (this.cursor === prev) break;
    }

    return createGreenNode(SyntaxKind.SwitchLabel, children);
  }

  private parseTryStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `try`
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseResourceList());
    }
    children.push(this.parseBlock());
    while (this.peekKind() === TokenKind.CatchKeyword && this.step()) {
      children.push(this.parseCatchClause());
    }
    if (this.peekKind() === TokenKind.FinallyKeyword) {
      children.push(this.parseFinallyClause());
    }
    return createGreenNode(SyntaxKind.TryStmt, children);
  }

  private parseResourceList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `(`
    if (!this.enterNesting(TokenKind.RParen)) {
      return createGreenNode(SyntaxKind.ResourceList, children, GreenFlags.HasError);
    }
    try {
      while (!this.isAtEof() && this.peekKind() !== TokenKind.RParen && this.step()) {
        const prev = this.cursor;
        children.push(this.parseResource());
        if (this.peekKind() === TokenKind.Semicolon) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expect(TokenKind.RParen, ")", children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.ResourceList, children);
  }

  private parseResource(): GreenNode {
    const children: GreenChild[] = [];
    if (this.tryScanLocalVarDecl(this.cursor) !== MEMO_FAIL) {
      const mods = this.parseModifiers();
      if (mods !== null) children.push(mods);
      children.push(this.parseType());
      children.push(this.parseVariableDeclarator());
    } else {
      children.push(this.parseExpression());
    }
    return createGreenNode(SyntaxKind.Resource, children);
  }

  private parseCatchClause(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `catch`
    const isOpened = this.expect(TokenKind.LParen, "(", children);
    const mods = this.parseModifiers();
    if (mods !== null) children.push(mods);
    children.push(this.parseType());
    while (this.peekKind() === TokenKind.Pipe && this.step()) {
      children.push(this.bump());
      children.push(this.parseType());
    }
    if (
      this.peekKind() === TokenKind.Identifier ||
      this.peekKind() === TokenKind.UnderscoreKeyword
    ) {
      children.push(this.bump());
    } else {
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Exception-Namen"));
    }
    // `catch Exception e {`: one message for both brackets
    if (isOpened || this.peekKind() === TokenKind.RParen) this.expect(TokenKind.RParen, ")", children);
    children.push(this.parseBlock());
    return createGreenNode(SyntaxKind.CatchClause, children);
  }

  private parseFinallyClause(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `finally`
    children.push(this.parseBlock());
    return createGreenNode(SyntaxKind.FinallyClause, children);
  }

  private parseReturnStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `return`
    if (
      this.peekKind() !== TokenKind.Semicolon &&
      !this.isAtEof() &&
      this.peekKind() !== TokenKind.RBrace &&
      !this.isExpressionCutOff()
    ) {
      children.push(this.parseExpression());
    }
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.ReturnStmt, children);
  }

  private parseThrowStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `throw`
    children.push(this.parseExpression());
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.ThrowStmt, children);
  }

  private parseBreakOrContinueStmt(
    kind: typeof SyntaxKind.BreakStmt | typeof SyntaxKind.ContinueStmt,
  ): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `break` or `continue`
    if (this.peekKind() === TokenKind.Identifier && this.isLabelReference()) {
      children.push(this.bump());
    }
    this.expectTerminator(children);
    return createGreenNode(kind, children);
  }

  /** Whether the statement ends behind the name at the cursor. Otherwise the name belongs to the next one. */
  private isLabelReference(): boolean {
    const next = this.peekKind(1);
    if (next === TokenKind.Semicolon) return true;
    const endsHere =
      next === TokenKind.RBrace ||
      next === TokenKind.Eof ||
      CLAUSE_KEYWORDS.has(next) ||
      this.startsLine[this.cursor + 1] === 1;
    return this.startsLine[this.cursor] === 0 && endsHere;
  }

  private parseAssertStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `assert`
    children.push(this.parseExpression());
    if (this.peekKind() === TokenKind.Colon) {
      children.push(this.bump());
      children.push(this.parseExpression());
    }
    this.expectTerminator(children);
    return createGreenNode(SyntaxKind.AssertStmt, children);
  }

  private parseSynchronizedStmt(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `synchronized`
    this.parseParenthesized(children);
    children.push(this.parseBlock());
    return createGreenNode(SyntaxKind.SynchronizedStmt, children);
  }

  // =========================================================================
  // Expressions (Pratt / Precedence Climbing)
  // =========================================================================

  /** Parses an expression in brackets that end with `closer`. */
  private parseInside(closer: TokenKind, parse: () => GreenNode): GreenNode {
    this.expectedClosers.push(closer);
    const node = parse();
    this.expectedClosers.pop();
    return node;
  }

  private parseExpression(): GreenNode {
    return this.parseAssignmentExpression();
  }

  private parseAssignmentExpression(): GreenNode {
    if (!this.enterNesting()) {
      return this.isAtEof()
        ? createGreenNode(SyntaxKind.ErrorNode, [], GreenFlags.HasError)
        : this.makeErrorToken();
    }
    try {
      // Lambda check (Packrat-memoized)
      if (this.tryScanLambda(this.cursor) !== MEMO_FAIL) {
        return this.parseLambdaExpr();
      }

      const left = this.parseTernaryExpression();
      if (isAssignmentOperator(this.peekKind())) {
        const op = this.bump();
        const right = this.parseAssignmentExpression();
        return createGreenNode(SyntaxKind.AssignmentExpr, [left, op, right]);
      }
      return left;
    } finally {
      this.exitNesting();
    }
  }

  private parseLambdaExpr(): GreenNode {
    const children: GreenChild[] = [];
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseLambdaParameterList());
    } else {
      children.push(this.bump()); // single identifier / `_`
    }
    this.expect(TokenKind.Arrow, "->", children);
    if (this.peekKind() === TokenKind.LBrace) {
      children.push(this.parseBlock());
    } else {
      children.push(this.parseExpression());
    }
    return createGreenNode(SyntaxKind.LambdaExpr, children);
  }

  private parseLambdaParameterList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `(`
    while (!this.isAtEof() && this.peekKind() !== TokenKind.RParen && this.step()) {
      const prev = this.cursor;
      // Typed parameter `(int a, var b)` vs untyped `(a, b)`
      if (
        (this.peekKind() === TokenKind.Identifier ||
          this.peekKind() === TokenKind.UnderscoreKeyword) &&
        (this.peekKind(1) === TokenKind.Comma || this.peekKind(1) === TokenKind.RParen)
      ) {
        children.push(createGreenNode(SyntaxKind.Parameter, [this.bump()]));
      } else {
        children.push(this.parseParameter());
      }
      if (this.peekKind() === TokenKind.Comma) {
        children.push(this.bump());
      } else {
        break;
      }
      if (this.cursor === prev) break;
    }
    this.expect(TokenKind.RParen, ")", children);
    return createGreenNode(SyntaxKind.ParameterList, children);
  }

  private parseTernaryExpression(): GreenNode {
    const cond = this.parseBinaryExpression(3);
    if (this.peekKind() === TokenKind.Question) {
      const q = this.bump();
      const thenExpr = this.parseExpression();
      const children: GreenChild[] = [cond, q, thenExpr];
      this.expect(TokenKind.Colon, ":", children);
      children.push(this.parseAssignmentExpression());
      return createGreenNode(SyntaxKind.TernaryExpr, children);
    }
    return cond;
  }

  private parseBinaryExpression(minPrec: number): GreenNode {
    if (!this.enterNesting()) {
      return this.isAtEof()
        ? createGreenNode(SyntaxKind.ErrorNode, [], GreenFlags.HasError)
        : this.makeErrorToken();
    }
    try {
      let left = this.parseUnaryExpression();

      while (!this.isAtEof() && this.step()) {
        const opKind = this.peekKind();
        const prec = getBinaryPrecedence(opKind);
        if (prec < minPrec) break;

        if (opKind === TokenKind.InstanceofKeyword) {
          const kw = this.bump();
          const children: GreenChild[] = [left, kw];
          const mods = this.parseModifiers();
          if (mods !== null) children.push(mods);
          children.push(this.parseType());
          if (
            this.peekKind() === TokenKind.Identifier ||
            this.peekKind() === TokenKind.UnderscoreKeyword
          ) {
            const patVar = this.bump();
            children.push(createGreenNode(SyntaxKind.TypePattern, [patVar]));
          }
          left = createGreenNode(SyntaxKind.InstanceofExpr, children);
          continue;
        }

        const op = this.bump();
        const right = this.parseBinaryExpression(prec + 1);
        left = createGreenNode(SyntaxKind.BinaryExpr, [left, op, right]);
      }

      return left;
    } finally {
      this.exitNesting();
    }
  }

  private parseUnaryExpression(): GreenNode {
    if (!this.enterNesting()) {
      return this.isAtEof()
        ? createGreenNode(SyntaxKind.ErrorNode, [], GreenFlags.HasError)
        : this.makeErrorToken();
    }
    try {
      const k = this.peekKind();
      if (
        k === TokenKind.Plus ||
        k === TokenKind.Minus ||
        k === TokenKind.PlusPlus ||
        k === TokenKind.MinusMinus ||
        k === TokenKind.Bang ||
        k === TokenKind.Tilde
      ) {
        const op = this.bump();
        const operand = this.parseUnaryExpression();
        return createGreenNode(SyntaxKind.UnaryExpr, [op, operand]);
      }

      // Cast expression `(Type) expr` (Packrat-memoized)
      if (k === TokenKind.LParen && this.tryScanCast(this.cursor) !== MEMO_FAIL) {
        const children: GreenChild[] = [];
        children.push(this.bump()); // `(`
        children.push(this.parseType());
        while (this.peekKind() === TokenKind.Amp && this.step()) {
          children.push(this.bump());
          children.push(this.parseType());
        }
        this.expect(TokenKind.RParen, ")", children);
        if (this.tryScanLambda(this.cursor) !== MEMO_FAIL) {
          children.push(this.parseLambdaExpr());
        } else {
          children.push(this.parseUnaryExpression());
        }
        return createGreenNode(SyntaxKind.CastExpr, children);
      }

      return this.parsePostfixExpression();
    } finally {
      this.exitNesting();
    }
  }

  private parsePostfixExpression(): GreenNode {
    let expr = this.parsePrimaryExpression();

    while (!this.isAtEof() && this.step()) {
      const k = this.peekKind();

      // Member access `.name`, `.class`, `.this`, `.<T>call(...)`, `.new ...`
      if (k === TokenKind.Dot) {
        const dot = this.bump();
        if (this.peekKind() === TokenKind.ClassKeyword) {
          expr = createGreenNode(SyntaxKind.ClassLiteralExpr, [expr, dot, this.bump()]);
          continue;
        }
        if (this.peekKind() === TokenKind.ThisKeyword || this.peekKind() === TokenKind.SuperKeyword) {
          expr = createGreenNode(SyntaxKind.MemberAccessExpr, [expr, dot, this.bump()]);
          continue;
        }
        if (this.peekKind() === TokenKind.NewKeyword) {
          expr = createGreenNode(SyntaxKind.MemberAccessExpr, [expr, dot, this.parseNewExpr()]);
          continue;
        }
        const children: GreenChild[] = [expr, dot];
        if (this.peekKind() === TokenKind.Lt && this.tryScanGenericTypeArguments(this.cursor) !== MEMO_FAIL) {
          children.push(this.parseTypeArgumentList());
        }
        if (this.peekKind() === TokenKind.Identifier) {
          children.push(this.bump());
        } else {
          const found = this.isAtEof() ? undefined : this.peek().text;
          this.pushDiag(
            diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Feld- oder Methodennamen nach `.`", found),
          );
          expr = createGreenNode(SyntaxKind.MemberAccessExpr, children, GreenFlags.HasError);
          break;
        }
        expr = createGreenNode(SyntaxKind.MemberAccessExpr, children);
        continue;
      }

      // Method / constructor call `expr(args)`
      if (k === TokenKind.LParen) {
        const args = this.parseArgumentList();
        expr = createGreenNode(SyntaxKind.CallExpr, [expr, args]);
        continue;
      }

      // Array indexing `expr[idx]` or array type before `::new` / `.class` (`String[]::new`, `String[].class`)
      if (k === TokenKind.LBracket) {
        if (this.peekKind(1) === TokenKind.RBracket) {
          const lb = this.bump();
          const rb = this.bump();
          expr = createGreenNode(SyntaxKind.ArrayType, [expr, lb, rb]);
          continue;
        }
        const lb = this.bump();
        let indexExpr = this.parseInside(TokenKind.RBracket, () => this.parseTernaryExpression());
        // `a[i = 1]` is legal, but `a[0 = 1;` lacks the `]` in front of `=`
        if (isAssignmentOperator(this.peekKind()) && this.findBracketEnd(this.cursor, TokenKind.RBracket) !== MEMO_FAIL) {
          const op = this.bump();
          const right = this.parseAssignmentExpression();
          indexExpr = createGreenNode(SyntaxKind.AssignmentExpr, [indexExpr, op, right]);
        }
        const children: GreenChild[] = [expr, lb, indexExpr];
        this.expect(TokenKind.RBracket, "]", children);
        expr = createGreenNode(SyntaxKind.ArrayAccessExpr, children);
        continue;
      }

      // Method reference `Type::method` or `Type::new`
      if (k === TokenKind.DoubleColon) {
        const dc = this.bump();
        const children: GreenChild[] = [expr, dc];
        if (this.peekKind() === TokenKind.Lt && this.tryScanGenericTypeArguments(this.cursor) !== MEMO_FAIL) {
          children.push(this.parseTypeArgumentList());
        }
        if (this.peekKind() === TokenKind.Identifier || this.peekKind() === TokenKind.NewKeyword) {
          children.push(this.bump());
        } else {
          this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Methodennamen oder `new` nach `::`"));
        }
        expr = createGreenNode(SyntaxKind.MethodRefExpr, children);
        continue;
      }

      // Postfix `++` / `--`
      if (k === TokenKind.PlusPlus || k === TokenKind.MinusMinus) {
        expr = createGreenNode(SyntaxKind.PostfixExpr, [expr, this.bump()]);
        continue;
      }

      break;
    }

    return expr;
  }

  /** Generic type before `::`, e.g. `List<String>::size` or `Map.Entry<String, Integer>::getKey`. */
  private isGenericTypeOfMethodRef(): boolean {
    let ahead = 1;
    while (this.peekKind(ahead) === TokenKind.Dot && this.peekKind(ahead + 1) === TokenKind.Identifier) ahead += 2;
    if (this.peekKind(ahead) !== TokenKind.Lt) return false;
    let end = this.tryScanGenericTypeArguments(this.cursor + ahead);
    if (end === MEMO_FAIL) return false;
    while (this.tokens[end]?.kind === TokenKind.LBracket && this.tokens[end + 1]?.kind === TokenKind.RBracket) end += 2;
    return this.tokens[end]?.kind === TokenKind.DoubleColon;
  }

  /** In `(a, b) - > a`, the only error is the gap in the arrow: skips what is left in front of the `)`. */
  private skipParametersOfBrokenArrow(children: GreenChild[]): boolean {
    const close = this.findBracketEnd(this.cursor, TokenKind.RParen);
    if (close === MEMO_FAIL || close + 2 >= this.eofIndex) return false;
    if (this.tokens[close + 1]!.kind !== TokenKind.Minus || this.tokens[close + 2]!.kind !== TokenKind.Gt) return false;
    while (this.cursor < close) children.push(this.makeErrorToken());
    return true;
  }

  private parsePrimaryExpression(): GreenNode {
    const k = this.peekKind();

    if (this.isExpressionCutOff()) return this.parseMissingExpression();
    if (isLiteralKind(k)) {
      return createGreenNode(SyntaxKind.LiteralExpr, [this.bump()]);
    }
    if (k === TokenKind.ThisKeyword) {
      return createGreenNode(SyntaxKind.ThisExpr, [this.bump()]);
    }
    if (k === TokenKind.SuperKeyword) {
      return createGreenNode(SyntaxKind.SuperExpr, [this.bump()]);
    }
    if (k === TokenKind.Identifier || k === TokenKind.UnderscoreKeyword) {
      if (this.isGenericTypeOfMethodRef()) return this.parseType();
      return createGreenNode(SyntaxKind.IdentifierExpr, [this.bump()]);
    }
    if (k === TokenKind.NewKeyword) {
      return this.parseNewExpr();
    }
    if (k === TokenKind.SwitchKeyword) {
      return this.parseSwitchExpr();
    }
    if (k === TokenKind.LParen) {
      const children: GreenChild[] = [this.bump()];
      if (this.enterNesting(TokenKind.RParen)) {
        try {
          const isParameter = this.peekKind() === TokenKind.RParen || this.peekKind() === TokenKind.FinalKeyword;
          if (!isParameter || !this.skipParametersOfBrokenArrow(children)) {
            children.push(this.parseExpression());
          }
          if (this.peekKind() !== TokenKind.RParen) this.skipParametersOfBrokenArrow(children);
          this.expectClosingParen(children);
        } finally {
          this.exitNesting();
        }
      }
      return createGreenNode(SyntaxKind.ParenthesizedExpr, children);
    }
    if (isPrimitiveTypeKeyword(k) || k === TokenKind.VoidKeyword) {
      // `int.class`, `int[].class`, `void.class`, `int[]::new`
      return createGreenNode(SyntaxKind.PrimitiveType, [this.bump()]);
    }

    return this.parseMissingExpression();
  }

  /** Error recovery: emit diagnostic without losing tokens. */
  private parseMissingExpression(): GreenNode {
    const k = this.peekKind();
    const found = this.isAtEof() ? undefined : this.peek().text;
    this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Ausdruck", found));
    if (
      !this.isAtEof() &&
      !this.isExpressionCutOff() &&
      k !== TokenKind.Semicolon &&
      k !== TokenKind.RParen &&
      k !== TokenKind.RBrace &&
      k !== TokenKind.RBracket &&
      k !== TokenKind.Comma
    ) {
      return this.makeErrorToken();
    }
    return createGreenNode(SyntaxKind.ErrorNode, [], GreenFlags.HasError);
  }

  private parseNewExpr(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `new`

    // Optional constructor type arguments `new <String>Foo()`
    if (this.peekKind() === TokenKind.Lt) {
      children.push(this.parseTypeArgumentList());
    }

    // Base type (primitive for arrays or class type)
    if (isPrimitiveTypeKeyword(this.peekKind())) {
      children.push(createGreenNode(SyntaxKind.PrimitiveType, [this.bump()]));
    } else if (this.peekKind() === TokenKind.Identifier) {
      const typeChildren: GreenChild[] = [this.bump()];
      if (this.peekKind() === TokenKind.Lt) {
        typeChildren.push(this.parseTypeArgumentList());
      }
      while (
        this.peekKind() === TokenKind.Dot &&
        this.peekKind(1) === TokenKind.Identifier &&
        this.step()
      ) {
        typeChildren.push(this.bump());
        typeChildren.push(this.bump());
        if (this.peekKind() === TokenKind.Lt) {
          typeChildren.push(this.parseTypeArgumentList());
        }
      }
      children.push(createGreenNode(SyntaxKind.TypeReference, typeChildren));
    } else {
      const found = this.isAtEof() ? undefined : this.peek().text;
      this.pushDiag(diagExpectedSyntax(this.uri, this.currentSpan(), this.lineIndex, "einen Typ nach `new`", found));
      return createGreenNode(SyntaxKind.NewExpr, children, GreenFlags.HasError);
    }

    // Array creation: `new int[10]`, `new int[]{1, 2}`, `new String[3][]`
    if (this.peekKind() === TokenKind.LBracket) {
      while (this.peekKind() === TokenKind.LBracket && this.step()) {
        children.push(this.bump()); // `[`
        if (this.peekKind() !== TokenKind.RBracket) {
          children.push(this.parseInside(TokenKind.RBracket, () => this.parseExpression()));
        }
        this.expect(TokenKind.RBracket, "]", children);
      }
      if (this.peekKind() === TokenKind.LBrace) {
        children.push(this.parseArrayInitializer());
      }
      return createGreenNode(SyntaxKind.ArrayCreationExpr, children);
    }

    // Class instance creation: `new Foo(args)` [+ optional anonymous class `{ ... }`]
    if (this.peekKind() === TokenKind.LParen) {
      children.push(this.parseArgumentList());
    } else {
      this.expect(TokenKind.LParen, "(", children);
    }
    if (this.peekKind() === TokenKind.LBrace) {
      const isOuterInterface = this.isInInterface;
      this.isInInterface = false;
      children.push(this.parseClassBody());
      this.isInInterface = isOuterInterface;
    }
    return createGreenNode(SyntaxKind.NewExpr, children);
  }

  private parseArgumentList(): GreenNode {
    const children: GreenChild[] = [];
    children.push(this.bump()); // `(`
    if (!this.enterNesting(TokenKind.RParen)) {
      return createGreenNode(SyntaxKind.ArgumentList, children, GreenFlags.HasError);
    }
    try {
      // `f(;`: only the `)` is missing
      const isEmpty = this.peekKind() === TokenKind.Semicolon;
      while (
        !isEmpty &&
        !this.isAtEof() &&
        this.peekKind() !== TokenKind.RParen &&
        this.step()
      ) {
        const prev = this.cursor;
        children.push(this.parseExpression());
        if (this.peekKind() === TokenKind.Comma) {
          children.push(this.bump());
        } else {
          break;
        }
        if (this.cursor === prev) break;
      }
      this.expectClosingParen(children);
    } finally {
      this.exitNesting();
    }
    return createGreenNode(SyntaxKind.ArgumentList, children);
  }
}

/**
 * Parse a Java 21 source file into a lossless Green/Red CST with German syntax diagnostics
 * and extracted comment directives.
 *
 * Invariant: `reconstructText(result.root) === source` ALWAYS holds.
 */
export function parseJava(source: string, options: ParseOptions = {}): ParseResult {
  const uri: FileUri = options.uri ?? "ws:///Unnamed.java";
  const compilationMode: CompilationUnitMode = options.compilationMode ?? "standard";
  const lexResult = lexJava(source, { uri });
  const parser = new JavaParser(
    source,
    lexResult.tokens,
    uri,
    lexResult.lineIndex,
    compilationMode,
    lexResult.diagnostics,
  );
  const greenRoot = parser.parseCompilationUnit();
  const root = createRedRoot(greenRoot);

  return {
    source,
    uri,
    lineIndex: lexResult.lineIndex,
    greenRoot,
    root,
    tokens: lexResult.tokens,
    diagnostics: parser.getDiagnostics(),
    directives: lexResult.directives,
    stepsUsed: parser.getStepsUsed(),
  };
}
