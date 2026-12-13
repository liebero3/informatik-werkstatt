/**
 * Pure helpers for the Zone 4 opaque-origin sandbox bootstrap.
 * Kept minimal so the compiled Zone 4 JS bundle stays well below 4 KB.
 */

export interface SandboxFile {
  readonly path: string;
  readonly mimeType: string;
  readonly content: string;
}

export interface SandboxRenderMessage {
  readonly type: "render";
  readonly entryHtml?: string;
  readonly files: readonly SandboxFile[];
}

const isStr = (v: unknown): v is string => typeof v === "string";

export function normalizeSandboxPath(rawPath: string): string {
  return rawPath.replace(/^\.?\//, "");
}

/**
 * Strictly resolves the allowed parent origin (`https:` or `http:` only) from
 * `?parentOrigin=` query parameter or fallback `document.referrer`.
 * Returns `null` on missing, malformed, or disallowed protocols (fail-closed).
 */
export function resolveSandboxParentOrigin(search: string, referrer: string): string | null {
  for (const c of [new URLSearchParams(search).get("parentOrigin"), referrer]) {
    try {
      const u = new URL(c!);
      if (/^https?:$/.test(u.protocol)) return u.origin;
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

/**
 * Compiles a virtual multi-file web project into a self-contained `srcdoc` HTML string
 * without `blob:` URLs (which fail with `blob:null/...` inside opaque-origin sandbox iframes).
 */
export function buildSandboxSrcdoc(
  msg: SandboxRenderMessage,
  bridge: string,
): {
  readonly html: string;
  readonly entryHtml: string;
  readonly urlMap: Record<string, string>;
} {
  const entryHtml = normalizeSandboxPath(msg.entryHtml ?? "index.html");
  const imp: Record<string, string> = {};
  const urlMap: Record<string, string> = {};
  const re = (s: string) => new RegExp(s, "gi");
  const escTag = (s: string) => s.replace(re("</(style|script)"), "<\\/$1");
  let hasImp = 0;
  let html = "";
  for (const f of msg.files) {
    if (normalizeSandboxPath(f.path) === entryHtml) html = f.content;
  }

  for (const f of msg.files) {
    const p = normalizeSandboxPath(f.path);
    if (p === entryHtml) continue;
    const c = f.content;
    const sp = p.replace(/["<>]/g, "");
    const q = `["'](?:\\./)?${p.replace(/\W/g, "\\$&")}["']`;

    if (/\.css$/i.test(p)) {
      html = html.replace(re(`<link[^>]+href=${q}[^>]*>`), (t) =>
        /stylesheet/i.test(t) ? `<style data-oide-file="${sp}">${escTag(c)}</style>` : t,
      );
    } else {
      const isJs = /\.m?js$/i.test(p);
      const u = `data:${isJs ? "text/javascript" : f.mimeType.replace(/;.*/, "")};charset=utf-8,${encodeURIComponent(c)}`;
      urlMap[u] = p;
      if (isJs) {
        hasImp = 1;
        imp[`./${p}`] = u;
        html = html.replace(
          re(`<script([^>]*\\s)src=${q}([^>]*)>[^<]*<\\/script>`),
          (_, a: string, b: string) => `<script${a}${b}>${escTag(c)}\n//# sourceURL=${sp}</script>`,
        );
      } else {
        html = html.replace(re(`((src|href)=)${q}`), (_, a: string) => `${a}"${u}"`);
      }
    }
  }

  const inj =
    (hasImp ? `<script type="importmap">${serializeJsonForScript({ imports: imp })}</script>` : "") +
    bridge;
  const next = html.replace(/<head(\s[^>]*)?>/i, (m) => m + inj);
  return { html: next === html ? inj + html : next, entryHtml, urlMap };
}

export function isValidSandboxInitEvent(
  e: { readonly source: unknown; readonly origin: string; readonly data: unknown },
  parentWin: unknown,
  curWin: unknown,
  allowedOrigin: string | null,
  nonce: string,
): boolean {
  const d = e.data as Record<string, unknown> | null;
  return (
    !!nonce &&
    !!allowedOrigin &&
    parentWin !== curWin &&
    e.source === parentWin &&
    e.origin === allowedOrigin &&
    d?.["type"] === "oide:sandbox:init" &&
    d?.["nonce"] === nonce
  );
}

export function isValidSandboxRenderMessage(data: unknown): data is SandboxRenderMessage {
  const o = data as Record<string, unknown> | null;
  return (
    o?.["type"] === "render" &&
    Array.isArray(o["files"]) &&
    (o["entryHtml"] == null || isStr(o["entryHtml"])) &&
    o["files"].every(
      (f: Record<string, unknown> | null) =>
        !!f?.["path"] && [f["path"], f["mimeType"], f["content"]].every(isStr),
    )
  );
}
