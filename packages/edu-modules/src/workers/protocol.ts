/**
 * Versioned message protocol for Zone-1 Module Web Workers (`@oide/edu-modules`).
 *
 * All messages carry a monotonic `requestId` so stale or cancelled responses are
 * strictly ignored. Strictly zero `SharedArrayBuffer`, zero `eval`, 100% structured-cloneable.
 */

import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type { SourceLocation } from "@oide/java-engine/bytecode";
import type { CompilationUnitMode, Diagnostic, QuickFix } from "@oide/java-engine/contracts";
import type { JavaExecutionExitStatus } from "@oide/java-engine/compiler";
import type {
  CompletionItem,
  HoverResult,
  SignatureHelpResult,
} from "@oide/java-engine/lsp";
import type { JUnitRunReport } from "@oide/java-engine/stdlib";
import type { VmTrap } from "@oide/java-engine/vm";
import type { ErSchemaModel } from "@oide/sql-engine/schema";
import type { PythonRunResult } from "../python/vm.js";

export const WORKER_PROTOCOL_VERSION = 1 as const;

/** Delay (ms) before switching "Ausführen" to "Stopp" so fast runs never flicker. */
export const RUNNING_UI_DELAY_MS = 150 as const;

/** Formats elapsed execution milliseconds in calm German notation (e.g. `2,4 s`). */
export function formatElapsedDe(elapsedMs: number): string {
  const tenths = Math.round(Math.max(0, elapsedMs) / 100);
  const seconds = tenths / 10;
  return `${seconds.toFixed(1).replace(".", ",")} s`;
}

export interface WorkerMessageBase {
  readonly version: typeof WORKER_PROTOCOL_VERSION;
  readonly requestId: number;
}

/** Structured-cloneable source file entry for multi-file Java compilation & LSP. */
export interface WorkerSourceFile {
  readonly uri: string;
  readonly source: string;
}

// --- Java Execution Worker Protocol ---

/** Limits of a run started with "Ausführen"; the server grader has its own, lower limits. */
export interface JavaRunLimits {
  readonly timeLimitMs?: number;
  /** Most bytecode instructions; default: no limit besides the time. */
  readonly stepBudget?: number;
}

const DEFAULT_JAVA_TIME_LIMIT_MS = 10_000;

/** The limits of a run, with the defaults for missing and impossible values. */
export function resolveJavaRunLimits(limits: JavaRunLimits = {}): Required<JavaRunLimits> {
  const valid = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    timeLimitMs: valid(limits.timeLimitMs, DEFAULT_JAVA_TIME_LIMIT_MS),
    stepBudget: valid(limits.stepBudget, Number.MAX_SAFE_INTEGER),
  };
}

/** Structured-cloneable SQL database configuration for NRW Q1/Q2 Java + SQL runs. */
export interface JavaDatabaseConfig {
  readonly schemaSql?: string;
  readonly seedSql: string;
  readonly readOnly?: boolean;
  /**
   * Opaque workspace/activation scope key so switching between two workspaces
   * with identical `seedSql` (or toggling „Java + SQL“ off/on) always starts
   * with a clean, unmutated worker SQLite session.
   */
  readonly sessionId?: string;
}

export interface JavaDatabaseTableSnapshot {
  readonly name: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly totalRowCount: number;
  readonly truncated: boolean;
}

export interface JavaDbStatementLogEntry {
  readonly sql: string;
  readonly ok: boolean;
  readonly rowCount?: number;
  readonly errorMessage?: string;
}

export interface JavaDatabaseSnapshot {
  readonly schema: ErSchemaModel;
  readonly tables: readonly JavaDatabaseTableSnapshot[];
  readonly mutated: boolean;
  readonly seedError?: string;
}

export interface JavaDbQueryResult {
  readonly ok: boolean;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly changes?: number;
  readonly dml?: boolean;
  readonly error?: string;
  readonly errorLine?: number;
  readonly snapshot: JavaDatabaseSnapshot;
}

export interface JavaExecRunRequest extends WorkerMessageBase, JavaRunLimits {
  readonly kind: "java:run";
  readonly source: string;
  readonly uri?: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly compilationMode?: CompilationUnitMode;
  readonly stdinLines?: readonly string[];
  readonly interactiveInput?: boolean;
  /**
   * `true` when continuing a paused `awaiting_input` run by replaying from `main()`
   * with additional stdin lines. Restores the worker's pre-run SQLite checkpoint so
   * DML statements before `nextLine()` are never executed twice.
   */
  readonly stdinReplay?: boolean;
  readonly database?: JavaDatabaseConfig;
}

export interface JavaExecJUnitRequest extends WorkerMessageBase {
  readonly kind: "java:junit";
  readonly source: string;
  readonly uri?: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly compilationMode?: CompilationUnitMode;
  readonly database?: JavaDatabaseConfig;
}

export interface JavaExecDbInspectRequest extends WorkerMessageBase {
  readonly kind: "java:db:inspect";
  readonly database: JavaDatabaseConfig;
}

export interface JavaExecDbQueryRequest extends WorkerMessageBase {
  readonly kind: "java:db:query";
  readonly database: JavaDatabaseConfig;
  readonly sql: string;
  readonly maxRows?: number;
}

export interface JavaExecDbResetRequest extends WorkerMessageBase {
  readonly kind: "java:db:reset";
  readonly database: JavaDatabaseConfig;
}

export type JavaExecSyncRequest = JavaExecRunRequest | JavaExecJUnitRequest;

export type JavaExecRequest =
  | JavaExecRunRequest
  | JavaExecJUnitRequest
  | JavaExecDbInspectRequest
  | JavaExecDbQueryRequest
  | JavaExecDbResetRequest;

export interface JavaExecRunPayload {
  readonly compiled: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitStatus: JavaExecutionExitStatus;
  readonly awaitingInput?: boolean;
  readonly inputPrompt?: string;
  readonly trap?: VmTrap;
  /** Line of the learner's code that caused `trap`. */
  readonly trapLocation?: SourceLocation;
  readonly stepsExecuted: number;
  readonly stagePackets: readonly CommandBatchPacket[];
  readonly hasStageOutput: boolean;
  readonly databaseSnapshot?: JavaDatabaseSnapshot;
  readonly databaseStatements?: readonly JavaDbStatementLogEntry[];
}

export interface JavaExecRunResponse extends WorkerMessageBase {
  readonly kind: "java:run:result";
  readonly result: JavaExecRunPayload;
}

export interface JavaExecJUnitResponse extends WorkerMessageBase {
  readonly kind: "java:junit:result";
  readonly report: JUnitRunReport;
}

export interface JavaExecDbSnapshotResponse extends WorkerMessageBase {
  readonly kind: "java:db:snapshot";
  readonly snapshot: JavaDatabaseSnapshot;
}

export interface JavaExecDbQueryResponse extends WorkerMessageBase {
  readonly kind: "java:db:query:result";
  readonly result: JavaDbQueryResult;
}

export interface WorkerErrorResponse extends WorkerMessageBase {
  readonly kind: "error";
  readonly message: string;
}

export type JavaExecResponse =
  | JavaExecRunResponse
  | JavaExecJUnitResponse
  | JavaExecDbSnapshotResponse
  | JavaExecDbQueryResponse
  | WorkerErrorResponse;

// --- Python Execution Worker Protocol ---

export interface PythonExecRunRequest extends WorkerMessageBase {
  readonly kind: "python:run";
  readonly source: string;
  readonly trace?: boolean;
  readonly fileName?: string;
  readonly maxSteps?: number;
  readonly stdinLines?: readonly string[];
  readonly interactiveInput?: boolean;
  /** Project files by path for `GridWorld.load(...)`. */
  readonly files?: Readonly<Record<string, string>>;
}

export type PythonExecRequest = PythonExecRunRequest;

export interface PythonExecRunPayload extends PythonRunResult {
  readonly awaitingInput?: boolean;
}

export interface PythonExecRunResponse extends WorkerMessageBase {
  readonly kind: "python:run:result";
  readonly result: PythonExecRunPayload;
}

export type PythonExecResponse = PythonExecRunResponse | WorkerErrorResponse;

// --- Java Language Service (LSP) Worker Protocol ---

export interface JavaLspAnalyzeRequest extends WorkerMessageBase {
  readonly kind: "java-lsp:analyze";
  readonly uri: string;
  readonly source: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly examMode?: boolean;
}

export interface JavaLspValidateQuickFixRequest extends WorkerMessageBase {
  readonly kind: "java-lsp:validate-quick-fix";
  readonly uri: string;
  readonly source: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly fixId: string;
  readonly examMode?: boolean;
}

export interface JavaLspCompleteRequest extends WorkerMessageBase {
  readonly kind: "java-lsp:complete";
  readonly uri: string;
  readonly source: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly offset: number;
}

export interface JavaLspHoverRequest extends WorkerMessageBase {
  readonly kind: "java-lsp:hover";
  readonly uri: string;
  readonly source: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly offset: number;
}

export interface JavaLspSignatureHelpRequest extends WorkerMessageBase {
  readonly kind: "java-lsp:signature-help";
  readonly uri: string;
  readonly source: string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly offset: number;
}

export type JavaLspRequest =
  | JavaLspAnalyzeRequest
  | JavaLspValidateQuickFixRequest
  | JavaLspCompleteRequest
  | JavaLspHoverRequest
  | JavaLspSignatureHelpRequest;

export interface JavaLspAnalyzePayload {
  readonly uri: string;
  readonly source: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly quickFixes: readonly QuickFix[];
  readonly inlayHintsCount: number;
}

export interface JavaLspAnalyzeResponse extends WorkerMessageBase {
  readonly kind: "java-lsp:analyze:result";
  readonly result: JavaLspAnalyzePayload;
}

export interface JavaLspValidateQuickFixResponse extends WorkerMessageBase {
  readonly kind: "java-lsp:validate-quick-fix:result";
  readonly fix: QuickFix | null;
}

export interface JavaLspCompleteResponse extends WorkerMessageBase {
  readonly kind: "java-lsp:complete:result";
  readonly items: readonly CompletionItem[];
}

export interface JavaLspHoverResponse extends WorkerMessageBase {
  readonly kind: "java-lsp:hover:result";
  readonly hover: HoverResult | null;
}

export interface JavaLspSignatureHelpResponse extends WorkerMessageBase {
  readonly kind: "java-lsp:signature-help:result";
  readonly signatureHelp: SignatureHelpResult | null;
}

export type JavaLspResponse =
  | JavaLspAnalyzeResponse
  | JavaLspValidateQuickFixResponse
  | JavaLspCompleteResponse
  | JavaLspHoverResponse
  | JavaLspSignatureHelpResponse
  | WorkerErrorResponse;

// --- Client Call Outcome ---

export type WorkerCallResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string };

// --- Minimal Worker & Scope Interfaces (DOM-lib compatible, 0 `any`) ---

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "error", listener: (event: Event) => void): void;
}

export interface DedicatedWorkerScopeLike {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

/**
 * Collects unique `ArrayBuffer` instances from `CommandBatchPacket[]` for zero-copy
 * `postMessage` transfer without triggering `DataCloneError` on duplicate buffers.
 */
export function collectStagePacketTransferables(
  packets: readonly CommandBatchPacket[],
): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  for (const packet of packets) {
    if (packet.ops.buffer instanceof ArrayBuffer) {
      seen.add(packet.ops.buffer);
    }
    if (packet.floats.buffer instanceof ArrayBuffer) {
      seen.add(packet.floats.buffer);
    }
    if (packet.rasters !== undefined) {
      for (const raster of packet.rasters) {
        if (raster instanceof ArrayBuffer) {
          seen.add(raster);
        }
      }
    }
  }
  return Array.from(seen);
}

/**
 * Returns `true` when executing inside a dedicated Web Worker global scope
 * (no `window`, has `postMessage` and `addEventListener`).
 */
export function isDedicatedWorkerGlobalScope(): boolean {
  return (
    typeof window === "undefined" &&
    typeof globalThis !== "undefined" &&
    typeof (globalThis as { postMessage?: unknown }).postMessage === "function" &&
    typeof (globalThis as { addEventListener?: unknown }).addEventListener === "function"
  );
}
