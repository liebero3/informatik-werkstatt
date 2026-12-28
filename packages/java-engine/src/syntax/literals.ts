/**
 * Values of character literals, string literals and text blocks, checks for number literals
 * (JLS §3.3, §3.10), and the way back from a `double` to its text.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import { TokenKind } from "./token-kind.js";

export type TextLiteralKind =
  | typeof TokenKind.CharLiteral
  | typeof TokenKind.StringLiteral
  | typeof TokenKind.TextBlockLiteral;

export type NumberLiteralKind =
  | typeof TokenKind.IntLiteral
  | typeof TokenKind.LongLiteral
  | typeof TokenKind.DoubleLiteral;

/** `text`: the characters that are wrong. */
export interface LiteralProblem {
  readonly kind:
    | "escape"
    | "unicodeEscape"
    | "endsEarly"
    | "noCharacter"
    | "manyCharacters"
    | "largeCharacter"
    | "largeInt"
    | "largeLong"
    | "doubleRange"
    | "octalDigit"
    | "digits"
    | "hexDouble";
  readonly text: string;
}

const ESCAPED: Readonly<Record<string, string>> = {
  b: "\b",
  s: " ",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "'": "'",
  "\\": "\\",
  // Joins two lines of a text block.
  "\n": "",
};

/** `Character.isWhitespace` in Java; unlike `\s` it leaves out spaces that forbid a line break. */
const BLANKS = "[\\t-\\r\\x1c-\\x20\\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]*";
const LEADING_BLANKS = new RegExp(`^${BLANKS}`);
const TRAILING_BLANKS = new RegExp(`${BLANKS}$`);

/** Removes the indentation that all lines share, and blanks at the end of lines (JLS §3.10.6). */
function stripIndent(text: string): string {
  const lines = text.split("\n");
  const indents = lines
    // The line with the closing delimiter counts even if nothing else is on it.
    .filter((line, i) => i === lines.length - 1 || line.replace(LEADING_BLANKS, "") !== "")
    .map((line) => LEADING_BLANKS.exec(line)![0].length);
  const shared = Math.min(...indents);
  return lines.map((line) => line.slice(shared).replace(TRAILING_BLANKS, "")).join("\n");
}

/** Value of a closed literal. If `problem` is not `null`, Java refuses to compile it. */
export function readTextLiteral(
  kind: TextLiteralKind,
  source: string,
): { readonly value: string; readonly problem: LiteralProblem | null } {
  let problem: LiteralProblem | null = null;
  const report = (problemKind: LiteralProblem["kind"], text: string): string => {
    problem ??= { kind: problemKind, text };
    return "";
  };

  // Java replaces `\u0041` before anything else, so `\u0022` really is a quotation mark.
  const text = source.replace(/\\(?:\\|(u+)([0-9a-fA-F]{4})?)/g, (escape, u?: string, hex?: string) => {
    if (u === undefined) return escape;
    return hex === undefined ? report("unicodeEscape", escape) : String.fromCharCode(Number.parseInt(hex, 16));
  });

  const replaceEscapes = (escaped: string): string =>
    escaped.replace(/\\(?:[0-3][0-7]{0,2}|[4-7][0-7]?|[^])/g, (escape) => {
      const code = escape.slice(1);
      if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
      return ESCAPED[code] ?? report("escape", escape);
    });

  const isTextBlock = kind === TokenKind.TextBlockLiteral;
  let body = text.slice(1, -1);
  if (isTextBlock) {
    const lines = text.slice(3, -3).replace(/\r\n?/g, "\n");
    // Reports a backslash in front of blanks at the end of a line, which are removed next.
    replaceEscapes(lines);
    body = stripIndent(lines.slice(lines.indexOf("\n") + 1));
  }
  // Only possible with `\u0022` and the like; the lexer has already found the end in the source.
  const unescaped = body.replace(/\\[^]/g, " ");
  if (unescaped.includes(isTextBlock ? '"""' : text[0]!) || unescaped.endsWith("\\") || (!isTextBlock && /[\n\r]/.test(body))) {
    report("endsEarly", source);
  }

  const value = replaceEscapes(body);
  if (kind === TokenKind.CharLiteral && value.length !== 1) {
    if (value === "") report("noCharacter", source);
    else report([...value].length === 1 ? "largeCharacter" : "manyCharacters", value);
  }
  return { value, problem };
}

/** Why Java or the workshop cannot take a number. `isNegated`: a minus sign is directly in front of it. */
export function findNumberProblem(kind: NumberLiteralKind, source: string, isNegated: boolean): LiteralProblem | null {
  const report = (problemKind: LiteralProblem["kind"]): LiteralProblem => ({ kind: problemKind, text: source });
  if (kind === TokenKind.DoubleLiteral) {
    if (/^0x/i.test(source)) return report("hexDouble");
    const number = source.replace(/[dD]$/, "");
    const value = Number(number.replaceAll("_", ""));
    if (Number.isNaN(value) || /_(?:$|[^\d_])|[^\d_]_/.test(number)) return report("digits");
    const isRoundedToZero = value === 0 && /^[^eE]*[1-9]/.test(number);
    return value === Infinity || isRoundedToZero ? report("doubleRange") : null;
  }

  const isLong = kind === TokenKind.LongLiteral;
  const [, prefix, digits] = /^(0[xXbB]|0(?=[\d_]))?(.*)$/.exec(isLong ? source.slice(0, -1) : source)!;
  const isOctal = prefix === "0";
  if (/^$|_$/.test(digits!) || (digits!.startsWith("_") && !isOctal)) return report("digits");
  if (isOctal && /[89]/.test(digits!)) return report("octalDigit");
  const value = BigInt((isOctal ? "0o" : (prefix ?? "")) + digits!.replaceAll("_", ""));
  const bits = isLong ? 64n : 32n;
  // Other notations than the decimal one also cover the negative numbers (JLS §3.10.1).
  const largest = prefix !== undefined ? 2n ** bits - 1n : 2n ** (bits - 1n) - (isNegated ? 0n : 1n);
  return value > largest ? report(isLong ? "largeLong" : "largeInt") : null;
}

/** Value of a whole number without its `L`; a minus sign in front is allowed. */
function parseWholeNumber(raw: string): bigint {
  const clean = raw.replace(/_/g, "");
  const isNegative = clean.startsWith("-");
  const digits = isNegative ? clean.slice(1) : clean;
  const isOctal = digits.length > 1 && /^0[0-7]+$/.test(digits);
  const value = BigInt(isOctal ? `0o${digits.slice(1)}` : digits);
  return isNegative ? -value : value;
}

/** Value of an `int` literal, e.g. `1_000` or `0x1F`. */
export function parseIntLiteral(raw: string): number {
  return Number(BigInt.asIntN(32, parseWholeNumber(raw)));
}

/** Value of a `long` literal, e.g. `5L`. */
export function parseLongLiteral(raw: string): bigint {
  return BigInt.asIntN(64, parseWholeNumber(raw.replace(/[lL]$/, "")));
}

/** Value of a `double` literal, e.g. `2.5` or `1e3`. */
export function parseDoubleLiteral(raw: string): number {
  return Number(raw.replace(/_/g, "").replace(/[dDfF]$/, ""));
}

/** Text of a `double` as in `Double.toString` in Java. */
export function formatJavaDouble(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Object.is(value, -0)) return "-0.0";
  const abs = Math.abs(value);
  if (value === 0 || (abs >= 1e-3 && abs < 1e7)) return Number.isInteger(value) ? `${value}.0` : String(value);
  const shortest = value.toExponential();
  // Java writes at least two digits and picks the closest ones: `4.9E-324`.
  const [mantissa, exponent] = (shortest.includes(".") ? shortest : value.toExponential(1)).split("e");
  return `${mantissa}E${exponent!.replace("+", "")}`;
}
