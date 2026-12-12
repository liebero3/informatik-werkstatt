/**
 * Zone 4 minimal opaque-origin sandbox bootstrap (<= 4 KB).
 *
 * Fail-closed Safari-safe MessagePort handshake (CR2-02 §5.2 & K-14):
 * - Fails closed if `nonce` is empty or `allowedParentOrigin` cannot be resolved (`http:`/`https:`).
 * - Sends `{ type: "oide:sandbox:ready", nonce }` strictly to `allowedParentOrigin` (never `"*"`).
 * - Requires `event.source === window.parent && event.origin === allowedParentOrigin && data.nonce === nonce`.
 * - Revokes `blob:` URLs on both `pagehide` (Safari/iPadOS) and `unload`.
 * - Renders into an inner `<iframe srcdoc="...">` WITHOUT a nested `sandbox` attribute.
 */

import {
  isValidSandboxInitEvent,
  isValidSandboxRenderMessage,
  normalizeSandboxPath,
  resolveSandboxParentOrigin,
  serializeJsonForScript,
  type SandboxRenderMessage,
} from "./sandbox-helpers.js";

const params = new URLSearchParams(window.location.search);
const nonce = (params.get("nonce") ?? "").trim();
const allowedParentOrigin = resolveSandboxParentOrigin(
  window.location.search,
  document.referrer,
);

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

function renderFiles(msg: SandboxRenderMessage): void {
  revokeBlobs();
  const urlByPath = new Map<string, string>();
  const importMap: Record<string, string> = {};
  let htmlText = "<!doctype html><html><body></body></html>";
  const targetEntry = normalizeSandboxPath(msg.entryHtml ?? "index.html");

  for (const file of msg.files) {
    const normalized = normalizeSandboxPath(file.path);
    if (normalized === targetEntry && typeof file.content === "string") {
      htmlText = file.content;
      continue;
    }
    const blob = new Blob([file.content], { type: file.mimeType || "text/plain" });
    const url = URL.createObjectURL(blob);
    blobUrls.push(url);
    urlByPath.set(normalized, url);
    if (normalized.endsWith(".js") || normalized.endsWith(".mjs")) {
      importMap[`./${normalized}`] = url;
    }
  }

  let rewritten = htmlText;
  for (const [path, url] of urlByPath) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const attrRe = new RegExp(`((?:src|href)=["'])(?:\\./)?${escaped}(["'])`, "g");
    rewritten = rewritten.replace(attrRe, `$1${url}$2`);
  }

  if (Object.keys(importMap).length > 0) {
    const mapTag = `<script type="importmap">${serializeJsonForScript({ imports: importMap })}</script>`;
    rewritten = rewritten.includes("<head>")
      ? rewritten.replace("<head>", `<head>${mapTag}`)
      : `${mapTag}${rewritten}`;
  }

  ensureInnerFrame().srcdoc = rewritten;
}

// Fail-closed: require both a non-empty nonce and a validated http(s) parent origin.
if (nonce.length > 0 && allowedParentOrigin !== null && window.parent !== window) {
  const onBootstrapMessage = (event: MessageEvent<unknown>): void => {
    if (
      !isValidSandboxInitEvent(
        event,
        window.parent,
        window,
        allowedParentOrigin,
        nonce,
      )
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
      if (isValidSandboxRenderMessage(portEvent.data)) {
        renderFiles(portEvent.data);
      }
    };
    port.start();
  };

  window.addEventListener("message", onBootstrapMessage);
  window.addEventListener("pagehide", revokeBlobs);
  window.addEventListener("unload", revokeBlobs);
  window.parent.postMessage({ type: "oide:sandbox:ready", nonce }, allowedParentOrigin);
}
