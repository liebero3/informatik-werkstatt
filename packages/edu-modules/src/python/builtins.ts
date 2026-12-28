/**
 * The parts of Python's built-in functions that do not need the VM: which arguments a function
 * takes, and the work on texts. Clean-room, 100% isomorphic (0 DOM, 0 node:*).
 */

export interface BuiltinSignature {
  /** Fewest and most arguments without a name. */
  readonly min: number;
  readonly max: number;
  /**
   * Arguments that can be given by name, with their position, or `null` if they have none. With
   * "any", the function uses all names itself, like dict(a=1).
   */
  readonly keywords: ReadonlyMap<string, number | null> | "any";
}

const NO_KEYWORDS: ReadonlyMap<string, number | null> = new Map();

export function takes(
  min: number,
  max = min,
  keywords?: Readonly<Record<string, number | null>> | "any",
): BuiltinSignature {
  if (keywords === undefined) return { min, max, keywords: NO_KEYWORDS };
  return { min, max, keywords: keywords === "any" ? keywords : new Map(Object.entries(keywords)) };
}

function wrongCount(name: string, signature: BuiltinSignature, given: number): string {
  const { min, max, keywords } = signature;
  const limit = given > max ? max : min;
  const quantity =
    max === 0
      ? "keine Argumente"
      : `${min === max ? "genau" : given > max ? "höchstens" : "mindestens"} ${limit} ${
          limit === 1 ? "Argument" : "Argumente"
        }`;
  return `${name}() erwartet ${quantity}, aber ${given} erhalten.${allowedNames(keywords)}`;
}

function allowedNames(keywords: BuiltinSignature["keywords"]): string {
  return keywords === "any" || keywords.size === 0 ? "" : ` Mit Namen erlaubt: ${[...keywords.keys()].join(", ")}.`;
}

/**
 * Checks the arguments of a call and puts named ones at their position. An argument left out before
 * them becomes `none`, which is also Python's default there. Returns a German message if the call
 * is wrong.
 */
export function bindBuiltinArguments<V extends object>(
  name: string,
  signature: BuiltinSignature,
  args: readonly V[],
  kwargs: ReadonlyMap<string, V>,
  none: V,
): readonly V[] | string {
  const { min, max, keywords } = signature;
  if (args.length > max) return wrongCount(name, signature, args.length);
  if (kwargs.size === 0 || keywords === "any") {
    return args.length < min ? wrongCount(name, signature, args.length) : args;
  }
  const bound: (V | undefined)[] = [...args];
  for (const [keyword, value] of kwargs) {
    const position = keywords.get(keyword);
    if (position === undefined) {
      return keywords.size === 0
        ? `${name}() kennt keine Argumente mit Namen wie '${keyword}'.`
        : `${name}() kennt das Argument '${keyword}' nicht.${allowedNames(keywords)}`;
    }
    if (position === null) continue;
    if (bound[position] !== undefined) {
      return `${name}() hat das Argument '${keyword}' doppelt erhalten.`;
    }
    bound[position] = value;
  }
  for (let i = 0; i < min; i++) {
    if (bound[i] === undefined) return wrongCount(name, signature, args.length);
  }
  return Array.from(bound, (value) => value ?? none);
}

const PREFIX_BASES: ReadonlyMap<string, number> = new Map([
  ["0x", 16],
  ["0o", 8],
  ["0b", 2],
]);

/** `int(text, base)`; `null` if the whole text is not a number in that base (2 to 36), or too large. */
export function parsePythonInt(text: string, base: number): number | null {
  const match = /^([+-]?)([0-9a-z_]+)$/i.exec(text.trim());
  if (match === null) return null;
  let digits = match[2]!.toLowerCase();
  if (PREFIX_BASES.get(digits.slice(0, 2)) === base) digits = digits.slice(2).replace(/^_/, "");
  // Single underscores may group the digits: 1_000.
  const groups = digits.split("_");
  if (groups.includes("")) return null;
  digits = groups.join("");
  for (const digit of digits) {
    if (Number.parseInt(digit, 36) >= base) return null;
  }
  const value = Number.parseInt(digits, base);
  if (!Number.isFinite(value)) return null;
  return match[1] === "-" ? -value : value;
}

/** `float(text)`; `null` if the whole text is not a decimal number. */
export function parsePythonFloat(text: string): number | null {
  const digits = text.trim().replace(/(\d)_(?=\d)/g, "$1");
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(digits)) return null;
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

/** `text.strip(chars)`: removes every one of these characters from both ends. */
export function stripText(text: string, chars: string): string {
  const removed = new Set(chars);
  const characters = Array.from(text);
  let start = 0;
  let end = characters.length;
  while (start < end && removed.has(characters[start]!)) start += 1;
  while (end > start && removed.has(characters[end - 1]!)) end -= 1;
  return characters.slice(start, end).join("");
}

/** `text.split(separator, limit)`; `null` splits at white space, a negative limit means no limit. */
export function splitText(text: string, separator: string | null, limit: number): string[] {
  const parts: string[] = [];
  if (separator === null) {
    let rest = text.trimStart();
    while (rest.length > 0) {
      const end = parts.length === limit ? -1 : rest.search(/\s/);
      if (end === -1) {
        parts.push(rest);
        break;
      }
      parts.push(rest.slice(0, end));
      rest = rest.slice(end).trimStart();
    }
    return parts;
  }
  let pos = 0;
  while (parts.length !== limit) {
    const next = text.indexOf(separator, pos);
    if (next === -1) break;
    parts.push(text.slice(pos, next));
    pos = next + separator.length;
  }
  parts.push(text.slice(pos));
  return parts;
}

/** The pieces that `text.replace(old, new, limit)` joins with `new`. */
export function splitForReplace(text: string, old: string, limit: number): string[] {
  if (old !== "") return splitText(text, old, limit);
  // An empty text is found before every character and at the end.
  const characters = Array.from(text);
  const found = limit < 0 ? characters.length + 1 : Math.min(limit, characters.length + 1);
  if (found === 0) return [text];
  return ["", ...characters.slice(0, found - 1), characters.slice(found - 1).join("")];
}

/**
 * The part of the text in which `find`, `startswith` and `endswith` search; `null` if the start lies
 * behind the end, where Python does not even find an empty text.
 */
export function searchRange(
  text: string,
  start = 0,
  end = text.length,
): { readonly offset: number; readonly part: string } | null {
  const from = start < 0 ? Math.max(0, start + text.length) : start;
  const to = Math.min(text.length, end < 0 ? Math.max(0, end + text.length) : end);
  return from > to ? null : { offset: from, part: text.slice(from, to) };
}
