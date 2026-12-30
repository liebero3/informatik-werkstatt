/**
 * Client-side File Export & Import helpers for single source files and multi-file
 * `.oide-project.json` bundles.
 *
 * Security & privacy invariants:
 * - Strictly 0 bytes written to `localStorage`, `sessionStorage`, `IndexedDB`, or cookies
 *   (fully compliant with `auth.sharedDevice === true`).
 * - Validates file paths against traversal (`..`, backslashes, leading slashes, control chars)
 *   and enforces deterministic byte/file-count caps.
 */

import { isStoredWebProject, type ModuleKind } from "@oide/contracts";
import {
  parseWebProjectDocument,
  serializeWebProjectDocument,
} from "@oide/edu-modules/meta";
import {
  collectShareableLocalProjectFiles,
  type CollectShareableFilesInput,
  type LocalProjectFile,
} from "./shareable-files.js";

export {
  collectShareableLocalProjectFiles,
  type CollectShareableFilesInput,
  type LocalProjectFile,
};

export const OIDE_PROJECT_BUNDLE_SCHEMA = "oide.project.v1" as const;
export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_IMPORT_BUNDLE_FILES = 64;

const VALID_MODULE_KINDS: ReadonlySet<string> = new Set<ModuleKind>([
  "java",
  "python",
  "sql",
  "blocks",
  "web",
  "automata",
  "struktogramm",
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface OideProjectBundleV1 {
  readonly schema: typeof OIDE_PROJECT_BUNDLE_SCHEMA;
  readonly moduleKind: ModuleKind;
  readonly title?: string;
  readonly activeFilePath?: string;
  readonly instructionsMarkdown?: string;
  readonly seedSql?: string;
  readonly files: readonly LocalProjectFile[];
  readonly exportedAt?: string;
}

export interface ExportPayload {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
}

export type ParsedImportResult =
  | {
      readonly ok: true;
      readonly kind: "bundle" | "files";
      readonly moduleKind: ModuleKind;
      readonly title?: string;
      readonly activeFilePath: string;
      readonly instructionsMarkdown?: string;
      readonly seedSql?: string;
      readonly files: readonly LocalProjectFile[];
    }
  | {
      readonly ok: false;
      readonly errorDe: string;
    };

export function defaultExtensionForModule(moduleKind: ModuleKind): string {
  switch (moduleKind) {
    case "java":
      return ".java";
    case "python":
      return ".py";
    case "sql":
      return ".sql";
    case "web":
      return ".web.json";
    case "blocks":
      return ".blocks.json";
    case "automata":
    case "struktogramm":
      return ".json";
  }
}

export function isValidLocalProjectPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 180) {
    return false;
  }
  if (trimmed !== rawPath) {
    return false;
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/")
  ) {
    return false;
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

export function sanitizeDownloadFilename(rawName: string, fallback: string): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

function mimeTypeForFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".json")) {
    return "application/json;charset=utf-8";
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html;charset=utf-8";
  }
  if (lower.endsWith(".css")) {
    return "text/css;charset=utf-8";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "text/javascript;charset=utf-8";
  }
  return "text/plain;charset=utf-8";
}

/**
 * Builds a download payload for a single source file (`.java`, `.py`, `.sql`, `.json`, etc.).
 */
export function buildSingleFileExport(
  file: LocalProjectFile,
  moduleKind: ModuleKind,
): ExportPayload {
  const fallback = `projekt${defaultExtensionForModule(moduleKind)}`;
  const filename = sanitizeDownloadFilename(file.path, fallback);
  return {
    filename,
    mimeType: mimeTypeForFilename(filename),
    content: file.content,
  };
}

/**
 * Builds a multi-file `.oide-project.json` bundle preserving module kind, all project files,
 * active file path, and optional task instructions / SQL seed script.
 */
export function buildProjectBundleExport(options: {
  readonly moduleKind: ModuleKind;
  readonly title?: string;
  readonly activeFilePath?: string;
  readonly instructionsMarkdown?: string;
  readonly seedSql?: string;
  readonly files: readonly LocalProjectFile[];
  readonly exportedAt?: string;
}): ExportPayload {
  const safeFiles = options.files.filter((f) => isValidLocalProjectPath(f.path));
  const bundle: OideProjectBundleV1 = {
    schema: OIDE_PROJECT_BUNDLE_SCHEMA,
    moduleKind: options.moduleKind,
    ...(options.title !== undefined && options.title.trim().length > 0
      ? { title: options.title.trim().slice(0, 160) }
      : {}),
    ...(options.activeFilePath !== undefined &&
    isValidLocalProjectPath(options.activeFilePath) &&
    safeFiles.some((f) => f.path === options.activeFilePath)
      ? { activeFilePath: options.activeFilePath }
      : safeFiles[0] !== undefined
        ? { activeFilePath: safeFiles[0].path }
        : {}),
    ...(options.instructionsMarkdown !== undefined && options.instructionsMarkdown.trim().length > 0
      ? { instructionsMarkdown: options.instructionsMarkdown }
      : {}),
    ...(options.seedSql !== undefined && options.seedSql.trim().length > 0
      ? { seedSql: options.seedSql }
      : {}),
    files: safeFiles.map((f) => ({ path: f.path, content: f.content })),
    exportedAt: options.exportedAt ?? new Date().toISOString(),
  };

  const slugStem = (options.title ?? options.moduleKind)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const filename = `${slugStem.length > 0 ? slugStem : options.moduleKind}.oide-project.json`;
  return {
    filename,
    mimeType: "application/json;charset=utf-8",
    content: `${JSON.stringify(bundle, null, 2)}\n`,
  };
}

function parseOideProjectBundle(parsed: Record<string, unknown>): ParsedImportResult {
  const rawKind = typeof parsed["moduleKind"] === "string" ? parsed["moduleKind"].trim().toLowerCase() : "";
  if (!VALID_MODULE_KINDS.has(rawKind)) {
    return {
      ok: false,
      errorDe: "Projektdatei enthält eine unbekannte Werkstatt-Art.",
    };
  }
  const moduleKind = rawKind as ModuleKind;

  const rawFiles = parsed["files"];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return {
      ok: false,
      errorDe: "Projektdatei enthält keine Dateien.",
    };
  }
  if (rawFiles.length > MAX_IMPORT_BUNDLE_FILES) {
    return {
      ok: false,
      errorDe: `Projektdatei enthält zu viele Dateien (maximal ${MAX_IMPORT_BUNDLE_FILES}).`,
    };
  }

  const files: LocalProjectFile[] = [];
  const seenPaths = new Set<string>();
  for (const entry of rawFiles) {
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, errorDe: "Ungültiger Dateieintrag in der Projektdatei." };
    }
    const rec = entry as Record<string, unknown>;
    const path = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    const content = rec["content"];
    if (!isValidLocalProjectPath(path) || typeof content !== "string") {
      return {
        ok: false,
        errorDe: `Ungültiger Dateipfad oder Dateiinhalt in der Projektdatei („${path || "leer"}“).`,
      };
    }
    if (seenPaths.has(path)) {
      continue;
    }
    seenPaths.add(path);
    files.push({ path, content });
  }

  const rawActive =
    typeof parsed["activeFilePath"] === "string" ? parsed["activeFilePath"].trim() : "";
  let activeFilePath =
    rawActive.length > 0 && seenPaths.has(rawActive) ? rawActive : files[0]!.path;
  let normalizedFiles: readonly LocalProjectFile[] = files;

  if (moduleKind === "web") {
    const packaged = packageWebFilesAsProjectDoc(files, activeFilePath);
    if (!packaged.ok) {
      return packaged;
    }
    normalizedFiles = packaged.files;
    activeFilePath = packaged.activeFilePath;
  }

  const title =
    typeof parsed["title"] === "string" && parsed["title"].trim().length > 0
      ? parsed["title"].trim().slice(0, 160)
      : undefined;
  const instructionsMarkdown =
    typeof parsed["instructionsMarkdown"] === "string" &&
    parsed["instructionsMarkdown"].trim().length > 0
      ? parsed["instructionsMarkdown"]
      : undefined;
  const seedSql =
    typeof parsed["seedSql"] === "string" && parsed["seedSql"].trim().length > 0
      ? parsed["seedSql"]
      : undefined;

  return {
    ok: true,
    kind: "bundle",
    moduleKind,
    ...(title !== undefined ? { title } : {}),
    activeFilePath,
    ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
    ...(seedSql !== undefined ? { seedSql } : {}),
    files: normalizedFiles,
  };
}

function inferModuleKindFromFilename(
  filename: string,
  content: string,
  fallback: ModuleKind,
): ModuleKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".blocks.json")) return "blocks";
  if (lower === "struktogramm.json" || lower.endsWith(".struktogramm.json")) {
    return "struktogramm";
  }
  if (
    lower.endsWith(".web.json") ||
    lower.endsWith(".html") ||
    lower.endsWith(".htm") ||
    lower.endsWith(".css") ||
    lower.endsWith(".js")
  ) {
    return "web";
  }
  if (lower.endsWith(".json")) {
    const trimmed = content.trimStart();
    // Struktogramm exports may start with a line-1 `// nicht zeigen` Beamer opt-out comment.
    const jsonBody = trimmed.startsWith("//")
      ? trimmed.slice(trimmed.indexOf("\n") + 1).trimStart()
      : trimmed;
    try {
      const parsed = JSON.parse(jsonBody) as Record<string, unknown> | null;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed["schema"] === "oide.blocks.v1") return "blocks";
        if (parsed["schema"] === "oide.web.v1") return "web";
        if (parsed["schema"] === "oide.automata.v1") return "automata";
        if (
          (typeof parsed["version"] === "number" || typeof parsed["version"] === "string") &&
          "model" in parsed &&
          typeof parsed["settings"] === "object" &&
          parsed["settings"] !== null
        ) {
          return "struktogramm";
        }
      }
    } catch {
      // Keep fallback
    }
  }
  return fallback;
}

function webMimeTypeForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html;charset=utf-8";
  if (lower.endsWith(".css")) return "text/css;charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript;charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".json")) return "application/json;charset=utf-8";
  return "text/plain;charset=utf-8";
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildWebWrapperHtml(filePaths: readonly string[]): string {
  const cssLinks = filePaths
    .filter((p) => p.toLowerCase().endsWith(".css"))
    .map((p) => `  <link rel="stylesheet" href="${escapeHtmlAttr(p)}" />`);
  const scriptTags = filePaths
    .filter((p) => /\.m?js$/i.test(p))
    .map((p) => `  <script type="module" src="${escapeHtmlAttr(p)}"></script>`);
  return [
    "<!doctype html>",
    '<html lang="de">',
    "<head>",
    '  <meta charset="utf-8" />',
    "  <title>Importiertes Web-Projekt</title>",
    ...cssLinks,
    "</head>",
    "<body>",
    "  <h1>Importiertes Web-Projekt</h1>",
    ...scriptTags,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * Packages one or more raw web files (`index.html`, `style.css`, `app.js`, ...) into a
 * validated `oide.web.v1` JSON document (`project.web.json`) so `WebWorkspaceView` opens
 * every file tab and renders the full live preview in free/static mode. If `files` already
 * holds a single valid `oide.web.v1` document, it is preserved intact.
 */
export function packageWebFilesAsProjectDoc(
  files: readonly LocalProjectFile[],
  preferredActivePath?: string,
):
  | { readonly ok: true; readonly files: readonly LocalProjectFile[]; readonly activeFilePath: string }
  | { readonly ok: false; readonly errorDe: string } {
  if (files.length === 0) {
    return { ok: false, errorDe: "Web-Projekt enthält keine Dateien." };
  }

  if (files.length === 1 && isStoredWebProject(files[0]!.content)) {
    try {
      const doc = parseWebProjectDocument(files[0]!.content);
      const docPath = files[0]!.path.toLowerCase().endsWith(".json")
        ? files[0]!.path
        : "project.web.json";
      return {
        ok: true,
        activeFilePath: docPath,
        files: [{ path: docPath, content: serializeWebProjectDocument(doc) }],
      };
    } catch (err: unknown) {
      return {
        ok: false,
        errorDe:
          err instanceof Error && err.message.trim().length > 0
            ? `Web-Projekt konnte nicht importiert werden: ${err.message}`
            : "Web-Projekt konnte nicht importiert werden.",
      };
    }
  }

  const deduped: LocalProjectFile[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(f);
    }
  }

  const preferredHtml =
    preferredActivePath !== undefined && /\.html?$/i.test(preferredActivePath)
      ? deduped.find((f) => f.path.toLowerCase() === preferredActivePath.toLowerCase())
      : undefined;
  const existingHtml =
    preferredHtml ??
    deduped.find((f) => f.path.toLowerCase() === "index.html") ??
    deduped.find((f) => /\.html?$/i.test(f.path));
  const entryHtml = existingHtml !== undefined ? existingHtml.path : "index.html";
  const finalWebFiles =
    existingHtml !== undefined
      ? deduped.map((f) => ({
          path: f.path,
          mimeType: webMimeTypeForPath(f.path),
          content: f.content,
        }))
      : [
          {
            path: "index.html",
            mimeType: "text/html;charset=utf-8",
            content: buildWebWrapperHtml(deduped.map((f) => f.path)),
          },
          ...deduped.map((f) => ({
            path: f.path,
            mimeType: webMimeTypeForPath(f.path),
            content: f.content,
          })),
        ];

  try {
    const doc = parseWebProjectDocument(
      JSON.stringify({
        schema: "oide.web.v1",
        entryHtml,
        files: finalWebFiles,
      }),
    );
    return {
      ok: true,
      activeFilePath: "project.web.json",
      files: [{ path: "project.web.json", content: serializeWebProjectDocument(doc) }],
    };
  } catch (err: unknown) {
    return {
      ok: false,
      errorDe:
        err instanceof Error && err.message.trim().length > 0
          ? `Web-Projekt konnte nicht importiert werden: ${err.message}`
          : "Web-Projekt konnte nicht importiert werden.",
    };
  }
}

/**
 * Parses one or more imported files (`.oide-project.json` bundle, single source file,
 * multi-file `.java` selection, or HTML/CSS/JS web files) into a validated workshop import.
 */
export function parseImportedFiles(
  inputs: readonly { readonly filename: string; readonly content: string }[],
  currentModuleKind: ModuleKind,
): ParsedImportResult {
  if (inputs.length === 0) {
    return { ok: false, errorDe: "Keine Datei zum Importieren ausgewählt." };
  }
  if (inputs.length > MAX_IMPORT_BUNDLE_FILES) {
    return {
      ok: false,
      errorDe: `Zu viele Dateien auf einmal ausgewählt (maximal ${MAX_IMPORT_BUNDLE_FILES}).`,
    };
  }

  let totalBytes = 0;
  for (const item of inputs) {
    totalBytes += new TextEncoder().encode(item.content).byteLength;
    if (totalBytes > MAX_IMPORT_FILE_BYTES) {
      return {
        ok: false,
        errorDe: "Die ausgewählten Dateien überschreiten das Größenlimit von 2 MiB.",
      };
    }
  }

  // Single JSON file: check for `.oide-project.json` bundle first.
  if (inputs.length === 1) {
    const first = inputs[0]!;
    const cleanName = sanitizeDownloadFilename(first.filename, "datei.txt");
    if (cleanName.toLowerCase().endsWith(".json")) {
      let parsed: unknown = null;
      let parseOk = false;
      try {
        parsed = JSON.parse(first.content);
        parseOk = true;
      } catch {
        parseOk = false;
      }

      if (cleanName.toLowerCase().endsWith(".oide-project.json")) {
        if (!parseOk || typeof parsed !== "object" || parsed === null) {
          return {
            ok: false,
            errorDe: "Die Projektdatei (.oide-project.json) enthält kein gültiges JSON.",
          };
        }
        const rec = parsed as Record<string, unknown>;
        if (rec["schema"] !== OIDE_PROJECT_BUNDLE_SCHEMA) {
          return {
            ok: false,
            errorDe: "Unbekanntes Projektdatei-Format (erwartet: oide.project.v1).",
          };
        }
        return parseOideProjectBundle(rec);
      }

      if (
        parseOk &&
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>)["schema"] === OIDE_PROJECT_BUNDLE_SCHEMA
      ) {
        return parseOideProjectBundle(parsed as Record<string, unknown>);
      }
    }

    const inferredKind = inferModuleKindFromFilename(cleanName, first.content, currentModuleKind);

    // Raw HTML/CSS/JS imported directly into Web workshop -> wrap into an oide.web.v1 document.
    if (
      inferredKind === "web" &&
      !cleanName.toLowerCase().endsWith(".json")
    ) {
      const packaged = packageWebFilesAsProjectDoc(
        [{ path: cleanName, content: first.content }],
        cleanName,
      );
      if (!packaged.ok) {
        return packaged;
      }
      return {
        ok: true,
        kind: "files",
        moduleKind: "web",
        activeFilePath: packaged.activeFilePath,
        files: packaged.files,
      };
    }

    return {
      ok: true,
      kind: "files",
      moduleKind: inferredKind,
      activeFilePath: cleanName,
      files: [{ path: cleanName, content: first.content }],
    };
  }

  // Multiple files selected at once: support multi-file Java or Web projects.
  const sanitized = inputs.map((item, idx) => ({
    path: sanitizeDownloadFilename(item.filename, `Datei${idx + 1}.txt`),
    content: item.content,
  }));

  const allJava = sanitized.every((f) => f.path.toLowerCase().endsWith(".java"));
  if (allJava) {
    const deduped: LocalProjectFile[] = [];
    const seen = new Set<string>();
    for (const f of sanitized) {
      if (!seen.has(f.path)) {
        seen.add(f.path);
        deduped.push(f);
      }
    }
    const mainFile = deduped.find((f) => f.path === "Main.java") ?? deduped[0]!;
    return {
      ok: true,
      kind: "files",
      moduleKind: "java",
      activeFilePath: mainFile.path,
      files: deduped,
    };
  }

  const allWeb = sanitized.every((f) => /\.(?:html?|css|m?js|svg|json)$/i.test(f.path));
  if (allWeb) {
    const packaged = packageWebFilesAsProjectDoc(sanitized);
    if (!packaged.ok) {
      return packaged;
    }
    return {
      ok: true,
      kind: "files",
      moduleKind: "web",
      activeFilePath: packaged.activeFilePath,
      files: packaged.files,
    };
  }

  return {
    ok: false,
    errorDe:
      "Mehrfach-Import wird für mehrere .java-Dateien, Web-Dateien (HTML/CSS/JS) oder eine .oide-project.json-Projektdatei unterstützt.",
  };
}

/**
 * Triggers an ephemeral browser file download without writing anything to browser storage.
 */
export function triggerBrowserFileDownload(payload: ExportPayload): void {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return;
  }
  const blob = new Blob([payload.content], { type: payload.mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = payload.filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1_000);
}
