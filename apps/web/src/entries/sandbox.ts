/**
 * Zone 4 minimal opaque-origin sandbox bootstrap (<= 4 KB raw total with sandbox.html).
 *
 * Fail-closed Safari-safe MessagePort handshake (CR2-02 §5.2 & K-14):
 * - Fails closed if `nonce` is empty or `allowedParentOrigin` cannot be resolved (`http:`/`https:`).
 * - Sends `{ type: "oide:sandbox:ready", nonce }` strictly to `allowedParentOrigin` (never `"*"`).
 * - Requires `event.source === window.parent && event.origin === allowedParentOrigin && data.nonce === nonce`.
 * - Revokes `blob:` URLs on both `pagehide` (Safari/iPadOS) and `unload`.
 * - Renders into an inner `<iframe srcdoc="...">` WITHOUT a nested `sandbox` attribute.
 * - Forwards bounded console/error events from the inner srcdoc over the MessagePort.
 */

import {
  isValidSandboxInitEvent,
  isValidSandboxRenderMessage,
  normalizeSandboxPath,
  resolveSandboxParentOrigin,
  serializeJsonForScript,
  type SandboxRenderMessage,
} from "./sandbox-helpers.js";

export function buildSandboxConsoleBridgeScript(runId: number): string {
  return `<script>(()=>{let n=0,s=(l,m,f,a,b)=>{++n>100||parent.postMessage({_:1,r:${runId},l,m:(""+m).slice(0,1e3),f,a,b},"*")},v=x=>{try{return typeof x=="string"?x:x instanceof Error?x.stack||x.message:JSON.stringify(x)}catch{return""+x}};for(let l of["log","info","warn","error"]){let o=console[l];console[l]=(...a)=>{s(l,a.map(v).join(" "));o?.(...a)}}onerror=(m,f,a,b,e)=>s("error",e?.stack||m,f,a,b);onunhandledrejection=e=>s("error","Unhandled: "+(e.reason?.message||v(e.reason)))})()</script>`;
}

let urlMap: Record<string, string> = {};
let innerFrame: HTMLIFrameElement | null = null;
let port: MessagePort | null = null;
let runId = 0;

function revokeBlobs(): void {
  for (const u in urlMap) URL.revokeObjectURL(u);
  urlMap = {};
}

function renderFiles(msg: SandboxRenderMessage): void {
  revokeBlobs();
  runId += 1;
  const importMap: Record<string, string> = {};
  let html = "<!doctype html><html><body></body></html>";
  const entry = normalizeSandboxPath(msg.entryHtml ?? "index.html");

  for (const file of msg.files) {
    const p = normalizeSandboxPath(file.path);
    if (p === entry && typeof file.content === "string") {
      html = file.content;
      continue;
    }
    const url = URL.createObjectURL(
      new Blob([file.content], { type: file.mimeType || "text/plain" }),
    );
    urlMap[url] = p;
    if (p.endsWith(".js") || p.endsWith(".mjs")) importMap[`./${p}`] = url;
  }

  port?.postMessage({ type: "console-clear", runId, entryHtml: entry, urlMap });

  for (const u in urlMap) {
    const esc = urlMap[u]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = html.replace(new RegExp(`((?:src|href)=["'])(?:\\./)?${esc}(["'])`, "g"), `$1${u}$2`);
  }

  const inject =
    (Object.keys(importMap).length
      ? `<script type="importmap">${serializeJsonForScript({ imports: importMap })}</script>`
      : "") + buildSandboxConsoleBridgeScript(runId);

  html = html.includes("<head>") ? html.replace("<head>", `<head>${inject}`) : `${inject}${html}`;

  if (!innerFrame) {
    innerFrame = document.createElement("iframe");
    // K-14: Never set a nested `sandbox` attribute on the inner srcdoc iframe.
    innerFrame.setAttribute("title", "Vorschau");
    document.body.replaceChildren(innerFrame);
  }
  innerFrame.srcdoc = html;
}

if (typeof window !== "undefined") {
  const nonce = (new URLSearchParams(location.search).get("nonce") ?? "").trim();
  const allowedOrigin = resolveSandboxParentOrigin(location.search, document.referrer);

  // Fail-closed: require both a non-empty nonce and a validated http(s) parent origin.
  if (nonce && allowedOrigin && parent !== window) {
    addEventListener("message", (e: MessageEvent<unknown>) => {
      if (!port) {
        if (!isValidSandboxInitEvent(e, parent, window, allowedOrigin, nonce)) return;
        const p = e.ports[0];
        if (!p) return;
        port = p;
        port.onmessage = (pe: MessageEvent<unknown>) => {
          if (isValidSandboxRenderMessage(pe.data)) renderFiles(pe.data);
        };
        port.start();
        return;
      }
      const d = e.data as Record<string, unknown> | null;
      if (e.source !== innerFrame?.contentWindow || d?.["_"] !== 1 || d["r"] !== runId) return;
      port.postMessage({
        type: "console",
        runId,
        level: d["l"],
        message: d["m"],
        file: d["f"],
        line: d["a"],
        col: d["b"],
      });
    });

    addEventListener("pagehide", revokeBlobs);
    addEventListener("unload", revokeBlobs);
    parent.postMessage({ type: "oide:sandbox:ready", nonce }, allowedOrigin);
  }
}
