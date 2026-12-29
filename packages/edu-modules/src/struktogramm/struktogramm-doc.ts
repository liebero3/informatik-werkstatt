import {
  DOCUMENT_VERSION,
  KEYWORDS_DE,
  emptyDocument,
  generateCode,
  parsePseudocode,
  stripInsertNodes,
  treeToPseudocode,
  type StruktolabDocument,
  type StruktolabDocumentSettings,
  type StruktolabNode,
} from "struktolab/core";
import { setModuleOptOut } from "../meta/index.js";

export type { StruktolabDocument, StruktolabDocumentSettings, StruktolabNode };

export interface StruktogrammDocument extends StruktolabDocument {
  readonly showcaseOptOut?: boolean;
}

export type ParseStruktogrammResult =
  | {
      readonly ok: true;
      readonly doc: StruktogrammDocument;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly fallback: StruktogrammDocument;
    };

export const BEAMER_OPT_OUT_LINE_RE = /^(?:\/\/|#|--|<!--)\s*nicht\s+zeigen\b/i;

/** Limit for blocks nested inside each other; statements in a sequence do not count. */
export const MAX_STRUKTOGRAMM_AST_DEPTH = 128 as const;

/**
 * Limit for the blocks on the way from the first block to any other, in sequence
 * or nested. `struktolab` recurses along this path; in Chromium its editor
 * overflows the stack somewhere between 350 and 400 blocks.
 */
export const MAX_STRUKTOGRAMM_PATH_LENGTH = 300 as const;

export const DEFAULT_STRUKTOGRAMM_PSEUDOCODE = [
  'eingabe("Zahl n")',
  "falls n >= 0:",
  '    ausgabe("nicht negativ")',
  "sonst:",
  '    ausgabe("negativ")',
].join("\n");

const ALLOWED_CODE_MODES = new Set([
  "pseudocode",
  "java",
  "python",
  "javascript",
  "none",
]);

const NESTED_CHILD_FIELDS = [
  "trueChild",
  "falseChild",
  "child",
  "tryChild",
  "catchChild",
  "defaultNode",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a StruktoLab AST before it is passed to `struktolab/core` functions:
 * all structural child references and `cases` entries, the nesting depth and the
 * path length.
 */
function validateAst(root: unknown): string | null {
  function validateSequence(first: unknown, depth: number, precedingNodes: number): string | null {
    if (depth > MAX_STRUKTOGRAMM_AST_DEPTH) {
      return `Struktogramm AST exceeds maximum nesting depth of ${MAX_STRUKTOGRAMM_AST_DEPTH}`;
    }
    let node = first;
    let pathLength = precedingNodes;
    do {
      pathLength += 1;
      const err = validateNode(node, depth, pathLength);
      if (err !== null) {
        return node === first ? err : `Invalid 'followElement': ${err}`;
      }
      node = (node as Record<string, unknown>)["followElement"];
    } while (node !== undefined && node !== null);
    return null;
  }

  function validateNode(value: unknown, depth: number, pathLength: number): string | null {
    if (pathLength > MAX_STRUKTOGRAMM_PATH_LENGTH) {
      return `Struktogramm AST exceeds maximum path length of ${MAX_STRUKTOGRAMM_PATH_LENGTH} nodes`;
    }
    if (!isPlainObject(value)) {
      return "Struktogramm node must be a plain object";
    }
    if (typeof value["type"] !== "string" || value["type"].trim().length === 0) {
      return "Struktogramm node 'type' must be a non-empty string";
    }
    if (value["text"] !== undefined && typeof value["text"] !== "string") {
      return "Struktogramm node 'text' must be a string";
    }

    for (const field of NESTED_CHILD_FIELDS) {
      const child = value[field];
      if (child !== undefined && child !== null) {
        const err = validateSequence(child, depth + 1, pathLength);
        if (err !== null) {
          return `Invalid '${field}': ${err}`;
        }
      }
    }

    // Each entry is a node itself: the label with the branch as its `followElement`.
    const cases = value["cases"];
    if (cases === undefined ? value["type"] === "CaseNode" : !Array.isArray(cases)) {
      return "Struktogramm node 'cases' must be an array";
    }
    for (const [i, entry] of ((cases ?? []) as unknown[]).entries()) {
      const err = validateSequence(entry, depth + 1, pathLength);
      if (err !== null) {
        return `Invalid 'cases[${i}]': ${err}`;
      }
    }

    return null;
  }

  return validateSequence(root, 0, 0);
}

function safeStripInsertNodes(
  model: StruktolabNode | null,
): { readonly ok: true; readonly model: StruktolabNode | null } | { readonly ok: false; readonly error: string } {
  if (model === null) {
    return { ok: true, model: null };
  }
  try {
    return { ok: true, model: stripInsertNodes(model) };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to normalize Struktogramm tree",
    };
  }
}

function normalizeSettings(raw: unknown): StruktolabDocumentSettings {
  const defaults = emptyDocument().settings;
  if (!isPlainObject(raw)) {
    return { ...defaults, lang: "de" };
  }

  const lang = raw["lang"] === "en" ? "en" : "de";
  const fontSize =
    typeof raw["fontSize"] === "string" && /^\d+$/.test(raw["fontSize"])
      ? raw["fontSize"]
      : defaults.fontSize;
  const colorMode = raw["colorMode"] === "bw" ? "bw" : "color";
  const scale =
    typeof raw["scale"] === "string" && /^\d+(?:\.\d+)?$/.test(raw["scale"])
      ? raw["scale"]
      : defaults.scale;
  const rawCodeMode = raw["codeMode"];
  const codeMode =
    typeof rawCodeMode === "string" && ALLOWED_CODE_MODES.has(rawCodeMode)
      ? (rawCodeMode as StruktolabDocumentSettings["codeMode"])
      : "pseudocode";

  return {
    lang,
    fontSize,
    colorMode,
    scale,
    codeMode,
    ...(raw["hideCode"] === true ? { hideCode: true } : {}),
  };
}

/**
 * Creates a clean starter Struktogramm document for German Informatikunterricht
 * (input + if/else branch).
 */
export function createDefaultStruktogrammDocument(): StruktogrammDocument {
  const parsed = parsePseudocode(DEFAULT_STRUKTOGRAMM_PSEUDOCODE, KEYWORDS_DE);
  const stripped = safeStripInsertNodes(parsed);
  return {
    version: DOCUMENT_VERSION,
    model: stripped.ok ? stripped.model : null,
    settings: {
      lang: "de",
      fontSize: "14",
      colorMode: "color",
      scale: "1",
      codeMode: "pseudocode",
    },
  };
}

/**
 * Strips an optional line-1 `// nicht zeigen` opt-out directive before JSON parsing.
 */
function stripOptOutHeader(raw: string): { readonly body: string; readonly headerOptOut: boolean } {
  const trimmedStart = raw.trimStart();
  const newlineIdx = trimmedStart.indexOf("\n");
  const firstLine = (newlineIdx >= 0 ? trimmedStart.slice(0, newlineIdx) : trimmedStart).trim();
  if (BEAMER_OPT_OUT_LINE_RE.test(firstLine)) {
    const rest = newlineIdx >= 0 ? trimmedStart.slice(newlineIdx + 1) : "";
    return { body: rest.trim(), headerOptOut: true };
  }
  return { body: trimmedStart.trim(), headerOptOut: false };
}

function failClosed(error: string, optOut: boolean): ParseStruktogrammResult {
  const fallback = createDefaultStruktogrammDocument();
  return {
    ok: false,
    error,
    fallback: optOut ? { ...fallback, showcaseOptOut: true } : fallback,
  };
}

/**
 * Parses, validates, and normalizes a Struktogramm document JSON string.
 * Supports:
 * - Empty string or `{}`, also with only an opt-out flag -> returns the German starter template.
 * - Optional line-1 `// nicht zeigen` directive or `"showcaseOptOut": true`.
 * - Full `struktolab` v2 documents (`{ version, model, settings }`).
 * - Bare `struktolab` node trees (`{ type: "...", ... }`).
 * Fails closed on malformed JSON, invalid AST nodes, or a tree that is too deep or
 * too long. The fallback document is for display only: storing it would replace the
 * unreadable file.
 */
export function parseStruktogrammDocument(raw: string): ParseStruktogrammResult {
  const { body, headerOptOut } = stripOptOutHeader(raw);

  if (body.length === 0 || body === "{}") {
    const starter = createDefaultStruktogrammDocument();
    return {
      ok: true,
      doc: headerOptOut ? { ...starter, showcaseOptOut: true } : starter,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err: unknown) {
    return failClosed(
      err instanceof Error ? err.message : "Invalid JSON",
      headerOptOut,
    );
  }

  if (!isPlainObject(parsed)) {
    return failClosed("Struktogramm document must be a JSON object", headerOptOut);
  }

  const optOut = headerOptOut || parsed["showcaseOptOut"] === true;

  // `{}` (e.g. default starter from backend), possibly after toggling the opt-out on it.
  if (Object.keys(parsed).every((key) => key === "showcaseOptOut")) {
    const starter = createDefaultStruktogrammDocument();
    return {
      ok: true,
      doc: optOut ? { ...starter, showcaseOptOut: true } : starter,
    };
  }

  // Case 1: Bare StruktoLab node tree (`{ type: "TaskNode", ... }`).
  if (typeof parsed["type"] === "string") {
    const astError = validateAst(parsed);
    if (astError !== null) {
      return failClosed(astError, optOut);
    }
    const stripped = safeStripInsertNodes(parsed as StruktolabNode);
    if (!stripped.ok) {
      return failClosed(stripped.error, optOut);
    }
    const base = createDefaultStruktogrammDocument();
    return {
      ok: true,
      doc: {
        version: DOCUMENT_VERSION,
        model: stripped.model,
        settings: base.settings,
        ...(optOut ? { showcaseOptOut: true } : {}),
      },
    };
  }

  // Case 2: Versioned StruktoLab document envelope.
  if ("model" in parsed || "version" in parsed || "settings" in parsed) {
    const rawModel = parsed["model"];
    let normalizedModel: StruktolabNode | null = null;
    if (rawModel !== null && rawModel !== undefined) {
      const astError = validateAst(rawModel);
      if (astError !== null) {
        return failClosed(astError, optOut);
      }
      const stripped = safeStripInsertNodes(rawModel as StruktolabNode);
      if (!stripped.ok) {
        return failClosed(stripped.error, optOut);
      }
      normalizedModel = stripped.model;
    }

    const rawCode = parsed["code"];
    const code =
      isPlainObject(rawCode) &&
      typeof rawCode["lang"] === "string" &&
      typeof rawCode["text"] === "string"
        ? { lang: rawCode["lang"], text: rawCode["text"] }
        : undefined;

    return {
      ok: true,
      doc: {
        version:
          typeof parsed["version"] === "number" && parsed["version"] >= 1
            ? parsed["version"]
            : DOCUMENT_VERSION,
        model: normalizedModel,
        settings: normalizeSettings(parsed["settings"]),
        ...(code !== undefined ? { code } : {}),
        ...(optOut ? { showcaseOptOut: true } : {}),
      },
    };
  }

  return failClosed("Unrecognized Struktogramm document shape", optOut);
}

/**
 * Serializes a normalized `StruktogrammDocument` into deterministic JSON.
 */
export function serializeStruktogrammDocument(doc: StruktogrammDocument): string {
  const payload: Record<string, unknown> = {
    version: doc.version,
    model: doc.model,
    settings: doc.settings,
  };
  if (doc.code !== undefined) {
    payload["code"] = doc.code;
  }
  if (doc.showcaseOptOut === true) {
    payload["showcaseOptOut"] = true;
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
}

const CODE_LANGUAGES = ["python", "java", "javascript"] as const;

/** The code that the diagram gives by itself in the language of the saved code. */
function generateSavedLanguage({ code, model }: StruktogrammDocument): string | undefined {
  const language = CODE_LANGUAGES.find((candidate) => candidate === code?.lang);
  try {
    return language === undefined ? undefined : generateCode(model, language);
  } catch {
    return undefined;
  }
}

/** Code saved with the diagram, or `undefined` if the diagram gives the same by itself. */
function readOwnCode(doc: StruktogrammDocument): string | undefined {
  if (!CODE_LANGUAGES.some((language) => language === doc.code?.lang)) {
    return undefined;
  }
  return generateSavedLanguage(doc)?.trim() === doc.code?.text.trim() ? undefined : doc.code?.text;
}

/**
 * Whether learners have not worked on a Struktogramm that started as `starterRaw`. The editor saves on
 * opening: normalized, with the built-in diagram for an empty starter and with settings such as a
 * hidden code pane. So only the diagram and the code count.
 */
export function isUntouchedStruktogramm(starterRaw: string, raw: string): boolean {
  if (raw === starterRaw) {
    return true;
  }
  const parsed = parseStruktogrammDocument(raw);
  if (!parsed.ok) {
    return false;
  }
  const starterResult = parseStruktogrammDocument(starterRaw);
  const starter = starterResult.ok ? starterResult.doc : starterResult.fallback;
  if (JSON.stringify(parsed.doc.model) !== JSON.stringify(starter.model)) {
    return false;
  }
  const ownCode = readOwnCode(parsed.doc);
  if (ownCode !== undefined) {
    return ownCode === starter.code?.text;
  }
  // Opening can replace own code of the starter by exactly the generated text. Typed code that only
  // means the same, such as a repaired line, is work.
  return (
    parsed.doc.code === undefined ||
    readOwnCode(starter) === undefined ||
    parsed.doc.code.text === generateSavedLanguage(parsed.doc)
  );
}

/**
 * Returns whether a raw Struktogramm file string requests `/beamer` opt-out
 * (either via line-1 `// nicht zeigen` or `"showcaseOptOut": true`).
 */
export function hasStruktogrammOptOut(raw: string): boolean {
  const parsed = parseStruktogrammDocument(raw);
  const doc = parsed.ok ? parsed.doc : parsed.fallback;
  return doc.showcaseOptOut === true;
}

/**
 * Updates the `showcaseOptOut` flag on a serialized Struktogramm document.
 * Unreadable files keep their content and only get or lose the opt-out marker.
 */
export function setStruktogrammOptOut(raw: string, optOut: boolean): string {
  const parsed = parseStruktogrammDocument(raw);
  if (!parsed.ok) {
    return setModuleOptOut("struktogramm", raw, optOut);
  }
  const base = parsed.doc;
  const updated: StruktogrammDocument = optOut
    ? { ...base, showcaseOptOut: true }
    : {
        version: base.version,
        model: base.model,
        settings: base.settings,
        ...(base.code !== undefined ? { code: base.code } : {}),
      };
  return serializeStruktogrammDocument(updated);
}

/**
 * Extracts German pseudocode from a normalized `StruktogrammDocument`.
 * Fails closed to an empty string if the tree cannot be serialized to pseudocode.
 */
export function extractStruktogrammPseudocode(doc: StruktogrammDocument): string {
  if (doc.model === null) {
    return "";
  }
  if (validateAst(doc.model) !== null) {
    return "";
  }
  try {
    return treeToPseudocode(doc.model, KEYWORDS_DE);
  } catch {
    return "";
  }
}
