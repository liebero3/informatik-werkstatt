/**
 * Multi-file Diffkurs Web project document (`oide.web.v1`) and fail-closed
 * Zone-4 opaque-origin `MessagePort` handshake helpers.
 * 100% isomorphic: zero DOM mutation, zero `innerHTML`, zero `eval`.
 */

import { isStoredWebProject } from "@oide/contracts";

export const WEB_SCHEMA_VERSION = "oide.web.v1" as const;

export const MAX_WEB_FILES = 32;
export const MAX_WEB_FILE_BYTES = 256 * 1024; // 256 KiB

export interface WebProjectFile {
  readonly path: string;
  readonly mimeType: string;
  readonly content: string;
}

export interface WebProjectMeta {
  readonly title?: string;
  readonly showcaseOptOut?: boolean;
}

export interface WebProjectDocument {
  readonly schema: typeof WEB_SCHEMA_VERSION;
  readonly files: readonly WebProjectFile[];
  readonly entryHtml: string;
  readonly meta?: WebProjectMeta;
}

export interface WebValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface WebValidationResult {
  readonly valid: boolean;
  readonly issues: readonly WebValidationIssue[];
}

export class WebProjectValidationError extends Error {
  readonly issues: readonly WebValidationIssue[];

  constructor(issues: readonly WebValidationIssue[]) {
    super(
      issues.length > 0
        ? `Invalid web project (${issues.length} issue(s)): ${issues[0]!.path}: ${issues[0]!.message}`
        : "Invalid web project.",
    );
    this.name = "WebProjectValidationError";
    this.issues = issues;
  }
}

export interface SandboxInitMessage {
  readonly type: "oide:sandbox:init";
  readonly nonce: string;
}

export interface SandboxReadyMessage {
  readonly type: "oide:sandbox:ready";
  readonly nonce: string;
}

/**
 * Wire format accepted by `apps/web/src/entries/sandbox.ts` (`isValidSandboxRenderMessage`).
 */
export interface SandboxRenderPayload {
  readonly type: "render";
  readonly entryHtml: string;
  readonly files: readonly WebProjectFile[];
}

export interface SandboxHandshakeConfig {
  readonly nonce: string;
  readonly iframeUrl: string;
  readonly parentOrigin: string;
  readonly expectedSandboxOrigin: string | null;
  readonly isValidReadyEvent: (
    event: { readonly source: unknown; readonly origin: string; readonly data: unknown },
    iframeWindow: unknown,
  ) => boolean;
  /**
   * One-shot guard: returns `true` at most once for the first valid ready event,
   * rejecting any subsequent or spoofed ready messages for this handshake instance.
   */
  readonly acceptReadyEvent: (
    event: { readonly source: unknown; readonly origin: string; readonly data: unknown },
    iframeWindow: unknown,
  ) => boolean;
  readonly createInitMessage: () => SandboxInitMessage;
  readonly getInitTargetOrigin: (readyEventOrigin: string) => string;
  readonly createRenderMessage: (doc: WebProjectDocument) => SandboxRenderPayload;
}

const FORBIDDEN_PATH_SEGMENTS = new Set<string>([
  ".",
  "..",
  "__proto__",
  "constructor",
  "prototype",
]);

const utf8Encoder = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function inferMimeTypeFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html;charset=utf-8";
  if (lower.endsWith(".css")) return "text/css;charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript;charset=utf-8";
  if (lower.endsWith(".json")) return "application/json;charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "text/plain;charset=utf-8";
}

/**
 * Strictly validates and normalizes a relative web project file path.
 * Rejects leading `/`, `..`, backslashes, control characters, and prototype keys.
 */
export function normalizeWebFilePath(rawPath: unknown): string | null {
  if (typeof rawPath !== "string") {
    return null;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 180) {
    return null;
  }
  if (trimmed.startsWith("/") || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split("/");
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (seg.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      return null;
    }
    cleanSegments.push(seg);
  }
  return cleanSegments.join("/");
}

/** `limits: false` also reads projects that have become larger than allowed. */
function parseInternal(input: unknown, limits: boolean): {
  readonly doc: WebProjectDocument | null;
  readonly validation: WebValidationResult;
} {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input) as unknown;
    } catch (err) {
      return {
        doc: null,
        validation: {
          valid: false,
          issues: [
            {
              path: "$",
              message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        },
      };
    }
  }

  const issues: WebValidationIssue[] = [];
  if (!isPlainRecord(raw)) {
    issues.push({ path: "$", message: "Web project document must be a JSON object." });
    return { doc: null, validation: { valid: false, issues } };
  }

  if (getOwn(raw, "schema") !== WEB_SCHEMA_VERSION) {
    issues.push({
      path: "$.schema",
      message: `Expected schema '${WEB_SCHEMA_VERSION}', got '${String(getOwn(raw, "schema"))}'.`,
    });
  }

  const rawFiles = getOwn(raw, "files");
  const files: WebProjectFile[] = [];
  const seenPaths = new Set<string>();

  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    issues.push({ path: "$.files", message: "'files' must be a non-empty array." });
  } else {
    if (limits && rawFiles.length > MAX_WEB_FILES) {
      issues.push({
        path: "$.files",
        message: `File count limit exceeded (max ${MAX_WEB_FILES}, got ${rawFiles.length}).`,
      });
    }
    const count = limits ? Math.min(rawFiles.length, MAX_WEB_FILES) : rawFiles.length;
    for (let i = 0; i < count; i += 1) {
      const fRaw = rawFiles[i];
      const fPath = `$.files[${i}]`;
      if (!isPlainRecord(fRaw)) {
        issues.push({ path: fPath, message: "File entry must be an object." });
        continue;
      }
      const normPath = normalizeWebFilePath(getOwn(fRaw, "path"));
      if (normPath === null) {
        issues.push({
          path: `${fPath}.path`,
          message: `Invalid or unsafe file path '${String(getOwn(fRaw, "path"))}'.`,
        });
        continue;
      }
      if (seenPaths.has(normPath)) {
        issues.push({
          path: `${fPath}.path`,
          message: `Duplicate file path '${normPath}'.`,
        });
        continue;
      }
      seenPaths.add(normPath);

      const rawContent = getOwn(fRaw, "content");
      if (typeof rawContent !== "string") {
        issues.push({ path: `${fPath}.content`, message: "File content must be a string." });
        continue;
      }
      const byteLength = limits ? utf8Encoder.encode(rawContent).byteLength : 0;
      if (byteLength > MAX_WEB_FILE_BYTES) {
        issues.push({
          path: `${fPath}.content`,
          message: `File '${normPath}' exceeds maximum size of ${MAX_WEB_FILE_BYTES} bytes (got ${byteLength}).`,
        });
        continue;
      }

      const rawMime = getOwn(fRaw, "mimeType");
      const mimeType =
        typeof rawMime === "string" && rawMime.trim().length > 0 && rawMime.length <= 128
          ? rawMime.trim()
          : inferMimeTypeFromPath(normPath);

      files.push({
        path: normPath,
        mimeType,
        content: rawContent,
      });
    }
  }

  const entryHtml = normalizeWebFilePath(getOwn(raw, "entryHtml"));
  if (entryHtml === null) {
    issues.push({
      path: "$.entryHtml",
      message: `Invalid entryHtml path '${String(getOwn(raw, "entryHtml"))}'.`,
    });
  } else if (seenPaths.size > 0 && !seenPaths.has(entryHtml)) {
    issues.push({
      path: "$.entryHtml",
      message: `entryHtml '${entryHtml}' does not exist in files.`,
    });
  }

  let meta: WebProjectMeta | undefined;
  const rawMeta = getOwn(raw, "meta");
  if (rawMeta !== undefined) {
    if (!isPlainRecord(rawMeta)) {
      issues.push({ path: "$.meta", message: "'meta' must be an object." });
    } else {
      const rawTitle = getOwn(rawMeta, "title");
      const rawOptOut = getOwn(rawMeta, "showcaseOptOut");
      if (rawTitle !== undefined && typeof rawTitle !== "string") {
        issues.push({ path: "$.meta.title", message: "'meta.title' must be a string." });
      }
      if (rawOptOut !== undefined && typeof rawOptOut !== "boolean") {
        issues.push({
          path: "$.meta.showcaseOptOut",
          message: "'meta.showcaseOptOut' must be a boolean.",
        });
      }
      meta = {
        ...(typeof rawTitle === "string" ? { title: rawTitle } : {}),
        ...(typeof rawOptOut === "boolean" ? { showcaseOptOut: rawOptOut } : {}),
      };
    }
  }

  const valid = issues.length === 0;
  return {
    doc:
      valid && entryHtml !== null
        ? {
            schema: WEB_SCHEMA_VERSION,
            files,
            entryHtml,
            ...(meta !== undefined ? { meta } : {}),
          }
        : null,
    validation: { valid, issues },
  };
}

export function validateWebProjectDocument(input: unknown): WebValidationResult {
  return parseInternal(input, true).validation;
}

/**
 * Reads a stored project. The size limits only apply to new content (`validateWebProjectDocument`,
 * editor): work that is already too large still has to open.
 */
export function parseWebProjectDocument(input: unknown): WebProjectDocument {
  const { doc, validation } = parseInternal(input, false);
  if (doc === null || !validation.valid) {
    throw new WebProjectValidationError(validation.issues);
  }
  return doc;
}

export function serializeWebProjectDocument(doc: WebProjectDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** A file of the open workspace. */
export interface WebWorkspaceFile {
  readonly path: string;
  readonly content: string;
  readonly readOnly?: boolean;
}

export interface OpenWebProject {
  /** All files for tabs and preview. `entryHtml` is empty if there is no HTML page. */
  readonly doc: WebProjectDocument;
  /** The page shown until another one is opened. It cannot be deleted. */
  readonly startPage: string;
  /** The project stored in the open file; `null` if every file is stored on its own. */
  readonly stored: WebProjectDocument | null;
  readonly readOnlyPaths: ReadonlySet<string>;
  /** The open file holds a damaged project. It is shown as text and must not be changed. */
  readonly isDamaged: boolean;
}

function toProjectFile({ path, content }: WebWorkspaceFile): WebProjectFile {
  return { path, mimeType: inferMimeTypeFromPath(path), content };
}

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * Builds the project from the workspace. Normally every file is stored on its own. If the open file
 * holds a whole project (`oide.web.v1`), its files can be edited and the other files of the
 * workspace are shown next to them read-only. `source` is the current text of the open file,
 * `openedPage` the HTML page opened last: the preview keeps showing it next to a style sheet or script.
 */
export function openWebProject(
  source: string,
  activeFilePath = "project.web.json",
  workspaceFiles: readonly WebWorkspaceFile[] = [{ path: activeFilePath, content: source }],
  openedPage?: string,
): OpenWebProject {
  const holdsProject = isStoredWebProject(source);
  if (holdsProject) {
    try {
      const stored = parseWebProjectDocument(source);
      const names = new Set(stored.files.map((f) => f.path));
      // A read-only project belongs to the assignment, so the other files are the learner's.
      const isFromAssignment = workspaceFiles.some((f) => f.path === activeFilePath && f.readOnly === true);
      const otherLabel = isFromAssignment ? "Meine Datei" : "Aufgabe";
      const others = workspaceFiles
        .filter((f) => f.path !== activeFilePath)
        .map((f) => (names.has(f.path) ? { ...f, path: `${otherLabel}: ${f.path}` } : f));
      return {
        doc: { ...stored, files: [...stored.files, ...others.map(toProjectFile)] },
        startPage: stored.entryHtml,
        stored,
        readOnlyPaths: new Set(others.map((f) => f.path)),
        isDamaged: false,
      };
    } catch {
      // Shown as text below.
    }
  }
  const files = workspaceFiles.map((f) =>
    f.path === activeFilePath ? { ...f, content: source } : f,
  );
  const pages = files.filter((f) => isHtmlPath(f.path) && !isStoredWebProject(f.content));
  const startPage =
    pages.find((f) => /^index\.html?$/i.test(f.path)) ??
    pages.find((f) => f.readOnly !== true) ??
    pages[0];
  return {
    doc: {
      schema: WEB_SCHEMA_VERSION,
      files: files.map(toProjectFile),
      entryHtml: (pages.find((f) => f.path === openedPage) ?? startPage)?.path ?? "",
    },
    startPage: startPage?.path ?? "",
    stored: null,
    readOnlyPaths: new Set(
      files.filter((f) => f.readOnly === true || isStoredWebProject(f.content)).map((f) => f.path),
    ),
    isDamaged: holdsProject,
  };
}

export function hasWebOptOut(source: string): boolean {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!isPlainRecord(parsed)) {
      return false;
    }
    const meta = getOwn(parsed, "meta");
    return isPlainRecord(meta) && getOwn(meta, "showcaseOptOut") === true;
  } catch {
    return false;
  }
}

export function setWebOptOut(source: string, optOut: boolean): string {
  try {
    const doc = parseWebProjectDocument(source);
    return serializeWebProjectDocument({
      ...doc,
      meta: {
        ...doc.meta,
        showcaseOptOut: optOut,
      },
    });
  } catch {
    return source;
  }
}

/**
 * Generates a cryptographically strong 192-bit hex nonce for Zone-4 handshake binding.
 */
export function generateSandboxNonce(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns the sandbox page on the origin that the server wrote into `ide.html`
 * (`<meta name="oide-sandbox-origin">`). Without it, one host serves IDE and sandbox (dev preview).
 */
export function resolveSandboxUrl(
  doc: Pick<Document, "querySelector"> | undefined = globalThis.document,
): string {
  const meta = doc?.querySelector<HTMLMetaElement>('meta[name="oide-sandbox-origin"]');
  return `${meta?.content ?? ""}/sandbox.html`;
}

/**
 * Builds the Zone-4 sandbox iframe URL with `?nonce=...&parentOrigin=...`.
 * Supports both same-origin paths (e.g. `"/sandbox.html"`) and dedicated Zone-4 origins
 * (e.g. `"https://sandbox.online-ide.luisen-gym.de/sandbox.html"`).
 */
export function buildSandboxIframeUrl(
  sandboxOriginOrPath: string,
  nonce: string,
  parentOrigin: string,
): string {
  const cleanNonce = nonce.trim();
  if (cleanNonce.length === 0) {
    throw new Error("Sandbox nonce must be non-empty.");
  }
  let parsedParent: URL;
  try {
    parsedParent = new URL(parentOrigin);
  } catch {
    throw new Error(`Invalid parentOrigin '${parentOrigin}'.`);
  }
  if (parsedParent.protocol !== "http:" && parsedParent.protocol !== "https:") {
    throw new Error(`Unsupported parentOrigin protocol '${parsedParent.protocol}'.`);
  }

  const base = sandboxOriginOrPath.trim() || "/sandbox.html";
  const resolved = new URL(base, parsedParent.origin);
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(`Unsupported sandbox URL protocol '${resolved.protocol}'.`);
  }
  resolved.searchParams.set("nonce", cleanNonce);
  resolved.searchParams.set("parentOrigin", parsedParent.origin);

  // Preserve relative path form when caller passed a relative path for clean dev/proxy routing
  if (base.startsWith("/")) {
    return `${resolved.pathname}${resolved.search}`;
  }
  return resolved.toString();
}

/**
 * Creates a fail-closed Zone-4 `MessagePort` handshake configuration compatible with
 * `apps/web/src/entries/sandbox.ts` on both opaque-origin (`sandbox="allow-scripts"`,
 * `event.origin === "null"`) and dedicated Zone-4 hostnames.
 */
export function createSandboxHandshakeConfig(
  sandboxOriginOrPath: string,
  parentOrigin: string,
  explicitNonce?: string,
): SandboxHandshakeConfig {
  const nonce = explicitNonce !== undefined ? explicitNonce.trim() : generateSandboxNonce();
  const iframeUrl = buildSandboxIframeUrl(sandboxOriginOrPath, nonce, parentOrigin);

  let expectedSandboxOrigin: string | null = null;
  try {
    const resolved = new URL(sandboxOriginOrPath, parentOrigin);
    expectedSandboxOrigin = resolved.origin;
  } catch {
    expectedSandboxOrigin = null;
  }

  let acceptedReady = false;

  const isValidReadyEvent = (
    event: { readonly source: unknown; readonly origin: string; readonly data: unknown },
    iframeWindow: unknown,
  ): boolean => {
    if (iframeWindow === null || iframeWindow === undefined || event.source !== iframeWindow) {
      return false;
    }
    // `sandbox="allow-scripts"` without `allow-same-origin` always produces opaque origin `"null"`.
    const originOk =
      event.origin === "null" ||
      (expectedSandboxOrigin !== null && event.origin === expectedSandboxOrigin);
    if (!originOk) {
      return false;
    }
    const data = event.data as { type?: unknown; nonce?: unknown } | null;
    return (
      data !== null &&
      typeof data === "object" &&
      data.type === "oide:sandbox:ready" &&
      data.nonce === nonce
    );
  };

  return {
    nonce,
    iframeUrl,
    parentOrigin: new URL(parentOrigin).origin,
    expectedSandboxOrigin,
    isValidReadyEvent,
    acceptReadyEvent(event, iframeWindow): boolean {
      if (acceptedReady || !isValidReadyEvent(event, iframeWindow)) {
        return false;
      }
      acceptedReady = true;
      return true;
    },
    createInitMessage(): SandboxInitMessage {
      return {
        type: "oide:sandbox:init",
        nonce,
      };
    },
    getInitTargetOrigin(readyEventOrigin: string): string {
      // Browsers require `"*"` when posting to an opaque-origin (`"null"`) sandboxed iframe.
      return readyEventOrigin === "null" ? "*" : readyEventOrigin;
    },
    createRenderMessage(doc: WebProjectDocument): SandboxRenderPayload {
      return {
        type: "render",
        entryHtml: doc.entryHtml,
        files: doc.files,
      };
    },
  };
}
