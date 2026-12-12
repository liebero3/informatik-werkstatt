/**
 * Zone 4 minimal opaque-origin sandbox bootstrap (<= 4 KB).
 *
 * Safari-safe MessagePort handshake (CR2-02 §5.2 & K-14):
 * 1. Sends `{ type: "oide:sandbox:ready", nonce }` to parent.
 * 2. Accepts `{ type: "oide:sandbox:init", nonce }` carrying a `MessagePort`,
 *    binds exclusively to that port, and removes the global `message` listener.
 * 3. On `{ type: "render", files }`, revokes prior `blob:` URLs, creates fresh
 *    `blob:` URLs inside this opaque origin, rewrites relative references, and
 *    renders into an inner `<iframe srcdoc="...">` WITHOUT a nested `sandbox` attribute.
 */

interface SandboxFile {
  readonly path: string;
  readonly mimeType: string;
  readonly content: string | ArrayBuffer;
}

interface RenderMessage {
  readonly type: "render";
  readonly entryHtml?: string;
  readonly files: readonly SandboxFile[];
}

const params = new URLSearchParams(window.location.search);
const nonce = params.get("nonce") ?? "";
const parentOrigin = params.get("parentOrigin") || "*";

const blobUrls: string[] = [];
let innerFrame: HTMLIFrameElement | null = null;
let port: MessagePort | null = null;

function revokeBlobs(): void {
  while (blobUrls.length > 0) {
    const url = blobUrls.pop();
    if (url !== undefined) {
      URL.revokeObjectURL(url);
    }
  }
}

function ensureInnerFrame(): HTMLIFrameElement {
  if (innerFrame === null) {
    innerFrame = document.createElement("iframe");
    // K-14: Never set a nested `sandbox` attribute on the inner srcdoc iframe.
    innerFrame.setAttribute("title", "Vorschau");
    document.body.replaceChildren(innerFrame);
  }
  return innerFrame;
}

function renderFiles(msg: RenderMessage): void {
  revokeBlobs();
  const urlByPath = new Map<string, string>();
  let htmlText = "<!doctype html><html><body></body></html>";
  const targetEntry = msg.entryHtml ?? "index.html";

  for (const file of msg.files) {
    const normalized = file.path.replace(/^\.?\//, "");
    if (normalized === targetEntry && typeof file.content === "string") {
      htmlText = file.content;
      continue;
    }
    const blob = new Blob([file.content], { type: file.mimeType || "text/plain" });
    const url = URL.createObjectURL(blob);
    blobUrls.push(url);
    urlByPath.set(normalized, url);
  }

  // Rewrite relative src/href attributes to local opaque-origin blob: URLs.
  let rewritten = htmlText;
  for (const [path, url] of urlByPath) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const attrRe = new RegExp(`((?:src|href)=["'])(?:\\./)?${escaped}(["'])`, "g");
    rewritten = rewritten.replace(attrRe, `$1${url}$2`);
  }

  ensureInnerFrame().srcdoc = rewritten;
}

function onBootstrapMessage(event: MessageEvent<unknown>): void {
  const data = event.data as { type?: unknown; nonce?: unknown } | null;
  if (
    data === null ||
    typeof data !== "object" ||
    data.type !== "oide:sandbox:init" ||
    data.nonce !== nonce
  ) {
    return;
  }
  const incomingPort = event.ports[0];
  if (incomingPort === undefined) {
    return;
  }
  port = incomingPort;
  window.removeEventListener("message", onBootstrapMessage);
  port.onmessage = (portEvent: MessageEvent<unknown>) => {
    const payload = portEvent.data as RenderMessage | null;
    if (payload !== null && typeof payload === "object" && payload.type === "render") {
      renderFiles(payload);
    }
  };
  port.start();
}

window.addEventListener("message", onBootstrapMessage);
window.addEventListener("unload", revokeBlobs);

if (window.parent !== window) {
  window.parent.postMessage({ type: "oide:sandbox:ready", nonce }, parentOrigin);
}
