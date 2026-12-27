/**
 * Dedicated Zone-1 Module Web Worker for Diffkurs Python 3 execution & Time-Travel tracing.
 *
 * Runs `runPython` off the main thread and transfers `@oide/stage` binary packets back.
 * Zero `SharedArrayBuffer`, zero `'unsafe-eval'`, zero DOM dependencies.
 */

import { runPython } from "../python/vm.js";
import {
  collectStagePacketTransferables,
  isDedicatedWorkerGlobalScope,
  WORKER_PROTOCOL_VERSION,
  type DedicatedWorkerScopeLike,
  type PythonExecRequest,
  type PythonExecResponse,
} from "./protocol.js";

/**
 * Pure synchronous handler for Python execution requests.
 * Shared between the Web Worker event loop and Node/Vitest fallback mode.
 */
export function executePythonRequest(req: PythonExecRequest): PythonExecResponse {
  try {
    const result = runPython(req.source, {
      ...(req.trace !== undefined ? { trace: req.trace } : {}),
      ...(req.fileName !== undefined ? { fileName: req.fileName } : {}),
      ...(req.maxSteps !== undefined ? { maxSteps: req.maxSteps } : {}),
      ...(req.stdinLines !== undefined ? { stdinLines: req.stdinLines } : {}),
      ...(req.interactiveInput !== undefined ? { interactiveInput: req.interactiveInput } : {}),
      ...(req.files !== undefined ? { files: req.files } : {}),
    });
    const awaitingInput = result.terminatedReason === "awaiting_input";
    return {
      version: WORKER_PROTOCOL_VERSION,
      kind: "python:run:result",
      requestId: req.requestId,
      result: {
        ...result,
        ...(awaitingInput ? { awaitingInput: true } : {}),
      },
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
  scope.addEventListener("message", (event: MessageEvent<unknown>) => {
    const req = event.data as PythonExecRequest | null;
    if (
      req === null ||
      typeof req !== "object" ||
      req.version !== WORKER_PROTOCOL_VERSION
    ) {
      return;
    }
    const response = executePythonRequest(req);
    if (response.kind === "python:run:result" && response.result.stagePackets.length > 0) {
      const transfer = collectStagePacketTransferables(response.result.stagePackets);
      scope.postMessage(response, transfer);
    } else {
      scope.postMessage(response);
    }
  });
}
