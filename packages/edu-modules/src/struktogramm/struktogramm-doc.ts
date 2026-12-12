import {
  DOCUMENT_VERSION,
  KEYWORDS_DE,
  emptyDocument,
  parsePseudocode,
  stripInsertNodes,
  treeToPseudocode,
  type StruktolabDocument,
  type StruktolabDocumentSettings,
  type StruktolabNode,
} from "struktolab/core";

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStruktolabNode(value: unknown): value is StruktolabNode {
  return isPlainObject(value) && typeof value["type"] === "string" && value["type"].length > 0;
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
  const cleanModel = stripInsertNodes(parsed);
  return {
    version: DOCUMENT_VERSION,
    model: cleanModel,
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

/**
 * Parses, validates, and normalizes a Struktogramm document JSON string.
 * Supports:
 * - Empty string or `{}` -> returns the German starter template.
 * - Optional line-1 `// nicht zeigen` directive or `"showcaseOptOut": true`.
 * - Full `struktolab` v2 documents (`{ version, model, settings }`).
 * - Bare `struktolab` node trees (`{ type: "...", ... }`).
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
    const fallback = createDefaultStruktogrammDocument();
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON",
      fallback: headerOptOut ? { ...fallback, showcaseOptOut: true } : fallback,
    };
  }

  if (!isPlainObject(parsed)) {
    const fallback = createDefaultStruktogrammDocument();
    return {
      ok: false,
      error: "Struktogramm document must be a JSON object",
      fallback: headerOptOut ? { ...fallback, showcaseOptOut: true } : fallback,
    };
  }

  // Empty JSON object `{}` (e.g. default starter from backend).
  if (Object.keys(parsed).length === 0) {
    const starter = createDefaultStruktogrammDocument();
    return {
      ok: true,
      doc: headerOptOut ? { ...starter, showcaseOptOut: true } : starter,
    };
  }

  const optOut = headerOptOut || parsed["showcaseOptOut"] === true;

  // Case 1: Bare StruktoLab node tree (`{ type: "TaskNode", ... }`).
  if (isStruktolabNode(parsed)) {
    const base = createDefaultStruktogrammDocument();
    return {
      ok: true,
      doc: {
        version: DOCUMENT_VERSION,
        model: stripInsertNodes(parsed),
        settings: base.settings,
        ...(optOut ? { showcaseOptOut: true } : {}),
      },
    };
  }

  // Case 2: Versioned StruktoLab document envelope.
  if ("model" in parsed || "version" in parsed || "settings" in parsed) {
    const rawModel = parsed["model"];
    if (rawModel !== null && rawModel !== undefined && !isStruktolabNode(rawModel)) {
      const fallback = createDefaultStruktogrammDocument();
      return {
        ok: false,
        error: "Struktogramm document 'model' must be a valid node or null",
        fallback: optOut ? { ...fallback, showcaseOptOut: true } : fallback,
      };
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
        model: rawModel === null || rawModel === undefined ? null : stripInsertNodes(rawModel),
        settings: normalizeSettings(parsed["settings"]),
        ...(code !== undefined ? { code } : {}),
        ...(optOut ? { showcaseOptOut: true } : {}),
      },
    };
  }

  const fallback = createDefaultStruktogrammDocument();
  return {
    ok: false,
    error: "Unrecognized Struktogramm document shape",
    fallback: optOut ? { ...fallback, showcaseOptOut: true } : fallback,
  };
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
 */
export function setStruktogrammOptOut(raw: string, optOut: boolean): string {
  const parsed = parseStruktogrammDocument(raw);
  const base = parsed.ok ? parsed.doc : parsed.fallback;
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
 */
export function extractStruktogrammPseudocode(doc: StruktogrammDocument): string {
  if (doc.model === null) {
    return "";
  }
  return treeToPseudocode(doc.model, KEYWORDS_DE);
}
