/**
 * Normalizes iPadOS German and typographic smart quotes into ASCII quotes
 * without altering already valid ASCII code.
 */

const DOUBLE_SMART_QUOTES_RE = /[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g;
const SINGLE_SMART_QUOTES_RE = /[\u2018\u2019\u201A\u201B\u2039\u203A]/g;

export function normalizeSmartQuotes(input: string): string {
  if (
    !DOUBLE_SMART_QUOTES_RE.test(input) &&
    !SINGLE_SMART_QUOTES_RE.test(input)
  ) {
    return input;
  }
  return input
    .replace(DOUBLE_SMART_QUOTES_RE, '"')
    .replace(SINGLE_SMART_QUOTES_RE, "'");
}
