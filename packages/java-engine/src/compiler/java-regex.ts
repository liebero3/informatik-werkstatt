/**
 * Regular expressions for `String.split` (`@oide/java-engine/compiler`).
 *
 * Written from the public `java.util.regex.Pattern` and `String.split` API documentation.
 * The matcher simulates all alternatives in lockstep (priority-ordered threads) instead of
 * backtracking, so patterns such as `(a+)+b` cannot blow up: one search needs at most
 * `text length x program size` steps, and a work budget bounds repeated searches.
 */

/** Exception a pattern raises; the names are those of the Java API. */
export type JavaRegexErrorKind = "PatternSyntaxException" | "UnsupportedOperationException";

export class JavaRegexError extends Error {
  readonly kind: JavaRegexErrorKind;

  constructor(kind: JavaRegexErrorKind, message: string) {
    super(message);
    this.name = "JavaRegexError";
    this.kind = kind;
  }
}

const MAX_PROGRAM_SIZE = 4_000;
const MAX_GROUP_NESTING = 100;
/** Stops after about a fifth of a second; 200 000 characters may still take 40 steps each. */
const MAX_MATCH_WORK = 8_000_000;

type CodePointTest = (cp: number) => boolean;
type Anchor = "start" | "end" | "end_before_newline" | "word_boundary" | "no_word_boundary";

type RegexNode =
  | { readonly type: "char"; readonly test: CodePointTest }
  | { readonly type: "anchor"; readonly anchor: Anchor }
  | { readonly type: "sequence"; readonly items: readonly RegexNode[] }
  | { readonly type: "alternation"; readonly items: readonly RegexNode[] }
  | {
      readonly type: "repeat";
      readonly item: RegexNode;
      readonly min: number;
      /** `Infinity` when unbounded. */
      readonly max: number;
      readonly lazy: boolean;
    };

type Instruction =
  | { readonly op: "char"; readonly test: CodePointTest }
  | { readonly op: "anchor"; readonly anchor: Anchor }
  /** Continue at `first`; try `second` with lower priority. */
  | { op: "split"; first: number; second: number }
  | { op: "jump"; target: number }
  | { readonly op: "match" };

export interface JavaRegex {
  /** Set when the pattern contains no operators at all; allows a plain text search. */
  readonly literal: string | null;
  readonly program: readonly Instruction[];
  /**
   * Whether a search only starts at whole characters. Java does so for patterns that name
   * characters outside the Basic Multilingual Plane, such as `[^a]`, `\W` or an emoji. Other
   * patterns, such as the empty one, also match between the two halves of such a character.
   */
  readonly startsAtWholeCharacters: boolean;
}

/** Whether `pos` lies between the two halves of a character that spans two positions. */
function isInsideCharacter(text: string, pos: number): boolean {
  return pos > 0 && text.codePointAt(pos - 1)! > 0xffff;
}

const isSurrogate = (cp: number): boolean => cp >= 0xd800 && cp <= 0xdfff;

// ---------------------------------------------------------------------------
// Character classes
// ---------------------------------------------------------------------------

const inRange = (cp: number, from: number, to: number): boolean => cp >= from && cp <= to;
const isDigit: CodePointTest = (cp) => inRange(cp, 0x30, 0x39);
const isLower: CodePointTest = (cp) => inRange(cp, 0x61, 0x7a);
const isUpper: CodePointTest = (cp) => inRange(cp, 0x41, 0x5a);
const isAlpha: CodePointTest = (cp) => isLower(cp) || isUpper(cp);
const isAlnum: CodePointTest = (cp) => isAlpha(cp) || isDigit(cp);
const isWord: CodePointTest = (cp) => isAlnum(cp) || cp === 0x5f;
const isSpace: CodePointTest = (cp) => cp === 0x20 || inRange(cp, 0x09, 0x0d);
const isPunct: CodePointTest = (cp) => inRange(cp, 0x21, 0x7e) && !isAlnum(cp);
const isVerticalSpace: CodePointTest = (cp) =>
  inRange(cp, 0x0a, 0x0d) || cp === 0x85 || cp === 0x2028 || cp === 0x2029;
const isHorizontalSpace: CodePointTest = (cp) =>
  cp === 0x20 ||
  cp === 0x09 ||
  cp === 0xa0 ||
  cp === 0x1680 ||
  cp === 0x180e ||
  inRange(cp, 0x2000, 0x200a) ||
  cp === 0x202f ||
  cp === 0x205f ||
  cp === 0x3000;
const isLineTerminator: CodePointTest = (cp) =>
  cp === 0x0a || cp === 0x0d || cp === 0x85 || cp === 0x2028 || cp === 0x2029;

const not =
  (test: CodePointTest): CodePointTest =>
  (cp) =>
    !test(cp);

const unicode =
  (property: RegExp): CodePointTest =>
  (cp) =>
    property.test(String.fromCodePoint(cp));

const PREDEFINED_CLASSES: ReadonlyMap<string, CodePointTest> = new Map([
  ["d", isDigit],
  ["D", not(isDigit)],
  ["w", isWord],
  ["W", not(isWord)],
  ["s", isSpace],
  ["S", not(isSpace)],
  ["h", isHorizontalSpace],
  ["H", not(isHorizontalSpace)],
  ["v", isVerticalSpace],
  ["V", not(isVerticalSpace)],
]);

const isLetter = unicode(/\p{L}/u);
const isUppercaseLetter = unicode(/\p{Lu}/u);
const isLowercaseLetter = unicode(/\p{Ll}/u);
const isDecimalNumber = unicode(/\p{Nd}/u);

/** `\p{...}`: the POSIX classes of the API documentation, all within ASCII. */
const POSIX_CLASSES: ReadonlyMap<string, CodePointTest> = new Map([
  ["Lower", isLower],
  ["Upper", isUpper],
  ["ASCII", (cp: number) => cp <= 0x7f],
  ["Alpha", isAlpha],
  ["Digit", isDigit],
  ["Alnum", isAlnum],
  ["Punct", isPunct],
  ["Graph", (cp: number) => inRange(cp, 0x21, 0x7e)],
  ["Print", (cp: number) => inRange(cp, 0x20, 0x7e)],
  ["Blank", (cp: number) => cp === 0x20 || cp === 0x09],
  ["Cntrl", (cp: number) => cp <= 0x1f || cp === 0x7f],
  ["XDigit", (cp: number) => isDigit(cp) || inRange(cp, 0x41, 0x46) || inRange(cp, 0x61, 0x66)],
  ["Space", isSpace],
]);

const UNICODE_CLASSES: ReadonlyMap<string, CodePointTest> = new Map([
  ["L", isLetter],
  ["IsL", isLetter],
  ["Lu", isUppercaseLetter],
  ["IsLu", isUppercaseLetter],
  ["Ll", isLowercaseLetter],
  ["IsLl", isLowercaseLetter],
  ["Nd", isDecimalNumber],
  ["IsNd", isDecimalNumber],
  ["IsDigit", isDecimalNumber],
  ["IsAlphabetic", unicode(/\p{Alphabetic}/u)],
  ["IsUppercase", unicode(/\p{Uppercase}/u)],
  ["IsLowercase", unicode(/\p{Lowercase}/u)],
]);

const CONTROL_ESCAPES: ReadonlyMap<string, number> = new Map([
  ["t", 0x09],
  ["n", 0x0a],
  ["r", 0x0d],
  ["f", 0x0c],
  ["a", 0x07],
  ["e", 0x1b],
]);

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class PatternParser {
  private readonly pattern: string;
  private pos = 0;
  private nesting = 0;
  /** Set when the pattern names a character or class beyond the Basic Multilingual Plane. */
  namesWideCharacters = false;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  parse(): RegexNode {
    const node = this.parseAlternation();
    if (this.pos < this.pattern.length) {
      throw this.syntaxError("Zu einer schließenden Klammer ')' fehlt die öffnende.", ")");
    }
    return node;
  }

  /** `literal`: character the learner probably meant to search for, to show the escaped form. */
  private syntaxError(reason: string, literal?: string): JavaRegexError {
    const hint =
      literal !== undefined
        ? ` Suchst du das Zeichen ${literal} selbst, schreibe "\\\\${literal}".`
        : "";
    return new JavaRegexError(
      "PatternSyntaxException",
      `Das Suchmuster "${this.pattern}" ist ungültig: ${reason}${hint}`,
    );
  }

  private unsupported(feature: string): JavaRegexError {
    return new JavaRegexError(
      "UnsupportedOperationException",
      `Die Werkstatt unterstützt ${feature} in Suchmustern nicht (Suchmuster "${this.pattern}").`,
    );
  }

  private peek(offset = 0): string {
    return this.pattern[this.pos + offset] ?? "";
  }

  private nextCodePoint(): number {
    const cp = this.pattern.codePointAt(this.pos)!;
    this.pos += cp > 0xffff ? 2 : 1;
    return this.noteCodePoint(cp);
  }

  private noteCodePoint(cp: number): number {
    if (cp > 0xffff || isSurrogate(cp)) this.namesWideCharacters = true;
    return cp;
  }

  private parseAlternation(): RegexNode {
    const items = [this.parseSequence()];
    while (this.peek() === "|") {
      this.pos += 1;
      items.push(this.parseSequence());
    }
    return items.length === 1 ? items[0]! : { type: "alternation", items };
  }

  private parseSequence(): RegexNode {
    const items: RegexNode[] = [];
    while (this.pos < this.pattern.length && this.peek() !== "|" && this.peek() !== ")") {
      if (this.pattern.startsWith("\\Q", this.pos)) {
        items.push(...this.parseQuotation());
        continue;
      }
      items.push(this.parseQuantifiers(this.parseAtom()));
    }
    return items.length === 1 ? items[0]! : { type: "sequence", items };
  }

  /** `\Q...\E`: everything in between is literal; a quantifier applies to the last character. */
  private parseQuotation(): RegexNode[] {
    const end = this.pattern.indexOf("\\E", this.pos + 2);
    const text = this.pattern.slice(this.pos + 2, end < 0 ? undefined : end);
    this.pos = end < 0 ? this.pattern.length : end + 2;
    const items = Array.from(text, (ch) => charNode(this.noteCodePoint(ch.codePointAt(0)!)));
    const last = items.pop();
    return last === undefined ? items : [...items, this.parseQuantifiers(last)];
  }

  private parseAtom(): RegexNode {
    const ch = this.peek();
    switch (ch) {
      case "(":
        return this.parseGroup();
      case "[":
        this.pos += 1;
        return { type: "char", test: this.parseClass() };
      case ".":
        this.pos += 1;
        return { type: "char", test: not(isLineTerminator) };
      case "^":
        this.pos += 1;
        return { type: "anchor", anchor: "start" };
      case "$":
        this.pos += 1;
        return { type: "anchor", anchor: "end_before_newline" };
      case "*":
      case "+":
      case "?":
        throw this.syntaxError(`Vor '${ch}' fehlt, was wiederholt werden soll.`, ch);
      case "{":
        throw this.syntaxError("Vor '{' fehlt, was wiederholt werden soll.", ch);
      case "\\":
        return this.parseEscape();
      default:
        return charNode(this.nextCodePoint());
    }
  }

  private parseGroup(): RegexNode {
    this.pos += 1;
    if (this.peek() === "?") {
      const named = /^\?<[A-Za-z][A-Za-z0-9]*>/.exec(this.pattern.slice(this.pos, this.pos + 200));
      if (this.peek(1) === ":") {
        this.pos += 2;
      } else if (named !== null) {
        this.pos += named[0].length;
      } else if (/^\?(?:<?[=!]|>)/.test(this.pattern.slice(this.pos, this.pos + 3))) {
        throw this.unsupported("vorausschauende und zurückschauende Gruppen wie (?=...)");
      } else if (/^\?[idmsuxU-]*[:)]/.test(this.pattern.slice(this.pos, this.pos + 20))) {
        throw this.unsupported("Schalter wie (?i)");
      } else {
        throw this.syntaxError("Nach '(?' steht eine unbekannte Angabe.");
      }
    }
    this.nesting += 1;
    if (this.nesting > MAX_GROUP_NESTING) {
      throw this.unsupported("so tief verschachtelte Klammern");
    }
    const inner = this.parseAlternation();
    this.nesting -= 1;
    if (this.peek() !== ")") {
      throw this.syntaxError("Eine öffnende Klammer '(' wird nicht geschlossen.", "(");
    }
    this.pos += 1;
    return inner;
  }

  private parseQuantifiers(atom: RegexNode): RegexNode {
    let node = atom;
    let first = true;
    while (true) {
      const ch = this.peek();
      let min: number;
      let max: number;
      if (first && (ch === "*" || ch === "+" || ch === "?")) {
        this.pos += 1;
        min = ch === "+" ? 1 : 0;
        max = ch === "?" ? 1 : Infinity;
      } else if (ch === "{") {
        [min, max] = this.parseCounts();
      } else {
        return node;
      }
      first = false;
      const lazy = this.peek() === "?";
      if (lazy) {
        this.pos += 1;
      } else if (this.peek() === "+") {
        throw this.unsupported("besitzergreifende Wiederholungen wie a++");
      }
      node = { type: "repeat", item: node, min, max, lazy };
    }
  }

  private parseCounts(): [number, number] {
    const counts = /^\{(\d+)(,(\d*))?/.exec(this.pattern.slice(this.pos, this.pos + 40));
    if (counts === null) {
      throw this.syntaxError("In den geschweiften Klammern fehlt eine Anzahl.", "{");
    }
    this.pos += counts[0].length;
    if (this.peek() !== "}") {
      throw this.syntaxError("Eine geschweifte Klammer '{' wird nicht geschlossen.", "{");
    }
    this.pos += 1;
    const min = Number(counts[1]);
    const max = counts[2] === undefined ? min : counts[3] === "" ? Infinity : Number(counts[3]);
    if (max < min || min > 0x7fffffff || (max !== Infinity && max > 0x7fffffff)) {
      throw this.syntaxError(`Der Bereich ${counts[0]}} ist nicht möglich.`);
    }
    return [min, max];
  }

  private parseEscape(): RegexNode {
    const ch = this.peek(1);
    const anchors: Readonly<Record<string, Anchor>> = {
      b: "word_boundary",
      B: "no_word_boundary",
      A: "start",
      z: "end",
      Z: "end_before_newline",
    };
    const anchor = Object.hasOwn(anchors, ch) ? anchors[ch] : undefined;
    if (anchor !== undefined) {
      this.pos += 2;
      return { type: "anchor", anchor };
    }
    if (inRange(ch.charCodeAt(0), 0x31, 0x39) || ch === "k") {
      throw this.unsupported("Rückverweise wie \\1");
    }
    if (ch === "G" || ch === "R" || ch === "X") {
      throw this.unsupported(`\\${ch}`);
    }
    const escaped = this.parseCharEscape();
    return typeof escaped === "number" ? charNode(escaped) : { type: "char", test: escaped };
  }

  /** Escapes allowed both inside and outside `[...]`: a single code point or a predefined class. */
  private parseCharEscape(): number | CodePointTest {
    this.pos += 1;
    if (this.pos >= this.pattern.length) {
      throw this.syntaxError("Am Ende steht ein einzelner Backslash.");
    }
    const ch = this.peek();
    const predefined = PREDEFINED_CLASSES.get(ch) ?? CONTROL_ESCAPES.get(ch);
    if (predefined !== undefined) {
      this.pos += 1;
      if (/[DWSHV]/.test(ch)) this.namesWideCharacters = true;
      return predefined;
    }
    if (ch === "p" || ch === "P") {
      return this.parseProperty();
    }
    if (ch === "x" || ch === "u") {
      const digits = ch === "x" ? 2 : 4;
      const hex = this.pattern.slice(this.pos + 1, this.pos + 1 + digits);
      if (ch === "x" && hex.startsWith("{")) {
        throw this.unsupported("\\x{...}");
      }
      if (hex.length < digits || !/^[0-9A-Fa-f]+$/.test(hex)) {
        throw this.syntaxError(`Nach '\\${ch}' werden ${digits} Hexadezimalziffern erwartet.`);
      }
      this.pos += 1 + digits;
      const unit = Number.parseInt(hex, 16);
      // Two escapes may stand for the halves of one character.
      const low = /^\\u([Dd][C-Fc-f][0-9A-Fa-f]{2})/.exec(this.pattern.slice(this.pos, this.pos + 6));
      if (ch === "u" && unit >= 0xd800 && unit <= 0xdbff && low !== null) {
        this.pos += low[0].length;
        return this.noteCodePoint(
          String.fromCharCode(unit, Number.parseInt(low[1]!, 16)).codePointAt(0)!,
        );
      }
      return this.noteCodePoint(unit);
    }
    if (ch === "0" || ch === "c" || ch === "N") {
      throw this.unsupported(`\\${ch}`);
    }
    const cp = this.nextCodePoint();
    if (isAlnum(cp)) {
      throw this.syntaxError(`Die Zeichenfolge '\\${ch}' hat keine Bedeutung.`);
    }
    return cp;
  }

  private parseProperty(): CodePointTest {
    const negate = this.peek() === "P";
    const match = /^[pP](?:\{([^}]*)\}|([A-Za-z]))/.exec(
      this.pattern.slice(this.pos, this.pos + 60),
    );
    const name = match?.[1] ?? match?.[2];
    if (match === null || name === undefined) {
      throw this.syntaxError("Nach '\\p' fehlt der Name einer Zeichengruppe in {}.");
    }
    const posixTest = POSIX_CLASSES.get(name);
    const test = posixTest ?? UNICODE_CLASSES.get(name);
    if (test === undefined) {
      throw this.unsupported(`die Zeichengruppe \\p{${name}}`);
    }
    this.pos += match[0].length;
    if (negate || posixTest === undefined) this.namesWideCharacters = true;
    return negate ? not(test) : test;
  }

  /** Parses a character class after its opening `[`, including the closing `]`. */
  private parseClass(): CodePointTest {
    this.nesting += 1;
    if (this.nesting > MAX_GROUP_NESTING) {
      throw this.unsupported("so tief verschachtelte Klammern");
    }
    const negate = this.peek() === "^";
    if (negate) {
      this.pos += 1;
      this.namesWideCharacters = true;
    }
    /** Operands of `&&`, each a union of tests. */
    const operands: CodePointTest[][] = [[]];
    let isFirst = true;
    while (true) {
      if (this.pos >= this.pattern.length) {
        throw this.syntaxError("Eine eckige Klammer '[' wird nicht geschlossen.", "[");
      }
      const union = operands[operands.length - 1]!;
      const ch = this.peek();
      if (ch === "]" && !isFirst) {
        this.pos += 1;
        break;
      }
      isFirst = false;
      if (ch === "&" && this.peek(1) === "&") {
        if (union.length === 0) {
          throw this.syntaxError("Vor '&&' fehlt eine Angabe.");
        }
        this.pos += 2;
        operands.push([]);
      } else if (ch === "[") {
        this.pos += 1;
        union.push(this.parseClass());
      } else {
        union.push(this.parseClassRange());
      }
    }
    this.nesting -= 1;
    if (operands[operands.length - 1]!.length === 0) {
      throw this.syntaxError("Nach '&&' fehlt eine Angabe.");
    }
    const test: CodePointTest = (cp) =>
      operands.every((union) => union.some((candidate) => candidate(cp)));
    return negate ? not(test) : test;
  }

  private parseClassChar(): number | CodePointTest {
    return this.peek() === "\\" ? this.parseCharEscape() : this.nextCodePoint();
  }

  private parseClassRange(): CodePointTest {
    if (this.pattern.startsWith("\\Q", this.pos)) {
      throw this.unsupported("\\Q...\\E in eckigen Klammern");
    }
    const from = this.parseClassChar();
    if (typeof from !== "number") {
      return from;
    }
    const isRange =
      this.peek() === "-" && this.peek(1) !== "]" && this.peek(1) !== "[" && this.peek(1) !== "";
    if (!isRange) {
      return (cp) => cp === from;
    }
    this.pos += 1;
    const to = this.parseClassChar();
    if (typeof to !== "number" || to < from) {
      throw this.syntaxError("Ein Bereich in eckigen Klammern läuft rückwärts, richtig ist z. B. [a-z].");
    }
    if (to >= 0xd800) this.namesWideCharacters = true;
    return (cp) => inRange(cp, from, to);
  }
}

function charNode(expected: number): RegexNode {
  return { type: "char", test: (cp) => cp === expected };
}

// ---------------------------------------------------------------------------
// Compiler
// ---------------------------------------------------------------------------

class ProgramBuilder {
  readonly program: Instruction[] = [];
  /** Counts copies of repeated parts too, because an empty part emits no instruction. */
  private size = 0;
  private readonly pattern: string;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  private grow(): void {
    this.size += 1;
    if (this.size > MAX_PROGRAM_SIZE) {
      throw new JavaRegexError(
        "UnsupportedOperationException",
        `Das Suchmuster "${this.pattern}" ist für die Werkstatt zu groß. Verwende kleinere Wiederholungszahlen.`,
      );
    }
  }

  private push(instruction: Instruction): number {
    this.grow();
    this.program.push(instruction);
    return this.program.length - 1;
  }

  /**
   * Emits a branch between the code at `inside` (default: what follows) and an exit that
   * `patch` sets once it is known.
   */
  private branch(lazy: boolean, inside?: number): { readonly patch: (exit: number) => void } {
    const split = { op: "split" as const, first: 0, second: 0 };
    const target = inside ?? this.push(split) + 1;
    if (inside !== undefined) this.push(split);
    return {
      patch: (exit) => {
        split.first = lazy ? exit : target;
        split.second = lazy ? target : exit;
      },
    };
  }

  emit(node: RegexNode): void {
    switch (node.type) {
      case "char":
        this.push({ op: "char", test: node.test });
        return;
      case "anchor":
        this.push({ op: "anchor", anchor: node.anchor });
        return;
      case "sequence":
        for (const item of node.items) this.emit(item);
        return;
      case "alternation":
        this.emitAlternation(node.items);
        return;
      case "repeat":
        this.emitRepeat(node);
    }
  }

  private emitAlternation(items: readonly RegexNode[]): void {
    const exits: { op: "jump"; target: number }[] = [];
    items.forEach((item, i) => {
      if (i === items.length - 1) {
        this.emit(item);
        return;
      }
      const choice = this.branch(false);
      this.emit(item);
      const exit = { op: "jump" as const, target: 0 };
      this.push(exit);
      exits.push(exit);
      choice.patch(this.program.length);
    });
    for (const exit of exits) exit.target = this.program.length;
  }

  private emitRepeat(node: Extract<RegexNode, { readonly type: "repeat" }>): void {
    let bodyStart = this.program.length;
    for (let i = 0; i < node.min; i++) {
      this.grow();
      bodyStart = this.program.length;
      this.emit(node.item);
    }
    const choices = [];
    if (node.max === Infinity) {
      if (node.min === 0) {
        choices.push(this.branch(node.lazy));
        bodyStart = this.program.length;
        this.emit(node.item);
      }
      // The loop test follows the body, so an empty pass leaves the loop as in Java.
      choices.push(this.branch(node.lazy, bodyStart));
      for (const choice of choices) choice.patch(this.program.length);
      return;
    }
    for (let i = node.min; i < node.max; i++) {
      choices.push(this.branch(node.lazy));
      this.emit(node.item);
    }
    for (const choice of choices) choice.patch(this.program.length);
  }
}

/** Compiles a Java pattern; throws `JavaRegexError` for invalid or unsupported ones. */
export function compileJavaRegex(pattern: string): JavaRegex {
  if (pattern.length > 0 && !/[\\[\](){}.*+?^$|\uD800-\uDFFF]/.test(pattern)) {
    return { literal: pattern, program: [], startsAtWholeCharacters: false };
  }
  const parser = new PatternParser(pattern);
  const node = parser.parse();
  const builder = new ProgramBuilder(pattern);
  builder.emit(node);
  builder.program.push({ op: "match" });
  return {
    literal: null,
    program: builder.program,
    startsAtWholeCharacters: parser.namesWideCharacters,
  };
}

// ---------------------------------------------------------------------------
// Matcher
// ---------------------------------------------------------------------------

function anchorHolds(anchor: Anchor, text: string, pos: number): boolean {
  switch (anchor) {
    case "start":
      return pos === 0;
    case "end":
      return pos === text.length;
    case "end_before_newline": {
      if (pos === text.length) return true;
      const isCrLf = text.startsWith("\r\n", pos);
      if (pos + (isCrLf ? 2 : 1) !== text.length) return false;
      const isInsideCrLf = text[pos] === "\n" && pos > 0 && text[pos - 1] === "\r";
      return !isInsideCrLf && isLineTerminator(text.charCodeAt(pos));
    }
    case "word_boundary":
    case "no_word_boundary": {
      const before = pos > 0 && isWord(text.charCodeAt(pos - 1));
      const after = pos < text.length && isWord(text.charCodeAt(pos));
      return (before !== after) === (anchor === "word_boundary");
    }
  }
}

/** Threads waiting at one text position, highest priority first. Reused for every position. */
class ThreadList {
  readonly pcs: Int32Array;
  readonly starts: Int32Array;
  count = 0;

  constructor(capacity: number) {
    this.pcs = new Int32Array(capacity);
    this.starts = new Int32Array(capacity);
  }

  push(pc: number, start: number): void {
    this.pcs[this.count] = pc;
    this.starts[this.count] = start;
    this.count += 1;
  }
}

class Matcher {
  private readonly program: readonly Instruction[];
  private readonly startsAtWholeCharacters: boolean;
  private readonly text: string;
  private readonly pattern: string;
  private readonly visitedAt: Int32Array;
  private readonly pending: Int32Array;
  private readonly here: ThreadList;
  private readonly laterLists: readonly [ThreadList, ThreadList];
  private generation = 0;
  private work = 0;

  constructor(regex: JavaRegex, pattern: string, text: string) {
    this.program = regex.program;
    this.startsAtWholeCharacters = regex.startsAtWholeCharacters;
    this.pattern = pattern;
    this.text = text;
    const size = regex.program.length;
    this.visitedAt = new Int32Array(size);
    // Every instruction is followed once per position and adds at most two others.
    this.pending = new Int32Array(2 * size + 1);
    this.here = new ThreadList(size);
    // Threads arrive from one and from two positions before.
    this.laterLists = [new ThreadList(2 * size), new ThreadList(2 * size)];
  }

  private spend(): void {
    this.work += 1;
    if (this.work > MAX_MATCH_WORK) {
      throw new JavaRegexError(
        "UnsupportedOperationException",
        `Die Suche mit dem Suchmuster "${this.pattern}" dauert zu lange. Verwende ein einfacheres Muster oder einen kürzeren Text.`,
      );
    }
  }

  /** Follows jumps, branches and anchors from `pc` and queues the characters reached. */
  private addThread(list: ThreadList, pc: number, start: number, pos: number): void {
    const { program, pending, visitedAt, generation } = this;
    let waiting = 0;
    pending[waiting++] = pc;
    while (waiting > 0) {
      const at = pending[--waiting]!;
      if (visitedAt[at] === generation) continue;
      visitedAt[at] = generation;
      this.spend();
      const instruction = program[at]!;
      switch (instruction.op) {
        case "jump":
          pending[waiting++] = instruction.target;
          break;
        case "split":
          pending[waiting++] = instruction.second;
          pending[waiting++] = instruction.first;
          break;
        case "anchor":
          if (anchorHolds(instruction.anchor, this.text, pos)) pending[waiting++] = at + 1;
          break;
        default:
          list.push(at, start);
      }
    }
  }

  /** Finds the leftmost match starting at or after `from`. */
  find(from: number): { readonly start: number; readonly end: number } | null {
    const { program, text, here } = this;
    let match: { start: number; end: number } | null = null;
    // A character outside the Basic Multilingual Plane spans two positions, so threads
    // can continue at the next or at the one after next.
    let [current, next] = this.laterLists;
    current.count = 0;
    next.count = 0;
    for (let pos = from; pos <= text.length; pos++) {
      here.count = 0;
      this.generation += 1;
      for (let i = 0; i < current.count; i++) {
        this.addThread(here, current.pcs[i]!, current.starts[i]!, pos);
      }
      // The search itself may begin inside a character, after an empty match just before.
      const canStart =
        pos === from || !this.startsAtWholeCharacters || !isInsideCharacter(text, pos);
      if (match === null && canStart) {
        this.addThread(here, 0, pos, pos);
      }
      [current, next] = [next, current];
      next.count = 0;

      const cp = pos < text.length ? text.codePointAt(pos)! : -1;
      const target = cp > 0xffff ? next : current;
      for (let i = 0; i < here.count; i++) {
        const start = here.starts[i]!;
        if (match !== null && start > match.start) break;
        const at = here.pcs[i]!;
        const instruction = program[at]!;
        if (instruction.op === "match") {
          match = { start, end: pos };
          break;
        }
        if (cp >= 0 && instruction.op === "char" && instruction.test(cp)) {
          target.push(at + 1, start);
        }
      }
      if (match !== null && current.count === 0 && next.count === 0) break;
    }
    return match;
  }
}

/**
 * `String.split(regex, limit)`: a match of length zero at the very beginning never produces
 * an empty first part; `limit == 0` drops empty parts at the end; without any match the
 * result is the text itself.
 */
export function splitJavaString(
  text: string,
  pattern: string,
  regex: JavaRegex,
  limit: number,
): string[] {
  const parts: string[] = [];
  const matcher = regex.literal === null ? new Matcher(regex, pattern, text) : null;
  let partStart = 0;
  let searchFrom = 0;
  while ((limit <= 0 || parts.length < limit - 1) && searchFrom <= text.length) {
    let start: number;
    let end: number;
    if (matcher === null) {
      start = text.indexOf(regex.literal!, searchFrom);
      if (start < 0) break;
      end = start + regex.literal!.length;
    } else {
      const match = matcher.find(searchFrom);
      if (match === null) break;
      ({ start, end } = match);
    }
    if (end > 0) {
      parts.push(text.slice(partStart, start));
      partStart = end;
    }
    searchFrom = end === start ? end + 1 : end;
  }
  if (parts.length === 0 && partStart === 0) {
    return [text];
  }
  parts.push(text.slice(partStart));
  if (limit === 0) {
    while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  }
  return parts;
}
