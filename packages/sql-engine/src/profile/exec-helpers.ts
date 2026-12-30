import { offsetToLineCol, type SqlStatementSpan, type SqlToken } from "./sql-splitter.js";

/**
 * Pure, isomorphic SQL execution helpers shared between the Node lockdown worker
 * (`@oide/sql-engine/grader-node`) and the browser SQLite-WASM adapter
 * (`@oide/edu-modules/sql-wasm`). Zero Node/DOM dependencies.
 */

export const DML_KEYWORDS: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "WITH",
]);

/** An open transaction (`name: null` for `BEGIN`) or savepoint with the change count at its start. */
export interface ChangeMark {
  readonly name: string | null;
  readonly changes: number;
}

/** Line of the first token, so comments above a statement do not count. */
export function getStatementLine(span: SqlStatementSpan, tokens: readonly SqlToken[]): number {
  return span.startLine + offsetToLineCol(span.sql, tokens[0]?.startOffset ?? 0).line - 1;
}

/** Compares like SQLite: quotes are not part of a name, and only ASCII letters ignore case. */
function normalizeSqlIdentifierName(raw: string): string {
  const quote = raw[0] ?? "";
  let name = raw;
  if (quote === "[") {
    name = raw.slice(1, -1);
  } else if (quote === '"' || quote === "'" || quote === "`") {
    name = raw.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return name.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

/** Updates the open `marks` for a transaction statement and returns the change count after it. */
export function applyTransaction(
  tokens: readonly SqlToken[],
  marks: ChangeMark[],
  changes: number,
): number {
  const words = tokens.map((token) => token.upper);
  // The savepoint name is always the last token.
  const name = normalizeSqlIdentifierName(tokens.at(-1)?.value ?? "");
  const markIdx = marks.findLastIndex((mark) => mark.name === name);

  switch (words[0]) {
    case "BEGIN":
      marks.push({ name: null, changes });
      return changes;
    case "SAVEPOINT":
      marks.push({ name, changes });
      return changes;
    case "RELEASE":
      if (markIdx >= 0) {
        marks.splice(markIdx);
      }
      return changes;
    case "COMMIT":
    case "END":
      marks.length = 0;
      return changes;
    case "ROLLBACK":
      if (words.includes("TO")) {
        const mark = marks[markIdx];
        if (mark === undefined) {
          return changes;
        }
        marks.splice(markIdx + 1);
        return mark.changes;
      }
      return marks.splice(0)[0]?.changes ?? changes;
    default:
      return changes;
  }
}

/**
 * Splits the row limit between all results of a script. Small results stay complete and leave
 * their unused share to the larger ones.
 */
export function shareRowLimit(rowCounts: readonly number[], maxRows: number): number[] {
  const shares = rowCounts.map(() => 0);
  let remaining = maxRows;
  rowCounts
    .map((count, idx) => ({ count, idx }))
    .sort((a, b) => a.count - b.count)
    .forEach(({ count, idx }, position) => {
      const share = Math.min(count, Math.floor(remaining / (rowCounts.length - position)));
      shares[idx] = share;
      remaining -= share;
    });
  return shares;
}
