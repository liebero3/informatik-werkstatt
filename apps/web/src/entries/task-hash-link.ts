/**
 * Stateless `#s=v1.<base64url>` task & starter-template link encoding/decoding.
 *
 * Strictly backwards-compatible with Zone-3 `<oide-embed>` (`embed-helpers.ts` / `loader.ts`):
 * - Uses the same `m` (moduleKind) and `f` (`[{ p, c }]`) wire keys so any `#s=v1...` link
 *   works across both Zone-1 IDE (static & server free workshops) and Zone-3 embeds.
 * - Extends v1 with optional `t` (title), `i` (instructionsMarkdown), `d` (seedSql), and
 *   `a` (activeFilePath), and combines seamlessly with `?focus=1`.
 * - Strictly 0 bytes local browser storage.
 */

import type { ModuleKind } from "@oide/contracts";
import { isWorkshopModuleKind } from "./ide-router.js";
import {
  isValidLocalProjectPath,
  packageWebFilesAsProjectDoc,
} from "./local-file-exchange.js";
import type { LocalProjectFile } from "./shareable-files.js";
import { normalizeStaticBasePath } from "./static-mode.js";

export const MAX_TASK_HASH_B64_LENGTH = 64_000;
export const MAX_TASK_HASH_FILES = 32;

export interface ServerlessTaskPayload {
  readonly moduleKind: ModuleKind;
  readonly title?: string;
  readonly instructionsMarkdown?: string;
  readonly seedSql?: string;
  readonly activeFilePath?: string;
  readonly files: readonly LocalProjectFile[];
}

export interface EncodedServerlessTaskResult {
  readonly ok: true;
  /** Encoded token `v1.<base64url>` (without leading `#s=`). */
  readonly token: string;
  /** Complete fragment string `#s=v1.<base64url>`. */
  readonly hash: string;
}

export type EncodeServerlessTaskOutcome =
  | EncodedServerlessTaskResult
  | { readonly ok: false; readonly errorDe: string };

function encodeUtf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64UrlToUtf8(b64url: string): string | null {
  try {
    const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const bin = atob(`${b64}${pad}`);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Encodes a workshop task/starter template into `#s=v1.<base64url>`.
 */
export function encodeServerlessTaskHash(
  payload: ServerlessTaskPayload,
): EncodeServerlessTaskOutcome {
  if (!isWorkshopModuleKind(payload.moduleKind)) {
    return { ok: false, errorDe: "Unbekannte Werkstatt-Art für Aufgaben-Link." };
  }
  const validFiles = payload.files.filter((f) => isValidLocalProjectPath(f.path));
  if (validFiles.length === 0) {
    return { ok: false, errorDe: "Mindestens eine gültige Datei ist erforderlich." };
  }
  if (validFiles.length > MAX_TASK_HASH_FILES) {
    return {
      ok: false,
      errorDe: `Zu viele Dateien für einen Aufgaben-Link (maximal ${MAX_TASK_HASH_FILES}). Nutze stattdessen den Projekt-Export (.oide-project.json).`,
    };
  }

  const wire: Record<string, unknown> = {
    m: payload.moduleKind,
    f: validFiles.map((f) => ({ p: f.path, c: f.content })),
  };
  if (payload.title !== undefined && payload.title.trim().length > 0) {
    wire["t"] = payload.title.trim().slice(0, 160);
  }
  if (payload.instructionsMarkdown !== undefined && payload.instructionsMarkdown.trim().length > 0) {
    wire["i"] = payload.instructionsMarkdown.slice(0, 16_000);
  }
  if (payload.seedSql !== undefined && payload.seedSql.trim().length > 0) {
    wire["d"] = payload.seedSql.slice(0, 32_000);
  }
  if (
    payload.activeFilePath !== undefined &&
    validFiles.some((f) => f.path === payload.activeFilePath)
  ) {
    wire["a"] = payload.activeFilePath;
  }

  const b64url = encodeUtf8ToBase64Url(JSON.stringify(wire));
  if (b64url.length > MAX_TASK_HASH_B64_LENGTH) {
    return {
      ok: false,
      errorDe:
        "Das Projekt ist zu groß für einen URL-Link (#s=v1…). Exportiere es stattdessen als .oide-project.json-Datei.",
    };
  }

  const token = `v1.${b64url}`;
  return {
    ok: true,
    token,
    hash: `#s=${token}`,
  };
}

/**
 * Extracts the `s=v1.<base64url>` parameter from a URL hash (supporting plain `#s=v1...`
 * as well as combined `#/werkstatt/java?s=v1...` or `#route=...&s=v1...` fragments).
 */
function extractEncodedStateParam(hash: string): string | null {
  const cleaned = hash.startsWith("#") ? hash.slice(1) : hash;
  if (cleaned.length === 0) {
    return null;
  }
  // Support `#/werkstatt/java?s=v1...`
  if (cleaned.startsWith("/")) {
    const qIdx = cleaned.indexOf("?");
    if (qIdx < 0) {
      return null;
    }
    return new URLSearchParams(cleaned.slice(qIdx + 1)).get("s");
  }
  return new URLSearchParams(cleaned).get("s");
}

/**
 * Decodes `#s=v1.<base64url>` into a validated `ServerlessTaskPayload`.
 * Returns `null` when absent, malformed, or outside strict security/size bounds.
 */
export function decodeServerlessTaskHash(hash: string): ServerlessTaskPayload | null {
  const encoded = extractEncodedStateParam(hash);
  if (encoded === null || !encoded.startsWith("v1.")) {
    return null;
  }
  const b64url = encoded.slice(3);
  if (b64url.length === 0 || b64url.length > MAX_TASK_HASH_B64_LENGTH) {
    return null;
  }

  const decodedText = decodeBase64UrlToUtf8(b64url);
  if (decodedText === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const rawModule = typeof obj["m"] === "string" ? obj["m"].trim().toLowerCase() : "";
  if (!isWorkshopModuleKind(rawModule)) {
    return null;
  }
  const moduleKind: ModuleKind = rawModule;

  const rawFiles = obj["f"];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0 || rawFiles.length > MAX_TASK_HASH_FILES) {
    return null;
  }

  const files: LocalProjectFile[] = [];
  const seen = new Set<string>();
  for (const item of rawFiles) {
    if (typeof item !== "object" || item === null) {
      return null;
    }
    const entry = item as Record<string, unknown>;
    const path = typeof entry["p"] === "string" ? entry["p"].trim() : "";
    const content = entry["c"];
    if (!isValidLocalProjectPath(path) || typeof content !== "string") {
      return null;
    }
    if (!seen.has(path)) {
      seen.add(path);
      files.push({ path, content });
    }
  }

  if (files.length === 0) {
    return null;
  }

  const title =
    typeof obj["t"] === "string" && obj["t"].trim().length > 0
      ? obj["t"].trim().slice(0, 160)
      : undefined;
  const instructionsMarkdown =
    typeof obj["i"] === "string" && obj["i"].trim().length > 0
      ? obj["i"].slice(0, 16_000)
      : undefined;
  const seedSql =
    typeof obj["d"] === "string" && obj["d"].trim().length > 0
      ? obj["d"].slice(0, 32_000)
      : undefined;
  const rawActive = typeof obj["a"] === "string" ? obj["a"].trim() : "";
  let activeFilePath = rawActive.length > 0 && seen.has(rawActive) ? rawActive : files[0]!.path;
  let normalizedFiles: readonly LocalProjectFile[] = files;

  if (moduleKind === "web") {
    const packaged = packageWebFilesAsProjectDoc(files, activeFilePath);
    if (!packaged.ok) {
      return null;
    }
    normalizedFiles = packaged.files;
    activeFilePath = packaged.activeFilePath;
  }

  return {
    moduleKind,
    ...(title !== undefined ? { title } : {}),
    ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
    ...(seedSql !== undefined ? { seedSql } : {}),
    activeFilePath,
    files: normalizedFiles,
  };
}

export interface BuildServerlessTaskUrlOptions {
  readonly baseHref: string;
  readonly payload: ServerlessTaskPayload;
  readonly focus?: boolean;
  readonly staticMode?: boolean;
  /**
   * Configured static deployment base path (`"./"`, `"/"`, or `"/repo/"`).
   * Ensures shared links in Static Mode target the real static entry path (HTTP 200)
   * rather than virtual SPA `/app/werkstatt/...` routes.
   */
  readonly staticBasePath?: string;
  /**
   * Optional `document.baseURI` (used for `"./"` builds after `404.html` deep-links
   * with `<base href="/" />`) to recover the real static entry URL.
   */
  readonly documentBaseUri?: string;
}

export type BuildServerlessTaskUrlOutcome =
  | { readonly ok: true; readonly url: string; readonly hash: string }
  | { readonly ok: false; readonly errorDe: string };

const VIRTUAL_APP_PATH_RE = /(?:^|\/)app(?:\/|$)/i;

function resolveStaticTaskEntryPathname(
  url: URL,
  staticBasePath?: string,
  documentBaseUri?: string,
): string {
  const normalizedBase =
    staticBasePath !== undefined && staticBasePath.trim().length > 0
      ? normalizeStaticBasePath(staticBasePath)
      : undefined;

  // Absolute static base (`"/"` or `"/repo/"`): always target the real static entry,
  // preserving an explicit `index.html`/`ide.html` file only if already under that base.
  if (normalizedBase !== undefined && normalizedBase.startsWith("/")) {
    if (
      url.pathname === `${normalizedBase}index.html` ||
      url.pathname === `${normalizedBase}ide.html`
    ) {
      return url.pathname;
    }
    return normalizedBase;
  }

  // Relative `"./"` base (or omitted): prefer `document.baseURI` when present (e.g. after
  // `404.html` deep-link with `<base href="/" />`) so virtual `/app/...` routes map back
  // to the real static directory or `index.html`.
  if (documentBaseUri !== undefined && documentBaseUri.trim().length > 0) {
    try {
      const docUrl = new URL(documentBaseUri);
      if (
        (docUrl.protocol === "http:" || docUrl.protocol === "https:") &&
        docUrl.origin === url.origin &&
        !VIRTUAL_APP_PATH_RE.test(docUrl.pathname)
      ) {
        return docUrl.pathname;
      }
    } catch {
      // Fall through to pathname normalization below.
    }
  }

  if (VIRTUAL_APP_PATH_RE.test(url.pathname)) {
    const stripped = url.pathname.replace(/\/app(?:\/.*)?$/i, "");
    return stripped.length > 0 ? `${stripped.replace(/\/+$/, "")}/` : "/";
  }

  return url.pathname;
}

/**
 * Builds a complete shareable URL for a serverless task template (`#s=v1...`),
 * optionally combined with Themen-Fokus (`?focus=1`).
 */
export function buildServerlessTaskUrl(
  options: BuildServerlessTaskUrlOptions,
): BuildServerlessTaskUrlOutcome {
  const encoded = encodeServerlessTaskHash(options.payload);
  if (!encoded.ok) {
    return encoded;
  }

  let url: URL;
  try {
    url = new URL(options.baseHref);
  } catch {
    return { ok: false, errorDe: "Basis-Adresse konnte nicht ermittelt werden." };
  }

  if (options.staticMode === true) {
    url.pathname = resolveStaticTaskEntryPathname(
      url,
      options.staticBasePath,
      options.documentBaseUri,
    );
  } else {
    url.pathname = `/app/werkstatt/${options.payload.moduleKind}`;
  }

  url.search = "";
  if (options.focus === true) {
    url.searchParams.set("focus", "1");
  }
  url.hash = encoded.hash;

  return {
    ok: true,
    url: url.toString(),
    hash: encoded.hash,
  };
}
