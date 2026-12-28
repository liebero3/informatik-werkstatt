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
  /**
   * Source text of a function that takes the run id and reports what happens in the page.
   * Missing if the IDE was opened before an update: the page is shown, but reports nothing.
   */
  readonly bridge?: string;
  readonly files: readonly SandboxFile[];
}

const isStr = (v: unknown): v is string => typeof v === "string";

export function normalizeSandboxPath(rawPath: string): string {
  return rawPath.replace(/^\.?\//, "");
}

/** Stands for the project folder. The CSP blocks it, so missing files are reported. */
const PROJECT_URL = "https://projekt.invalid/";

/**
 * Path of the project file that `ref` means in the file `from`; `null` for other addresses.
 * Special characters are written as in a URL, for example `a%20b.svg`.
 */
export function resolveProjectPath(ref: string, from: string): string | null {
  try {
    const u = new URL(ref, PROJECT_URL + from);
    return u.href.startsWith(PROJECT_URL) ? u.pathname.slice(1) : null;
  } catch {
    return null;
  }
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
 * Every file becomes a `data:` URL of its own and nothing here adds a line break to the page.
 * This keeps the line numbers in error messages right and lets `defer` work.
 */
export function buildSandboxSrcdoc(
  msg: SandboxRenderMessage,
  runId: number,
): {
  readonly html: string;
  readonly entryHtml: string;
  readonly urlMap: Record<string, string>;
} {
  const entryHtml = normalizeSandboxPath(msg.entryHtml ?? "index.html");
  const imports: Record<string, string> = {};
  const urls = new Map<string | null, string>();
  // Messages show addresses within the project as plain paths.
  const urlMap: Record<string, string> = { [PROJECT_URL]: "" };
  // Without "./", the start of "Aufgabe: app.js" would be a protocol like "https:".
  const pathOf = (path: string) => resolveProjectPath("./" + path, "");
  const addUrl = (path: string, type: string, text: string): string => {
    const u = `data:${type};charset=utf-8,${encodeURIComponent(text).replace(/'/g, "%27")}`;
    urlMap[u] = path;
    return u;
  };
  /**
   * Puts in the files that are named directly after `src=` or `href=`, also by JavaScript.
   * Relative imports do not work in `data:` modules, so they become absolute addresses, which the
   * importmap contains for every existing file.
   */
  const embed = (text: string, from: string): string =>
    text
      .replace(
        /\b((?:from|import\s*\(?)\s*["'`])((?:\.\.?\/)+|\/(?!\/))/g,
        (_, start: string, folder: string) => start + new URL(folder, PROJECT_URL + from).href,
      )
      .replace(
        // Skips the `href` of links, which the bridge handles: in a single tag and within JavaScript.
        // The limit keeps this fast in long scripts.
        /(\b(?:src|(?<!^<a(?:rea)?\s[^]{0,999}|<a(?:rea)?\s[^>]{0,999})href)\s*=\s*)(?:(\\?["'`])(.*?)\2|([^\s"'`>]+))/gi,
        (all, start: string, quote = "", quoted?: string, bare?: string) => {
          const u = urls.get(resolveProjectPath(quoted ?? bare!, entryHtml));
          return u ? start + quote + u + quote : all;
        },
      );

  let page = "";
  const scripts: [path: string, content: string][] = [];
  for (const f of msg.files) {
    const p = normalizeSandboxPath(f.path);
    const c = f.content;
    if (p === entryHtml) page = c;
    else if (/\.m?js$/i.test(p)) scripts.push([p, c]);
    // Links to pages are handled by the bridge.
    else if (!/\.html?$/i.test(p))
      urls.set(pathOf(p), addUrl(p, /\.css$/i.test(p) ? "text/css" : f.mimeType, c));
  }
  // Scripts can name the files collected so far, wherever these are in the list. Therefore all of
  // them are converted before the first one is added.
  for (const [path, u] of scripts.map(([p, c]) => [
    pathOf(p),
    addUrl(p, "text/javascript", `${embed(c, p)}\n//# sourceURL=${p}`),
  ]) as [string, string][]) {
    imports[PROJECT_URL + path] = u;
    urls.set(path, u);
  }

  // Only scripts and tags are changed, not the text of the page.
  const html = page
    .split(/(<script\b[^]*?<\/script)/i)
    .map((part, i) =>
      i % 2
        ? // `crossorigin`: browsers may hide the details of errors in cross-origin scripts.
          embed(part, entryHtml).replace(/^<script\s/i, "$&crossorigin ")
        : part.replace(/<[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/gi, (tag) => embed(tag, entryHtml)),
    )
    .join("");

  const inj =
    `<script type="importmap">${serializeJsonForScript({ imports })}</script>` +
    `<script src="data:text/javascript,${encodeURIComponent(`(${msg.bridge})?.(${runId})`)}"></script>`;
  return {
    // Browsers put scripts before `<html>` into the head. Before the doctype, they would switch the
    // page to quirks mode.
    html: html.replace(/^(\s|<!--[^]*?-->)*(<!doctype[^>]*>)?/i, (start) => start + inj),
    entryHtml,
    urlMap,
  };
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
    [o["bridge"], o["entryHtml"]].every((v) => v == null || isStr(v)) &&
    o["files"].every(
      (f: Record<string, unknown> | null) =>
        !!f?.["path"] && [f["path"], f["mimeType"], f["content"]].every(isStr),
    )
  );
}
