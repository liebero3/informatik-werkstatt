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

function parseScalar(raw: string, depth: number): unknown {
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
      parseScalar(item, depth + 1),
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
      const v = parseScalar(entry.slice(colonIdx + 1), depth + 1);
      obj[k] = v;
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
  const lines: RawLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const stripped = stripInlineComment(line);
    if (
      stripped.trim().length === 0 ||
      stripped.trim() === "---" ||
      stripped.trim() === "..."
    ) {
      continue;
    }
    let indent = 0;
    while (indent < stripped.length && stripped[indent] === " ") {
      indent += 1;
    }
    if (stripped[indent] === "\t") {
      throw new Error(`Tab indentation is not allowed in YAML (line ${i + 1})`);
    }
    lines.push({
      lineNo: i + 1,
      indent,
      text: stripped.slice(indent),
    });
  }

  if (lines.length === 0) {
    return null;
  }

  let cursor = 0;

  function parseBlock(minIndent: number, depth: number): unknown {
    assertDepth(depth);
    const first = lines[cursor];
    if (first === undefined || first.indent < minIndent) {
      return null;
    }
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent, depth);
    }
    if (findMappingColon(first.text) >= 0) {
      return parseMapping(first.indent, depth);
    }
    cursor += 1;
    return parseScalar(first.text, depth);
  }

  function parseBlockScalar(parentIndent: number, folded: boolean): string {
    const parts: string[] = [];
    let scalarIndent: number | null = null;
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent <= parentIndent) {
        break;
      }
      if (scalarIndent === null) {
        scalarIndent = line.indent;
      }
      const prefixSpaces = Math.max(0, line.indent - scalarIndent);
      parts.push(" ".repeat(prefixSpaces) + line.text);
      cursor += 1;
    }
    return folded ? parts.join(" ") : parts.join("\n");
  }

  function parseSequence(seqIndent: number, depth: number): unknown[] {
    assertDepth(depth);
    const arr: unknown[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor]!;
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

      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      cursor += 1;

      if (rest.length === 0) {
        arr.push(parseBlock(seqIndent + 1, depth + 1));
        continue;
      }

      const colonIdx = findMappingColon(rest);
      if (colonIdx >= 0) {
        const itemObj = createSafeMap();
        const key = unquoteKey(rest.slice(0, colonIdx));
        const valRaw = rest.slice(colonIdx + 1).trim();
        const itemIndent = seqIndent + 2;

        if (valRaw === "|" || valRaw === ">") {
          itemObj[key] = parseBlockScalar(itemIndent, valRaw === ">");
        } else if (valRaw.length === 0) {
          itemObj[key] = parseBlock(itemIndent + 1, depth + 1);
        } else {
          itemObj[key] = parseScalar(valRaw, depth + 1);
        }

        // Parse sibling mapping keys belonging to this sequence object item.
        while (cursor < lines.length) {
          const next = lines[cursor]!;
          if (next.indent < itemIndent) {
            break;
          }
          if (next.indent === itemIndent && findMappingColon(next.text) >= 0) {
            const cIdx = findMappingColon(next.text);
            const k = unquoteKey(next.text.slice(0, cIdx));
            const vRaw = next.text.slice(cIdx + 1).trim();
            cursor += 1;
            if (vRaw === "|" || vRaw === ">") {
              itemObj[k] = parseBlockScalar(next.indent, vRaw === ">");
            } else if (vRaw.length === 0) {
              itemObj[k] = parseBlock(next.indent + 1, depth + 1);
            } else {
              itemObj[k] = parseScalar(vRaw, depth + 1);
            }
          } else {
            break;
          }
        }
        arr.push(itemObj);
      } else {
        arr.push(parseScalar(rest, depth + 1));
      }
    }
    return arr;
  }

  function parseMapping(
    mapIndent: number,
    depth: number,
  ): Record<string, unknown> {
    assertDepth(depth);
    const obj = createSafeMap();
    while (cursor < lines.length) {
      const line = lines[cursor]!;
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
      cursor += 1;

      if (valRaw === "|" || valRaw === ">") {
        obj[key] = parseBlockScalar(mapIndent, valRaw === ">");
      } else if (valRaw.length === 0) {
        const next = lines[cursor];
        if (next === undefined || next.indent < mapIndent) {
          obj[key] = null;
        } else if (
          next.indent === mapIndent &&
          (next.text === "-" || next.text.startsWith("- "))
        ) {
          obj[key] = parseSequence(mapIndent, depth + 1);
        } else if (next.indent > mapIndent) {
          obj[key] = parseBlock(next.indent, depth + 1);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalar(valRaw, depth + 1);
      }
    }
    return obj;
  }

  return parseBlock(lines[0]!.indent, 0);
}
