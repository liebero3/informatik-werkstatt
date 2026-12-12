/**
 * Pure helpers for the Zone 4 opaque-origin sandbox bootstrap.
 * Kept minimal so the compiled Zone 4 JS bundle stays well below 4 KB.
 */

export interface SandboxFile {
  readonly path: string;
  readonly mimeType: string;
  readonly content: string | ArrayBuffer;
}

export interface SandboxRenderMessage {
  readonly type: "render";
  readonly entryHtml?: string;
  readonly files: readonly SandboxFile[];
}

export function normalizeSandboxPath(rawPath: string): string {
  return rawPath.replace(/^\.?\//, "");
}

/**
 * Strictly resolves the allowed parent origin (`https:` or `http:` only) from
 * `?parentOrigin=` query parameter or fallback `document.referrer`.
 * Returns `null` on missing, malformed, or disallowed protocols (fail-closed).
 */
export function resolveSandboxParentOrigin(
  search: string,
  referrer: string,
): string | null {
  const params = new URLSearchParams(search);
  const candidates = [params.get("parentOrigin"), referrer];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed candidate and try fallback.
    }
  }
  return null;
}

/**
 * Serializes JSON safely for embedding inside `<script>` tags in `srcdoc`,
 * escaping `<` as `\u003c` to prevent premature `</script>` breakout.
 */
export function serializeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function isValidSandboxInitEvent(
  event: { readonly source: unknown; readonly origin: string; readonly data: unknown },
  parentWindow: unknown,
  currentWindow: unknown,
  allowedParentOrigin: string | null,
  expectedNonce: string,
): boolean {
  if (
    !expectedNonce ||
    allowedParentOrigin === null ||
    parentWindow === currentWindow ||
    event.source !== parentWindow ||
    event.origin !== allowedParentOrigin
  ) {
    return false;
  }
  const data = event.data as { type?: unknown; nonce?: unknown } | null;
  return (
    data !== null &&
    typeof data === "object" &&
    data.type === "oide:sandbox:init" &&
    data.nonce === expectedNonce
  );
}

export function isValidSandboxRenderMessage(data: unknown): data is SandboxRenderMessage {
  if (data === null || typeof data !== "object") {
    return false;
  }
  const obj = data as Record<string, unknown>;
  if (obj["type"] !== "render" || !Array.isArray(obj["files"])) {
    return false;
  }
  if (obj["entryHtml"] !== undefined && typeof obj["entryHtml"] !== "string") {
    return false;
  }
  for (const item of obj["files"]) {
    if (item === null || typeof item !== "object") {
      return false;
    }
    const f = item as Record<string, unknown>;
    if (typeof f["path"] !== "string" || f["path"].length === 0) {
      return false;
    }
    if (typeof f["mimeType"] !== "string") {
      return false;
    }
    if (typeof f["content"] !== "string" && !(f["content"] instanceof ArrayBuffer)) {
      return false;
    }
  }
  return true;
}
