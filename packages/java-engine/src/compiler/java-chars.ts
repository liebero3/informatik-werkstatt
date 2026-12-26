/**
 * `java.lang.Character` for single code points (`@oide/java-engine/compiler`), written from
 * the public API documentation. ASCII is decided without a regular expression.
 */

const MAX_CODE_POINT = 0x10ffff;

function hasProperty(cp: number, property: RegExp): boolean {
  return cp >= 0 && cp <= MAX_CODE_POINT && property.test(String.fromCodePoint(cp));
}

const inRange = (cp: number, from: number, to: number): boolean => cp >= from && cp <= to;

export function isJavaDigit(cp: number): boolean {
  return cp < 0x80 ? inRange(cp, 0x30, 0x39) : hasProperty(cp, /\p{Nd}/u);
}

export function isJavaLetter(cp: number): boolean {
  return cp < 0x80
    ? inRange(cp, 0x41, 0x5a) || inRange(cp, 0x61, 0x7a)
    : hasProperty(cp, /\p{L}/u);
}

export function isJavaUpperCase(cp: number): boolean {
  return cp < 0x80 ? inRange(cp, 0x41, 0x5a) : hasProperty(cp, /\p{Uppercase}/u);
}

export function isJavaLowerCase(cp: number): boolean {
  return cp < 0x80 ? inRange(cp, 0x61, 0x7a) : hasProperty(cp, /\p{Lowercase}/u);
}

/** Spaces and line breaks, but not the non-breaking spaces. */
export function isJavaWhitespace(cp: number): boolean {
  if (cp < 0x80) return cp === 0x20 || inRange(cp, 0x09, 0x0d) || inRange(cp, 0x1c, 0x1f);
  return cp !== 0xa0 && cp !== 0x2007 && cp !== 0x202f && hasProperty(cp, /\p{Z}/u);
}

/** Case mapping that keeps characters without a single-character counterpart (e.g. 'ß'). */
function mapCase(cp: number, map: (text: string) => string): number {
  if (cp < 0 || cp > MAX_CODE_POINT) return cp;
  const text = String.fromCodePoint(cp);
  const mapped = map(text);
  const result = mapped.codePointAt(0)!;
  return mapped.length === (result > 0xffff ? 2 : 1) ? result : cp;
}

export function toJavaUpperCase(cp: number): number {
  if (cp < 0x80) return inRange(cp, 0x61, 0x7a) ? cp - 32 : cp;
  return mapCase(cp, (text) => text.toUpperCase());
}

export function toJavaLowerCase(cp: number): number {
  if (cp < 0x80) return inRange(cp, 0x41, 0x5a) ? cp + 32 : cp;
  // The only character whose lower case form is longer than one character.
  if (cp === 0x130) return 0x69;
  return mapCase(cp, (text) => text.toLowerCase());
}

/**
 * `Character.getNumericValue`: digits 0-9, letters a-z as 10-35, otherwise -1. Fractions,
 * superscripts and other special number characters, which Java knows too, are not covered.
 */
export function getJavaNumericValue(cp: number): number {
  // Full-width forms have the same values as their ASCII counterparts.
  const c = inRange(cp, 0xff01, 0xff5e) ? cp - 0xfee0 : cp;
  if (c < 0x80) {
    if (isJavaDigit(c)) return c - 0x30;
    return isJavaLetter(c) ? toJavaLowerCase(c) - 0x61 + 10 : -1;
  }
  if (!isJavaDigit(c)) return -1;
  // Decimal digits of other scripts come in runs of ten.
  let zero = c;
  while (isJavaDigit(zero - 1)) zero -= 1;
  return (c - zero) % 10;
}

function foldCase(unit: number): number {
  return toJavaLowerCase(toJavaUpperCase(unit));
}

export function compareJavaStringsIgnoreCase(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = foldCase(a.charCodeAt(i)) - foldCase(b.charCodeAt(i));
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function isJavaBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isJavaWhitespace(text.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * `part` of `text` as a string of its own. JavaScript engines keep the whole `text` alive for a
 * part cut out of it, so a list of short parts could otherwise fill the memory unnoticed.
 */
export function detachPart(text: string, part: string): string {
  // Prefixing forces a copy; the final `slice` then only refers to that small copy.
  return text.length > 2 * part.length + 100 ? ` ${part}`.slice(1) : part;
}

export function cutOut(text: string, start: number, end?: number): string {
  return detachPart(text, text.slice(start, end));
}
