/**
 * Clean-room SQL statement splitter and lightweight lexical scanner.
 * Handles single-quoted strings (`''` escapes), double-quoted identifiers (`""`),
 * backtick identifiers, bracket identifiers, `--` line comments, and `/* ... *\/` block comments.
 */

export interface SqlStatementSpan {
  readonly sql: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine: number;
  readonly endLine: number;
}

export type SqlTokenKind =
  | "word"
  | "string"
  | "identifier"
  | "number"
  | "operator"
  | "lparen"
  | "rparen"
  | "comma"
  | "semicolon"
  | "dot"
  | "star";

export interface SqlToken {
  readonly kind: SqlTokenKind;
  readonly value: string;
  readonly upper: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface SqlLexIssue {
  readonly kind: "unclosed_string" | "unclosed_identifier" | "unclosed_block_comment";
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface SqlTokenizeResult {
  readonly tokens: readonly SqlToken[];
  readonly issues: readonly SqlLexIssue[];
}

/**
 * Converts a 0-based character offset in `text` to 1-based `{ line, col }` coordinates
 * compatible with `@oide/contracts` `TargetRefV1` `text_range`.
 */
export function offsetToLineCol(text: string, offset: number): { readonly line: number; readonly col: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let col = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return { line, col };
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 128
  );
}

function isWordPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isWordStart(ch) || (code >= 48 && code <= 57) || code === 36;
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Tokenizes SQL text while skipping whitespace and comments and reporting lexical issues.
 */
export function tokenizeSql(sql: string): SqlTokenizeResult {
  const tokens: SqlToken[] = [];
  const issues: SqlLexIssue[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i]!;

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        issues.push({ kind: "unclosed_block_comment", startOffset: start, endOffset: len });
      }
      continue;
    }

    // Single-quoted string literal with '' escape
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        issues.push({ kind: "unclosed_string", startOffset: start, endOffset: len });
      }
      const value = sql.slice(start, i);
      tokens.push({ kind: "string", value, upper: value, startOffset: start, endOffset: i });
      continue;
    }

    // Double-quoted or backtick-quoted identifier
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        issues.push({ kind: "unclosed_identifier", startOffset: start, endOffset: len });
      }
      const value = sql.slice(start, i);
      tokens.push({
        kind: "identifier",
        value,
        upper: value.toUpperCase(),
        startOffset: start,
        endOffset: i,
      });
      continue;
    }

    // Bracket-quoted identifier [name]
    if (ch === "[") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "]") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        issues.push({ kind: "unclosed_identifier", startOffset: start, endOffset: len });
      }
      const value = sql.slice(start, i);
      tokens.push({
        kind: "identifier",
        value,
        upper: value.toUpperCase(),
        startOffset: start,
        endOffset: i,
      });
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", upper: "(", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", upper: ")", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ",", upper: ",", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semicolon", value: ";", upper: ";", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ".") {
      tokens.push({ kind: "dot", value: ".", upper: ".", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }
    if (ch === "*") {
      tokens.push({ kind: "star", value: "*", upper: "*", startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }

    // Multi-char operators: !=, <>, <=, >=, ||, ==
    const two = sql.slice(i, i + 2);
    if (two === "!=" || two === "<>" || two === "<=" || two === ">=" || two === "||" || two === "==") {
      tokens.push({ kind: "operator", value: two, upper: two, startOffset: i, endOffset: i + 2 });
      i += 2;
      continue;
    }

    // Single-char operators
    if (ch === "=" || ch === "<" || ch === ">" || ch === "+" || ch === "-" || ch === "/" || ch === "%") {
      tokens.push({ kind: "operator", value: ch, upper: ch, startOffset: i, endOffset: i + 1 });
      i += 1;
      continue;
    }

    // Numeric literal
    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < len && isDigit(sql[i]!)) {
        i += 1;
      }
      if (sql[i] === "." && i + 1 < len && isDigit(sql[i + 1]!)) {
        i += 1;
        while (i < len && isDigit(sql[i]!)) {
          i += 1;
        }
      }
      const value = sql.slice(start, i);
      tokens.push({ kind: "number", value, upper: value, startOffset: start, endOffset: i });
      continue;
    }

    // Unquoted keyword or identifier
    if (isWordStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isWordPart(sql[i]!)) {
        i += 1;
      }
      const value = sql.slice(start, i);
      tokens.push({
        kind: "word",
        value,
        upper: value.toUpperCase(),
        startOffset: start,
        endOffset: i,
      });
      continue;
    }

    // Any other punctuation / symbol
    tokens.push({ kind: "operator", value: ch, upper: ch, startOffset: i, endOffset: i + 1 });
    i += 1;
  }

  return { tokens, issues };
}

/**
 * Splits a SQL script into individual statements with accurate 0-based character offsets
 * and 1-based line numbers. Ignores semicolons inside quotes and comments, and skips
 * empty or comment-only segments.
 */
export function splitSqlStatements(sql: string): SqlStatementSpan[] {
  const spans: SqlStatementSpan[] = [];
  const len = sql.length;

  let segStart = 0;
  let hasCodeToken = false;
  let i = 0;

  const flushSegment = (segEnd: number): void => {
    if (!hasCodeToken) {
      return;
    }
    let start = segStart;
    let end = segEnd;
    while (start < end && isWhitespace(sql[start]!)) {
      start += 1;
    }
    while (end > start && isWhitespace(sql[end - 1]!)) {
      end -= 1;
    }
    if (start >= end) {
      return;
    }
    const startLine = offsetToLineCol(sql, start).line;
    const endLine = offsetToLineCol(sql, Math.max(start, end - 1)).line;
    spans.push({
      sql: sql.slice(start, end),
      startOffset: start,
      endOffset: end,
      startLine,
      endLine,
    });
  };

  while (i < len) {
    const ch = sql[i]!;

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      hasCodeToken = true;
      i += 1;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === "`") {
      hasCodeToken = true;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Bracket identifier
    if (ch === "[") {
      hasCodeToken = true;
      i += 1;
      while (i < len) {
        if (sql[i] === "]") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Statement terminator
    if (ch === ";") {
      flushSegment(i);
      i += 1;
      segStart = i;
      hasCodeToken = false;
      continue;
    }

    hasCodeToken = true;
    i += 1;
  }

  flushSegment(len);
  return spans;
}
