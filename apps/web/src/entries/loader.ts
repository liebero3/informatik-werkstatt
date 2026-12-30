/**
 * `<oide-embed>` — Zero-dependency (~2 KB gzip) Web Component for Zone 3 embeds.
 *
 * Security invariants:
 * - Zero `innerHTML`, zero `eval`, zero third-party dependencies.
 * - Strict `targetOrigin` & `event.source === iframe.contentWindow` validation
 *   implementing `@oide/embed-protocol` v1 (`protocolVersion: 1`).
 * - Lazy-loads iframe via `IntersectionObserver` by default (`lazy !== "false"`).
 */

import { normalizeEmbedBaseUrl } from "./loader-static-helpers.js";

const PROTOCOL_VERSION = 1;
declare const __OIDE_STATIC_MODE__: boolean | undefined;
const ALLOW_STATIC_EMBED =
  typeof __OIDE_STATIC_MODE__ === "undefined" || __OIDE_STATIC_MODE__ === true;
const IS_STATIC_EMBED_BUILD =
  typeof __OIDE_STATIC_MODE__ !== "undefined" && __OIDE_STATIC_MODE__ === true;
const LOADER_SCRIPT_URL =
  IS_STATIC_EMBED_BUILD &&
  typeof document !== "undefined" &&
  document.currentScript instanceof HTMLScriptElement
    ? document.currentScript.src
    : "";
const VALID_MODULES = new Set([
  "java",
  "sql",
  "struktogramm",
  "automata",
  "python",
  "web",
  "blocks",
  "stage",
]);
const VALID_THEMES = new Set(["light", "dark", "hc-light", "hc-dark", "high-contrast"]);

export type EmbedLoaderTheme = "light" | "dark" | "hc-light" | "hc-dark" | "high-contrast";

export function normalizeEmbedModule(raw: string | null | undefined): string {
  const m = (raw ?? "").trim().toLowerCase();
  return VALID_MODULES.has(m) ? m : "python";
}

export function normalizeEmbedTheme(
  raw: string | null | undefined,
): EmbedLoaderTheme | null {
  const t = (raw ?? "").trim().toLowerCase();
  return VALID_THEMES.has(t) ? (t as EmbedLoaderTheme) : null;
}

function toProtocolTheme(theme: EmbedLoaderTheme): "light" | "dark" | "hc-light" | "hc-dark" {
  return theme === "high-contrast" ? "hc-light" : theme;
}

export function normalizeEmbedHeight(raw: string | null | undefined): string {
  if (!raw) return "420px";
  const match = /^(\d{2,4})(?:px)?$/i.exec(raw.trim());
  if (!match) return "420px";
  const px = Math.min(2400, Math.max(120, Number.parseInt(match[1]!, 10)));
  return `${px}px`;
}

export function resolveExpandedEmbedHeight(viewportHeight: number): string {
  const vh =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? Math.round(viewportHeight * 0.85)
      : 680;
  return `${Math.min(2400, Math.max(480, vh))}px`;
}

export function normalizeEmbedOrigin(
  raw: string | null | undefined,
  fallbackOrigin: string,
): string {
  const candidate = (raw ?? "").trim();
  if (candidate.length > 0) {
    try {
      const u = new URL(candidate);
      if (u.protocol === "https:" || u.protocol === "http:") {
        return u.origin;
      }
    } catch {
      // fall through
    }
  }
  return fallbackOrigin;
}

export function defaultFilePathForModule(moduleKind: string): string {
  switch (moduleKind) {
    case "java":
      return "Main.java";
    case "sql":
      return "query.sql";
    case "web":
      return "index.html";
    case "struktogramm":
      return "diagram.json";
    case "automata":
      return "automaton.json";
    case "blocks":
      return "blocks.json";
    default:
      return "main.py";
  }
}

export function encodeInlineCodeState(
  moduleKind: string,
  code: string,
): string {
  const payload = JSON.stringify({
    m: moduleKind,
    f: [{ p: defaultFilePathForModule(moduleKind), c: code }],
  });
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `v1.${b64}`;
}

export interface BuildEmbedUrlOptions {
  readonly origin: string;
  readonly moduleKind: string;
  readonly parentOrigin: string;
  readonly template?: string | null;
  readonly demo?: string | null;
  readonly theme?: string | null;
  readonly inlineCode?: string | null;
  readonly staticMode?: boolean;
}

export function buildEmbedIframeUrl(options: BuildEmbedUrlOptions): string {
  const mod = normalizeEmbedModule(options.moduleKind);
  const isStatic = ALLOW_STATIC_EMBED && (options.staticMode ?? IS_STATIC_EMBED_BUILD);
  const url = isStatic
    ? new URL("embed.html", normalizeEmbedBaseUrl(options.origin, options.origin))
    : new URL(`/e/${mod}`, options.origin);
  if (isStatic) {
    url.searchParams.set("module", mod);
  }
  if (options.parentOrigin) {
    url.searchParams.set("parentOrigin", options.parentOrigin);
  }
  const tpl = options.template?.trim();
  if (tpl) {
    url.searchParams.set("template", tpl);
  }
  if (options.demo) {
    url.searchParams.set("demo", options.demo);
  }
  const theme = normalizeEmbedTheme(options.theme);
  if (theme) {
    url.searchParams.set("theme", theme);
  }
  if (options.inlineCode) {
    url.hash = `s=${encodeInlineCodeState(mod, options.inlineCode)}`;
  }
  return url.toString();
}

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== "undefined"
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

export class OideEmbedElement extends BaseHTMLElement {
  private iframe: HTMLIFrameElement | null = null;
  private observer: IntersectionObserver | null = null;
  private targetOrigin = "";
  private inlineCode: string | null = null;
  private moduleKind = "python";
  private baseH = "420px";
  private onMessageBound: ((ev: MessageEvent<unknown>) => void) | null = null;
  private readonly onDomReady = (): void => this.connectedCallback();

  connectedCallback(): void {
    if (this.iframe !== null) {
      this.attachMessageListener();
      return;
    }
    // A loader running synchronously in <head> sees the element before its children are parsed.
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", this.onDomReady);
      return;
    }

    const lazyAttr = (this.getAttribute("lazy") ?? "true").trim().toLowerCase();
    const isLazy = lazyAttr !== "false" && lazyAttr !== "0";

    if (isLazy && typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              this.observer?.disconnect();
              this.observer = null;
              this.mountIframe();
              break;
            }
          }
        },
        { rootMargin: "120px" },
      );
      this.observer.observe(this);
    } else {
      this.mountIframe();
    }
  }

  disconnectedCallback(): void {
    document.removeEventListener("DOMContentLoaded", this.onDomReady);
    this.observer?.disconnect();
    this.observer = null;
    if (this.onMessageBound !== null) {
      window.removeEventListener("message", this.onMessageBound);
      this.onMessageBound = null;
    }
  }

  private mountIframe(): void {
    if (this.iframe !== null) return;

    this.moduleKind = normalizeEmbedModule(this.getAttribute("module"));
    this.inlineCode = this.querySelector("code")?.textContent ?? null;

    const fallbackOrigin = window.location.origin;
    const rawTarget = this.getAttribute("origin") ?? this.getAttribute("src");
    const embedBase = IS_STATIC_EMBED_BUILD
      ? normalizeEmbedBaseUrl(rawTarget, LOADER_SCRIPT_URL || window.location.href)
      : normalizeEmbedOrigin(rawTarget, fallbackOrigin);
    this.targetOrigin = IS_STATIC_EMBED_BUILD ? new URL(embedBase).origin : embedBase;

    const src = buildEmbedIframeUrl({
      origin: embedBase,
      moduleKind: this.moduleKind,
      parentOrigin: fallbackOrigin,
      template: this.getAttribute("template"),
      demo: this.getAttribute("demo"),
      theme: this.getAttribute("theme"),
      inlineCode: this.inlineCode,
    });

    const iframe = document.createElement("iframe");
    iframe.src = src;
    iframe.title = `Informatik-Werkstatt (${this.moduleKind})`;
    iframe.loading = "lazy";
    iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
    this.baseH = normalizeEmbedHeight(this.getAttribute("height"));
    iframe.style.cssText = `width:100%;height:${this.baseH};border:0;display:block`;

    this.attachMessageListener();

    // Replace fallback <pre><code> children cleanly without innerHTML.
    this.replaceChildren(iframe);
    this.iframe = iframe;
  }

  private attachMessageListener(): void {
    if (this.onMessageBound !== null) return;
    this.onMessageBound = (ev: MessageEvent<unknown>) => {
      if (
        !this.iframe ||
        ev.source !== this.iframe.contentWindow ||
        ev.origin !== this.targetOrigin ||
        typeof ev.data !== "object" ||
        ev.data === null
      ) {
        return;
      }
      const msg = ev.data as Record<string, unknown>;
      const type = typeof msg["type"] === "string" ? msg["type"] : "";
      if (!type.startsWith("oide:")) return;

      if (type === "oide:ready") {
        const theme = normalizeEmbedTheme(this.getAttribute("theme"));
        if (theme) this.setTheme(theme);
        if (this.inlineCode) {
          this.setFiles([
            {
              path: defaultFilePathForModule(this.moduleKind),
              content: this.inlineCode,
            },
          ]);
        }
      } else if (type === "oide:expand") {
        this.iframe.style.height = msg["expanded"]
          ? resolveExpandedEmbedHeight(window.innerHeight)
          : this.baseH;
      } else if (
        type === "oide:resize" &&
        typeof msg["heightPx"] === "number" &&
        Number.isFinite(msg["heightPx"])
      ) {
        const h = Math.min(2400, Math.max(120, Math.round(msg["heightPx"])));
        this.iframe.style.height = `${h}px`;
      } else if (type === "oide:focus-host") {
        if (!this.hasAttribute("tabindex")) this.tabIndex = -1;
        this.focus();
      }

      this.dispatchEvent(new CustomEvent(type, { detail: msg, bubbles: true }));
    };

    window.addEventListener("message", this.onMessageBound);
  }

  private post(message: Record<string, unknown>): void {
    if (!this.iframe?.contentWindow || !this.targetOrigin) return;
    this.iframe.contentWindow.postMessage(message, this.targetOrigin);
  }

  setTheme(theme: EmbedLoaderTheme): void {
    this.post({
      type: "oide:set-theme",
      protocolVersion: PROTOCOL_VERSION,
      theme: toProtocolTheme(theme),
    });
  }

  setFiles(files: ReadonlyArray<{ readonly path: string; readonly content: string }>): void {
    this.post({
      type: "oide:set-files",
      protocolVersion: PROTOCOL_VERSION,
      files,
    });
  }
}

if (typeof customElements !== "undefined" && !customElements.get("oide-embed")) {
  customElements.define("oide-embed", OideEmbedElement);
}
