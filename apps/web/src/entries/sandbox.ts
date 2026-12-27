/**
 * Zone 4 minimal opaque-origin sandbox bootstrap (<= 4 KB raw total with sandbox.html).
 *
 * Fail-closed Safari-safe MessagePort handshake (CR2-02 §5.2 & K-14):
 * - Fails closed if `nonce` is empty or `allowedParentOrigin` cannot be resolved (`http:`/`https:`).
 * - Sends `{ type: "oide:sandbox:ready", nonce }` strictly to `allowedParentOrigin` (never `"*"`).
 * - Requires `event.source === window.parent && event.origin === allowedParentOrigin && data.nonce === nonce`.
 * - Inlines CSS/JS and uses `data:` URIs for ES-module importmaps and assets (zero `blob:null` errors).
 * - Renders into an inner `<iframe srcdoc="...">` WITHOUT a nested `sandbox` attribute.
 * - Forwards bounded console/error events and blocked alert/prompt/confirm calls from the inner
 *   srcdoc over the MessagePort.
 */

import {
  buildSandboxSrcdoc,
  isValidSandboxInitEvent,
  isValidSandboxRenderMessage,
  resolveSandboxParentOrigin,
  type SandboxRenderMessage,
} from "./sandbox-helpers.js";

export function buildSandboxConsoleBridgeScript(runId: number): string {
  return `<script>(()=>{let n=0,s=(level,m,file,line,col)=>++n>100||parent.postMessage({type:"console",runId:${runId},level,message:(""+m).slice(0,1e3),file,line,col},"*"),v=x=>{try{return x+""===x?x:x?.stack||JSON.stringify(x)}catch{return""+x}};["log","info","warn","error","alert","prompt","confirm"].map(l=>{let c=l in console?console:self,o=c[l];c[l]=(...a)=>(s(l,a.map(v).join(" ")),o(...a))});onerror=(m,f,a,b,e)=>s("error",e?.stack||m,f,a,b);onunhandledrejection=e=>s("error",v(e.reason))})()</script>`;
}

let innerFrame: HTMLIFrameElement | undefined;
let port: MessagePort | undefined;
let runId = 0;

function renderFiles(msg: SandboxRenderMessage): void {
  const { html, urlMap } = buildSandboxSrcdoc(
    msg,
    buildSandboxConsoleBridgeScript(++runId),
  );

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
        port.postMessage(d);
      }
    };

    parent.postMessage({ type: "oide:sandbox:ready", nonce }, allowedOrigin);
  }
}
