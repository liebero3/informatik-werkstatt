/**
 * Dedicated Zone-1 Module Web Worker for `JavaLanguageService` (diagnostics, quick-fixes, inlay hints).
 *
 * Keeps a warm `JavaLanguageService` instance off the main thread so typing in
 * `JavaWorkspaceView` never stalls the UI thread.
 */

import { JavaLanguageService } from "@oide/java-engine/lsp";
import {
  isDedicatedWorkerGlobalScope,
  WORKER_PROTOCOL_VERSION,
  type DedicatedWorkerScopeLike,
  type JavaLspRequest,
  type JavaLspResponse,
} from "./protocol.js";

/**
 * Pure synchronous handler for Java LSP requests against a persistent `JavaLanguageService`.
 * Shared between the Web Worker event loop and Node/Vitest fallback mode.
 */
export function executeJavaLspRequest(
  service: JavaLanguageService,
  req: JavaLspRequest,
): JavaLspResponse {
  try {
    const lspOptions =
      req.extraFiles !== undefined && req.extraFiles.length > 0
        ? { extraFiles: req.extraFiles, compilationMode: "standard" as const }
        : undefined;

    if (req.kind === "java-lsp:analyze") {
      const diagnostics = service.getDiagnostics(req.uri, req.source, lspOptions);
      const quickFixes =
        diagnostics.length > 0
          ? service
              .getQuickFixes(req.uri, req.source, diagnostics, lspOptions)
              .filter((fix) => req.examMode !== true || fix.examAllowed)
          : [];
      const inlayHintsCount = service.getInlayHints(req.uri, req.source, lspOptions).length;
      return {
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:analyze:result",
        requestId: req.requestId,
        result: {
          uri: req.uri,
          source: req.source,
          diagnostics,
          quickFixes,
          inlayHintsCount,
        },
      };
    }

    if (req.kind === "java-lsp:complete") {
      const items = service.getCompletions(req.uri, req.source, req.offset, lspOptions);
      return {
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:complete:result",
        requestId: req.requestId,
        items,
      };
    }

    if (req.kind === "java-lsp:hover") {
      const hover = service.getHover(req.uri, req.source, req.offset, lspOptions);
      return {
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:hover:result",
        requestId: req.requestId,
        hover,
      };
    }

    if (req.kind === "java-lsp:signature-help") {
      const signatureHelp = service.getSignatureHelp(req.uri, req.source, req.offset, lspOptions);
      return {
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:signature-help:result",
        requestId: req.requestId,
        signatureHelp,
      };
    }

    const freshDiags = service.getDiagnostics(req.uri, req.source, lspOptions);
    const freshFixes = service.getQuickFixes(req.uri, req.source, freshDiags, lspOptions);
    const validated =
      freshFixes.find(
        (f) => f.id === req.fixId && (req.examMode !== true || f.examAllowed),
      ) ?? null;

    return {
      version: WORKER_PROTOCOL_VERSION,
      kind: "java-lsp:validate-quick-fix:result",
      requestId: req.requestId,
      fix: validated,
    };
  } catch (err: unknown) {
    return {
      version: WORKER_PROTOCOL_VERSION,
      kind: "error",
      requestId: req.requestId,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

if (isDedicatedWorkerGlobalScope()) {
  const scope = globalThis as unknown as DedicatedWorkerScopeLike;
  const service = new JavaLanguageService();
  scope.addEventListener("message", (event: MessageEvent<unknown>) => {
    const req = event.data as JavaLspRequest | null;
    if (
      req === null ||
      typeof req !== "object" ||
      req.version !== WORKER_PROTOCOL_VERSION
    ) {
      return;
    }
    const response = executeJavaLspRequest(service, req);
    scope.postMessage(response);
  });
}
