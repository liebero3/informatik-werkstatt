/**
 * Zone 4 minimal opaque-origin sandbox bootstrap (<= 4 KB raw total with sandbox.html).
 *
 * Fail-closed Safari-safe MessagePort handshake (CR2-02 §5.2 & K-14):
 * - Fails closed if `nonce` is empty or `allowedParentOrigin` cannot be resolved (`http:`/`https:`).
 * - Sends `{ type: "oide:sandbox:ready", nonce }` strictly to `allowedParentOrigin` (never `"*"`).
 * - Requires `event.source === window.parent && event.origin === allowedParentOrigin && data.nonce === nonce`.
 * - Uses `data:` URIs for CSS, JS, ES-module importmaps and assets (zero `blob:null` errors).
 * - Renders into an inner `<iframe srcdoc="...">` WITHOUT a nested `sandbox` attribute.
 * - Forwards the messages of the bridge (`previewBridge` in `@oide/edu-modules`) from the inner
 *   srcdoc over the MessagePort.
 */

import {
  buildSandboxSrcdoc,
  isValidSandboxInitEvent,
  isValidSandboxRenderMessage,
  resolveProjectPath,
  resolveSandboxParentOrigin,
  type SandboxRenderMessage,
} from "./sandbox-helpers.js";

let innerFrame: HTMLIFrameElement | undefined;
let port: MessagePort | undefined;
let runId = 0;
let page = "";

function renderFiles(msg: SandboxRenderMessage): void {
  const { html, entryHtml, urlMap } = buildSandboxSrcdoc(msg, ++runId);
  page = entryHtml;

  port?.postMessage({ type: "console-clear", runId, urlMap });

  if (!innerFrame) {
    innerFrame = document.createElement("iframe");
    // K-14: Never set a nested `sandbox` attribute on the inner srcdoc iframe.
    innerFrame.title = "Vorschau";
    document.body.append(innerFrame);
  }
  innerFrame.srcdoc = html;
}

if (typeof window !== "undefined") {
  const search = location.search;
  const nonce = (new URLSearchParams(search).get("nonce") || "").trim();
  const allowedOrigin = resolveSandboxParentOrigin(search, document.referrer);

  // Fail-closed: require both a non-empty nonce and a validated http(s) parent origin.
  if (nonce && allowedOrigin && parent !== window) {
    onmessage = (e: MessageEvent<unknown>) => {
      if (!port) {
        const p = e.ports[0];
        if (p && isValidSandboxInitEvent(e, parent, window, allowedOrigin, nonce)) {
          // Assigning `onmessage` also starts the port.
          (port = p).onmessage = (pe: MessageEvent<unknown>) => {
            // Heartbeat: answer everything; an endless loop in the preview blocks this thread.
            p.postMessage(0);
            if (isValidSandboxRenderMessage(pe.data)) renderFiles(pe.data);
          };
        }
        return;
      }
      const d = e.data as Record<string, unknown> | null;
      if (
        e.source === innerFrame?.contentWindow &&
        d?.["type"] === "console" &&
        d["runId"] === runId
      ) {
        // The path is only used for addresses, i.e. for links and files that did not load.
        port.postMessage({ ...d, path: resolveProjectPath(d["message"] as string, page) });
      }
    };

    parent.postMessage({ type: "oide:sandbox:ready", nonce }, allowedOrigin);
  }
}
