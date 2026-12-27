/**
 * Zero-dependency YAML 1.2 subset parser tailored for `oide.yaml` and
 * `oide-course.yaml` manifests (also accepts strict JSON).
 *
 * Security invariants:
 * - Rejects prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 * - Constructs mapping objects with `Object.create(null)`.
 * - Enforces a strict recursion depth cap (`MAX_DEPTH = 64`).
 */

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_DEPTH = 64;

interface RawLine {
  readonly lineNo: number;
  readonly indent: number;
  readonly text: string;
}

function assertSafeKey(key: string): string {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Forbidden mapping key '${key}' is not allowed`);
  }
  return key;
}

function assertDepth(depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new Error(`Maximum YAML nesting depth (${MAX_DEPTH}) exceeded`);
  }
}

function createSafeMap(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  assertDepth(depth);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out = createSafeMap();
    for (const key of Object.keys(value as Record<string, unknown>)) {
      assertSafeKey(key);
      out[key] = sanitizeJsonValue(
        (value as Record<string, unknown>)[key],
        depth + 1,
      );
    }
    return out;
  }
  return value;
}

function parseJsonSafe(source: string): unknown {
  const parsed: unknown = JSON.parse(source, (key, value: unknown) => {
    if (key.length > 0 && FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden mapping key '${key}' is not allowed`);
    }
    return value;
  });
  return sanitizeJsonValue(parsed, 0);
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t") {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && input[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "[") depthBracket += 1;
      else if (ch === "]") depthBracket -= 1;
      else if (ch === "{") depthBrace += 1;
      else if (ch === "}") depthBrace -= 1;
      else if (ch === delimiter && depthBracket === 0 && depthBrace === 0) {
        parts.push(input.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && text[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "[") depthBracket += 1;
      else if (ch === "]") depthBracket -= 1;
      else if (ch === "{") depthBrace += 1;
      else if (ch === "}") depthBrace -= 1;
      else if (ch === ":" && depthBracket === 0 && depthBrace === 0) {
        const next = text[i + 1];
        if (next === undefined || next === " " || next === "\t") {
          return i;
        }
      }
    }
  }
  return -1;
}

/** Sets a mapping entry; duplicate keys are an error in YAML 1.2 (section 3.2.1.1). */
function setUniqueKey(
  map: Record<string, unknown>,
  key: string,
  value: unknown,
  lineNo: number,
): void {
  if (Object.hasOwn(map, key)) {
    throw new Error(`Duplicate mapping key '${key}' at line ${lineNo}`);
  }
  map[key] = value;
}

interface BlockScalarHeader {
  readonly folded: boolean;
  readonly chomping: "strip" | "clip" | "keep";
  readonly indentIndicator: number | null;
}

/** Parses `|` / `>` with optional chomping and indentation indicators in either order. */
function parseBlockScalarHeader(text: string): BlockScalarHeader | null {
  const match = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/.exec(text);
  if (match === null) {
    return null;
  }
  const chomp = match[2] ?? match[5];
  const digit = match[3] ?? match[4];
  return {
    folded: match[1] === ">",
    chomping: chomp === "-" ? "strip" : chomp === "+" ? "keep" : "clip",
    indentIndicator: digit !== undefined ? Number(digit) : null,
  };
}

/**
 * Folds the lines of a `>` scalar: single line breaks become spaces, blank lines stay as line
 * breaks, and more-indented lines keep the breaks around them.
 */
function foldLines(lines: readonly string[]): string {
  let out = "";
  let previous: string | null = null;
  let blanks = 0;
  for (const line of lines) {
    if (line.length === 0) {
      blanks += 1;
      continue;
    }
    if (previous === null) {
      out += "\n".repeat(blanks);
    } else if (/^[ \t]/.test(previous) || /^[ \t]/.test(line)) {
      out += "\n".repeat(blanks + 1);
    } else {
      out += blanks === 0 ? " " : "\n".repeat(blanks);
    }
    out += line;
    previous = line;
    blanks = 0;
  }
  return out;
}

function unquoteKey(raw: string): string {
  const trimmed = raw.trim();
  let key: string;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    key = JSON.parse(trimmed) as string;
  } else if (
    trimmed.startsWith("'") &&
    trimmed.endsWith("'") &&
    trimmed.length >= 2
  ) {
    key = trimmed.slice(1, -1).replace(/''/g, "'");
  } else {
    key = trimmed;
  }
  return assertSafeKey(key);
}

function parseScalar(raw: string, depth: number, lineNo: number): unknown {
  assertDepth(depth);
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "null" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTopLevel(inner, ",").map((item) =>
      parseScalar(item, depth + 1, lineNo),
    );
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return createSafeMap();
    const obj = createSafeMap();
    for (const entry of splitTopLevel(inner, ",")) {
      const colonIdx = findMappingColon(entry);
      if (colonIdx < 0) {
        throw new Error(`Invalid inline mapping entry: '${entry.trim()}'`);
      }
      const k = unquoteKey(entry.slice(0, colonIdx));
      const v = parseScalar(entry.slice(colonIdx + 1), depth + 1, lineNo);
      setUniqueKey(obj, k, v, lineNo);
    }
    return obj;
  }

  if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(trimmed)) {
    return Number.parseFloat(trimmed);
  }

  return trimmed;
}

export function parseYamlSubset(source: string): unknown {
  const trimmedSource = source.trim();
  if (trimmedSource.length === 0) {
    return null;
  }
  if (trimmedSource.startsWith("{") || trimmedSource.startsWith("[")) {
    return parseJsonSafe(trimmedSource);
  }

  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.at(-1) === "") {
    rawLines.pop(); // Line break at the end of the file, not an extra blank line.
  }

  let cursor = 0;
  // Logical line at the cursor. Built on demand: only the parser knows whether a raw line is
  // structure (comments and blank lines are skipped) or block scalar text (kept verbatim).
  let current: RawLine | undefined;

  function peekLine(): RawLine | undefined {
    while (current === undefined && cursor < rawLines.length) {
      const stripped = stripInlineComment(rawLines[cursor]!);
      const trimmed = stripped.trim();
      if (trimmed.length === 0 || trimmed === "---" || trimmed === "...") {
        cursor += 1;
        continue;
      }
      let indent = 0;
      while (stripped[indent] === " ") {
        indent += 1;
      }
      if (stripped[indent] === "\t") {
        throw new Error(`Tab indentation is not allowed in YAML (line ${cursor + 1})`);
      }
      current = { lineNo: cursor + 1, indent, text: stripped.slice(indent) };
    }
    return current;
  }

  function advance(): void {
    cursor += 1;
    current = undefined;
  }

  function parseBlock(minIndent: number, depth: number): unknown {
    assertDepth(depth);
    const first = peekLine();
    if (first === undefined || first.indent < minIndent) {
      return null;
    }
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent, depth);
    }
    if (findMappingColon(first.text) >= 0) {
      return parseMapping(first.indent, depth);
    }
    advance();
    return parseScalar(first.text, depth, first.lineNo);
  }

  /** Reads the raw lines of a block scalar whose header line was just consumed. */
  function parseBlockScalar(parentIndent: number, header: BlockScalarHeader): string {
    let blockIndent =
      header.indentIndicator !== null ? parentIndent + header.indentIndicator : null;
    const content: string[] = [];
    while (cursor < rawLines.length) {
      const raw = rawLines[cursor]!;
      const lineIndent = raw.length - raw.replace(/^ +/, "").length;
      const isBlank = lineIndent === raw.length;
      if (!isBlank) {
        if (blockIndent === null && lineIndent > parentIndent) {
          blockIndent = lineIndent;
        }
        if (blockIndent === null || lineIndent < blockIndent) {
          break;
        }
      }
      content.push(blockIndent === null ? "" : raw.slice(blockIndent));
      advance();
    }

    let end = content.length;
    while (end > 0 && content[end - 1] === "") {
      end -= 1;
    }
    const trailingBlanks = content.length - end;
    const text = header.folded
      ? foldLines(content.slice(0, end))
      : content.slice(0, end).join("\n");
    if (header.chomping === "keep") {
      return text + "\n".repeat(trailingBlanks + (end > 0 ? 1 : 0));
    }
    return header.chomping === "clip" && end > 0 ? `${text}\n` : text;
  }

  function parseSequence(seqIndent: number, depth: number): unknown[] {
    assertDepth(depth);
    const arr: unknown[] = [];
    for (let line = peekLine(); line !== undefined; line = peekLine()) {
      if (line.indent < seqIndent) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(
          `Unexpected indentation in sequence at line ${line.lineNo}`,
        );
      }
      if (line.text !== "-" && !line.text.startsWith("- ")) {
        break;
      }

      const rest = line.text.slice(1).trimStart();
      if (rest.length === 0) {
        advance();
        arr.push(parseBlock(seqIndent + 1, depth + 1));
        continue;
      }
      const header = parseBlockScalarHeader(rest);
      if (header !== null) {
        advance();
        arr.push(parseBlockScalar(seqIndent, header));
        continue;
      }
      // Compact form (`- key: value`): the item starts on this line, right after the dash.
      const itemIndent = seqIndent + line.text.length - rest.length;
      current = { lineNo: line.lineNo, indent: itemIndent, text: rest };
      arr.push(parseBlock(itemIndent, depth + 1));
    }
    return arr;
  }

  function parseMapping(
    mapIndent: number,
    depth: number,
  ): Record<string, unknown> {
    assertDepth(depth);
    const obj = createSafeMap();
    for (let line = peekLine(); line !== undefined; line = peekLine()) {
      if (line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(
          `Unexpected indentation in mapping at line ${line.lineNo}`,
        );
      }
      const colonIdx = findMappingColon(line.text);
      if (colonIdx < 0) {
        throw new Error(`Expected mapping key: value at line ${line.lineNo}`);
      }
      const key = unquoteKey(line.text.slice(0, colonIdx));
      const valRaw = line.text.slice(colonIdx + 1).trim();
      advance();
      setUniqueKey(obj, key, parseMappingValue(valRaw, mapIndent, depth + 1, line.lineNo), line.lineNo);
    }
    return obj;
  }

  function parseMappingValue(
    valRaw: string,
    mapIndent: number,
    depth: number,
    lineNo: number,
  ): unknown {
    const header = parseBlockScalarHeader(valRaw);
    if (header !== null) {
      return parseBlockScalar(mapIndent, header);
    }
    if (valRaw.length > 0) {
      return parseScalar(valRaw, depth, lineNo);
    }
    const next = peekLine();
    // The dashes of a nested sequence may sit at the same indentation as its key.
    if (next?.indent === mapIndent && (next.text === "-" || next.text.startsWith("- "))) {
      return parseSequence(mapIndent, depth);
    }
    return parseBlock(mapIndent + 1, depth);
  }

  const document = parseBlock(0, 0);
  const leftover = peekLine();
  if (leftover !== undefined) {
    throw new Error(`Unexpected content at line ${leftover.lineNo}`);
  }
  return document;
}
