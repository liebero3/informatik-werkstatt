/**
 * Clean-Room Python 3 indentation-aware lexer (100% isomorphic: 0 DOM, 0 Preact, 0 node:*).
 * Enforces hard DoS caps (`MAX_TOKENS = 20_000`) and emits German syntax diagnostics.
 */

export const MAX_TOKENS = 20_000;
export const MAX_SOURCE_LENGTH = 262_144;

export type PythonKeyword =
  | "if"
  | "elif"
  | "else"
  | "while"
  | "for"
  | "in"
  | "def"
  | "return"
  | "break"
  | "continue"
  | "pass"
  | "class"
  | "import"
  | "from"
  | "as"
  | "and"
  | "or"
  | "not"
  | "True"
  | "False"
  | "None"
  | "lambda"
  | "is"
  | "with"
  | "global";

export type PythonTokenKind =
  | PythonKeyword
  | "IDENT"
  | "NUMBER"
  | "STRING"
  | "FSTRING"
  | "NEWLINE"
  | "INDENT"
  | "DEDENT"
  | "EOF"
  | "="
  | "+="
  | "-="
  | "*="
  | "/="
  | "//="
  | "%="
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "+"
  | "-"
  | "*"
  | "/"
  | "//"
  | "%"
  | "**"
  | "("
  | ")"
  | "["
  | "]"
  | "{"
  | "}"
  | ","
  | ":"
  | "."
  | ";";

export type FStringPart =
  | { readonly kind: "text"; readonly value: string }
  | {
      readonly kind: "expr";
      readonly source: string;
      readonly formatSpec?: string;
      readonly line: number;
      readonly col: number;
    };

export interface PythonToken {
  readonly kind: PythonTokenKind;
  readonly value: string;
  readonly line: number;
  readonly col: number;
  readonly numValue?: number;
  readonly isFloat?: boolean;
  readonly fstringParts?: readonly FStringPart[];
}

export interface PythonDiagnostic {
  readonly severity: "error" | "warning";
  readonly line: number;
  readonly col: number;
  readonly messageDe: string;
}

export class PythonSyntaxError extends Error {
  readonly line: number;
  readonly col: number;
  readonly messageDe: string;

  constructor(messageDe: string, line: number, col: number) {
    super(`Zeile ${line}, Spalte ${col}: ${messageDe}`);
    this.name = "PythonSyntaxError";
    this.line = line;
    this.col = col;
    this.messageDe = messageDe;
  }
}

const KEYWORDS = new Set<string>([
  "if",
  "elif",
  "else",
  "while",
  "for",
  "in",
  "def",
  "return",
  "break",
  "continue",
  "pass",
  "class",
  "import",
  "from",
  "as",
  "and",
  "or",
  "not",
  "True",
  "False",
  "None",
  "lambda",
  "is",
  "with",
  "global",
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 128
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

/** Number of hex digits after `\x`, `\u` and `\U` in a string literal. */
const UNICODE_ESCAPE_DIGITS: ReadonlyMap<string, number> = new Map([
  ["x", 2],
  ["u", 4],
  ["U", 8],
]);

/** Reads the hex digits of a Unicode escape at `pos`; `null` if it is not a complete escape. */
function readUnicodeEscape(
  src: string,
  pos: number,
  letter: string,
): { readonly text: string; readonly length: number } | null {
  const length = UNICODE_ESCAPE_DIGITS.get(letter);
  if (length === undefined) return null;
  const digits = src.slice(pos, pos + length);
  if (digits.length !== length || ![...digits].every(isHexDigit)) return null;
  const codePoint = Number.parseInt(digits, 16);
  return codePoint > 0x10ffff ? null : { text: String.fromCodePoint(codePoint), length };
}

const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["r", "\r"],
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["0", "\0"],
  ["\n", ""], // line continuation
]);

/** Reads the escape sequence that starts with the backslash at `pos`; unknown ones stay as typed. */
function readEscape(src: string, pos: number): { readonly text: string; readonly length: number } {
  const next = src[pos + 1] ?? "";
  const simple = SIMPLE_ESCAPES.get(next);
  if (simple !== undefined) return { text: simple, length: 2 };
  const unicode = readUnicodeEscape(src, pos + 2, next);
  return unicode === null
    ? { text: `\\${next}`, length: 1 + next.length }
    : { text: unicode.text, length: 2 + unicode.length };
}

function resolveEscapes(raw: string): string {
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const escape = raw[pos] === "\\" ? readEscape(raw, pos) : { text: raw[pos]!, length: 1 };
    out += escape.text;
    pos += escape.length;
  }
  return out;
}

/**
 * `raw`: the text between the quotes with its escapes; `keepEscapes` is true for `rf"..."`.
 * `baseLine` and `baseCol` are the position of its first character.
 */
function parseFStringParts(
  raw: string,
  keepEscapes: boolean,
  baseLine: number,
  baseCol: number,
): readonly FStringPart[] {
  const parts: FStringPart[] = [];
  let textBuf = "";
  let i = 0;

  let measured = 0;
  let line = baseLine;
  let col = baseCol;
  /** Position of `raw[index]` in the program; asked only in ascending order. */
  const positionOf = (index: number): readonly [line: number, col: number] => {
    for (; measured < index; measured++) {
      if (raw[measured] === "\n") {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }
    return [line, col];
  };

  const textOf = (part: string): string => (keepEscapes ? part : resolveEscapes(part));

  const flushText = () => {
    if (textBuf.length > 0) {
      parts.push({ kind: "text", value: textOf(textBuf) });
      textBuf = "";
    }
  };

  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "{") {
      if (raw[i + 1] === "{") {
        textBuf += "{";
        i += 2;
        continue;
      }
      flushText();
      i += 1;
      const exprStart = i;
      const startPosition = positionOf(exprStart);
      let depth = 1;
      let inStr: string | null = null;
      let colonPos = -1;
      while (i < raw.length && depth > 0) {
        const c = raw[i]!;
        if (inStr !== null) {
          if (c === "\\" && i + 1 < raw.length) {
            i += 2;
            continue;
          }
          if (c === inStr) {
            inStr = null;
          }
          i += 1;
          continue;
        }
        if (c === "'" || c === '"') {
          inStr = c;
          i += 1;
          continue;
        }
        if (c === "{" || c === "(" || c === "[") {
          depth += 1;
        } else if (c === "}" || c === ")" || c === "]") {
          depth -= 1;
          if (depth === 0) {
            if (c !== "}") {
              throw new PythonSyntaxError(
                "Ungültige Klammerung im f-String.",
                ...positionOf(i),
              );
            }
            break;
          }
        } else if (c === ":" && depth === 1 && colonPos === -1) {
          colonPos = i;
        }
        i += 1;
      }
      if (depth !== 0) {
        throw new PythonSyntaxError(
          "Nicht geschlossene '{' im f-String.",
          ...startPosition,
        );
      }
      const exprEnd = colonPos !== -1 ? colonPos : i;
      const exprSrc = raw.slice(exprStart, exprEnd).trimStart();
      if (exprSrc.length === 0) {
        throw new PythonSyntaxError(
          "Leerer Ausdruck '{}' im f-String.",
          ...startPosition,
        );
      }
      const formatSpec = colonPos !== -1 ? textOf(raw.slice(colonPos + 1, i)).trim() : undefined;
      const [exprLine, exprCol] = positionOf(exprEnd - exprSrc.length);
      parts.push({
        kind: "expr",
        source: exprSrc,
        ...(formatSpec !== undefined && formatSpec.length > 0 ? { formatSpec } : {}),
        line: exprLine,
        col: exprCol,
      });
      i += 1; // skip closing '}'
      continue;
    }
    if (ch === "}") {
      if (raw[i + 1] === "}") {
        textBuf += "}";
        i += 2;
        continue;
      }
      throw new PythonSyntaxError(
        "Einzelne '}' im f-String nicht erlaubt (verwende '}}').",
        ...positionOf(i),
      );
    }
    textBuf += ch;
    i += 1;
  }

  flushText();
  return parts;
}

/** `firstLine` and `firstCol` tell where the text begins if it is only a part of the program. */
export function tokenizePython(source: string, firstLine = 1, firstCol = 1): readonly PythonToken[] {
  if (source.length > MAX_SOURCE_LENGTH) {
    throw new PythonSyntaxError(
      `Quelltext überschreitet das Limit von ${MAX_SOURCE_LENGTH} Zeichen.`,
      1,
      1,
    );
  }

  // Normalize CRLF / CR to LF
  const src = source.replace(/\r\n?/g, "\n");
  const len = src.length;
  const tokens: PythonToken[] = [];
  const indentStack: number[] = [0];

  let pos = 0;
  let line = firstLine;
  let col = firstCol;
  let parenDepth = 0;
  let atLineStart = true;

  const pushToken = (tok: PythonToken): void => {
    if (tokens.length >= MAX_TOKENS) {
      throw new PythonSyntaxError(
        `Zu viele Tokens (Limit: ${MAX_TOKENS}). Bitte kürze das Programm.`,
        tok.line,
        tok.col,
      );
    }
    tokens.push(tok);
  };

  const readString = (quote: string, isTriple: boolean, isRaw: boolean, isFString: boolean, startLine: number, startCol: number): void => {
    let out = "";
    const textLine = line;
    const textCol = col;
    while (pos < len) {
      if (isTriple) {
        if (src[pos] === quote && src[pos + 1] === quote && src[pos + 2] === quote) {
          pos += 3;
          col += 3;
          if (isFString) {
            const parts = parseFStringParts(out, isRaw, textLine, textCol);
            pushToken({ kind: "FSTRING", value: out, line: startLine, col: startCol, fstringParts: parts });
          } else {
            pushToken({ kind: "STRING", value: out, line: startLine, col: startCol });
          }
          return;
        }
      } else {
        if (src[pos] === quote) {
          pos += 1;
          col += 1;
          if (isFString) {
            const parts = parseFStringParts(out, isRaw, textLine, textCol);
            pushToken({ kind: "FSTRING", value: out, line: startLine, col: startCol, fstringParts: parts });
          } else {
            pushToken({ kind: "STRING", value: out, line: startLine, col: startCol });
          }
          return;
        }
        if (src[pos] === "\n") {
          throw new PythonSyntaxError(
            "Nicht geschlossene Zeichenkette am Zeilenende.",
            startLine,
            startCol,
          );
        }
      }

      const ch = src[pos]!;
      if (ch === "\\" && !isRaw && pos + 1 < len) {
        const next = src[pos + 1]!;
        if (next === "\n") {
          if (isFString) out += "\\\n"; // parseFStringParts counts the lines and removes it
          pos += 2;
          line += 1;
          col = 1;
          continue;
        }
        if (isFString) {
          // `\x7b` must not open an {expression}, so parseFStringParts resolves escapes later. Only
          // the quote is resolved here, because an expression may use it: f"{d[\"k\"]}".
          out += next === quote ? quote : ch + next;
          pos += 2;
          col += 2;
          continue;
        }
        const escape = readEscape(src, pos);
        out += escape.text;
        pos += escape.length;
        col += escape.length;
        continue;
      }

      out += ch;
      pos += 1;
      if (ch === "\n") {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }

    throw new PythonSyntaxError(
      "Nicht geschlossene Zeichenkette am Dateiende.",
      startLine,
      startCol,
    );
  };

  while (pos < len) {
    // Handle indentation at the start of a logical line
    if (atLineStart && parenDepth === 0) {
      let indent = 0;
      const lineStartPos = pos;
      while (pos < len && (src[pos] === " " || src[pos] === "\t")) {
        indent += src[pos] === "\t" ? 4 : 1;
        pos += 1;
        col += 1;
      }

      // Skip blank lines and comment-only lines
      if (pos >= len) {
        break;
      }
      if (src[pos] === "\n") {
        pos += 1;
        line += 1;
        col = 1;
        continue;
      }
      if (src[pos] === "#") {
        while (pos < len && src[pos] !== "\n") {
          pos += 1;
          col += 1;
        }
        if (pos < len && src[pos] === "\n") {
          pos += 1;
          line += 1;
          col = 1;
        }
        continue;
      }

      atLineStart = false;
      const currentIndent = indentStack[indentStack.length - 1]!;
      if (indent > currentIndent) {
        indentStack.push(indent);
        pushToken({ kind: "INDENT", value: "", line, col: 1 + (pos - lineStartPos) });
      } else if (indent < currentIndent) {
        while (indentStack.length > 1 && indentStack[indentStack.length - 1]! > indent) {
          indentStack.pop();
          pushToken({ kind: "DEDENT", value: "", line, col: 1 });
        }
        if (indentStack[indentStack.length - 1]! !== indent) {
          throw new PythonSyntaxError(
            "Einrückungsfehler: Die Einrückung passt zu keiner vorherigen Ebene.",
            line,
            1,
          );
        }
      }
    }

    const ch = src[pos]!;

    // Whitespace within a line
    if (ch === " " || ch === "\t") {
      pos += 1;
      col += 1;
      continue;
    }

    // Line continuation with backslash
    if (ch === "\\" && src[pos + 1] === "\n") {
      pos += 2;
      line += 1;
      col = 1;
      continue;
    }

    // Comment
    if (ch === "#") {
      while (pos < len && src[pos] !== "\n") {
        pos += 1;
        col += 1;
      }
      continue;
    }

    // Newline
    if (ch === "\n") {
      const nlLine = line;
      const nlCol = col;
      pos += 1;
      line += 1;
      col = 1;
      if (parenDepth === 0) {
        if (tokens.length > 0 && tokens[tokens.length - 1]!.kind !== "NEWLINE" && tokens[tokens.length - 1]!.kind !== "INDENT" && tokens[tokens.length - 1]!.kind !== "DEDENT") {
          pushToken({ kind: "NEWLINE", value: "\n", line: nlLine, col: nlCol });
        }
        atLineStart = true;
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // String prefixes: f"", r"", rf"", fr""
    if (
      (ch === "f" || ch === "F" || ch === "r" || ch === "R") &&
      (src[pos + 1] === "'" ||
        src[pos + 1] === '"' ||
        ((src[pos + 1] === "r" || src[pos + 1] === "R" || src[pos + 1] === "f" || src[pos + 1] === "F") &&
          src[pos + 1]!.toLowerCase() !== ch.toLowerCase() &&
          (src[pos + 2] === "'" || src[pos + 2] === '"')))
    ) {
      let prefix = ch.toLowerCase();
      pos += 1;
      col += 1;
      if (src[pos] === "r" || src[pos] === "R" || src[pos] === "f" || src[pos] === "F") {
        prefix += src[pos]!.toLowerCase();
        pos += 1;
        col += 1;
      }
      const quote = src[pos]!;
      const isTriple = src[pos + 1] === quote && src[pos + 2] === quote;
      pos += isTriple ? 3 : 1;
      col += isTriple ? 3 : 1;
      readString(quote, isTriple, prefix.includes("r"), prefix.includes("f"), startLine, startCol);
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"') {
      const isTriple = src[pos + 1] === ch && src[pos + 2] === ch;
      pos += isTriple ? 3 : 1;
      col += isTriple ? 3 : 1;
      readString(ch, isTriple, false, false, startLine, startCol);
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && pos + 1 < len && isDigit(src[pos + 1]!))) {
      let raw = "";
      let isFloat = false;
      if (ch === "0" && (src[pos + 1] === "x" || src[pos + 1] === "X")) {
        raw = src.slice(pos, pos + 2);
        pos += 2;
        col += 2;
        while (pos < len && (isHexDigit(src[pos]!) || src[pos] === "_")) {
          if (src[pos] !== "_") raw += src[pos]!;
          pos += 1;
          col += 1;
        }
        const numValue = Number.parseInt(raw.slice(2), 16);
        if (Number.isNaN(numValue)) {
          throw new PythonSyntaxError(`Ungültige Hexadezimalzahl '${raw}'.`, startLine, startCol);
        }
        pushToken({ kind: "NUMBER", value: raw, numValue, isFloat: false, line: startLine, col: startCol });
        continue;
      }
      if (ch === "0" && (src[pos + 1] === "b" || src[pos + 1] === "B")) {
        raw = src.slice(pos, pos + 2);
        pos += 2;
        col += 2;
        while (pos < len && (src[pos] === "0" || src[pos] === "1" || src[pos] === "_")) {
          if (src[pos] !== "_") raw += src[pos]!;
          pos += 1;
          col += 1;
        }
        const numValue = Number.parseInt(raw.slice(2), 2);
        if (Number.isNaN(numValue)) {
          throw new PythonSyntaxError(`Ungültige Binärzahl '${raw}'.`, startLine, startCol);
        }
        pushToken({ kind: "NUMBER", value: raw, numValue, isFloat: false, line: startLine, col: startCol });
        continue;
      }

      while (pos < len && (isDigit(src[pos]!) || src[pos] === "_")) {
        if (src[pos] !== "_") raw += src[pos]!;
        pos += 1;
        col += 1;
      }
      if (pos < len && src[pos] === "." && (pos + 1 >= len || src[pos + 1] !== ".")) {
        isFloat = true;
        raw += ".";
        pos += 1;
        col += 1;
        while (pos < len && (isDigit(src[pos]!) || src[pos] === "_")) {
          if (src[pos] !== "_") raw += src[pos]!;
          pos += 1;
          col += 1;
        }
      }
      if (pos < len && (src[pos] === "e" || src[pos] === "E")) {
        isFloat = true;
        raw += src[pos]!;
        pos += 1;
        col += 1;
        if (pos < len && (src[pos] === "+" || src[pos] === "-")) {
          raw += src[pos]!;
          pos += 1;
          col += 1;
        }
        let hasExpDigits = false;
        while (pos < len && (isDigit(src[pos]!) || src[pos] === "_")) {
          if (src[pos] !== "_") {
            raw += src[pos]!;
            hasExpDigits = true;
          }
          pos += 1;
          col += 1;
        }
        if (!hasExpDigits) {
          throw new PythonSyntaxError("Ungültiger Exponent in Zahl.", startLine, startCol);
        }
      }

      const numValue = Number(raw);
      if (!Number.isFinite(numValue)) {
        throw new PythonSyntaxError(`Ungültige Zahl '${raw}'.`, startLine, startCol);
      }
      pushToken({ kind: "NUMBER", value: raw, numValue, isFloat, line: startLine, col: startCol });
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      let ident = "";
      while (pos < len && isIdentPart(src[pos]!)) {
        ident += src[pos]!;
        pos += 1;
        col += 1;
      }
      const kind: PythonTokenKind = KEYWORDS.has(ident) ? (ident as PythonKeyword) : "IDENT";
      pushToken({ kind, value: ident, line: startLine, col: startCol });
      continue;
    }

    // Three-character operators
    const three = src.slice(pos, pos + 3);
    if (three === "//=") {
      pos += 3;
      col += 3;
      pushToken({ kind: "//=", value: three, line: startLine, col: startCol });
      continue;
    }

    // Two-character operators
    const two = src.slice(pos, pos + 2);
    if (
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "%=" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "//" ||
      two === "**"
    ) {
      pos += 2;
      col += 2;
      pushToken({ kind: two, value: two, line: startLine, col: startCol });
      continue;
    }

    // Single-character operators and delimiters
    if (
      ch === "=" ||
      ch === "<" ||
      ch === ">" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "{" ||
      ch === "}" ||
      ch === "," ||
      ch === ":" ||
      ch === "." ||
      ch === ";"
    ) {
      if (ch === "(" || ch === "[" || ch === "{") {
        parenDepth += 1;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        parenDepth = Math.max(0, parenDepth - 1);
      }
      pos += 1;
      col += 1;
      pushToken({ kind: ch, value: ch, line: startLine, col: startCol });
      continue;
    }

    throw new PythonSyntaxError(`Unerwartetes Zeichen '${ch}'.`, startLine, startCol);
  }

  if (tokens.length > 0 && tokens[tokens.length - 1]!.kind !== "NEWLINE" && tokens[tokens.length - 1]!.kind !== "DEDENT") {
    pushToken({ kind: "NEWLINE", value: "\n", line, col });
  }

  while (indentStack.length > 1) {
    indentStack.pop();
    pushToken({ kind: "DEDENT", value: "", line, col: 1 });
  }

  pushToken({ kind: "EOF", value: "", line, col });
  return tokens;
}
