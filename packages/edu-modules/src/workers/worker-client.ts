/**
 * Lifecycle-managed Web Worker clients for Zone 1 (`@oide/edu-modules`).
 *
 * Features:
 * - Lazy worker creation on first request (0 idle RAM cost before first use).
 * - Monotonic `requestId` correlation: stale or cancelled responses are strictly dropped.
 * - Hard `worker.terminate()` on `cancel()` to abort infinite loops immediately without
 *   `SharedArrayBuffer` / COOP / COEP, followed by clean lazy respawn on the next run.
 * - Automatic graceful synchronous fallback when `typeof Worker === "undefined"` (Node/Vitest).
 * - Clean `dispose()` for Preact `useEffect` unmount cleanup (zero orphan workers).
 */

import type { CompilationUnitMode, QuickFix } from "@oide/java-engine/contracts";
import type { JUnitRunReport } from "@oide/java-engine/stdlib";
import type { PythonRunResult } from "../python/vm.js";
import {
  WORKER_PROTOCOL_VERSION,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type JavaLspAnalyzePayload,
  type JavaLspRequest,
  type JavaLspResponse,
  type PythonExecRequest,
  type PythonExecResponse,
  type WorkerCallResult,
  type WorkerErrorResponse,
  type WorkerLike,
  type WorkerMessageBase,
} from "./protocol.js";

export interface ManagedWorkerClientOptions<
  TReq extends WorkerMessageBase,
  TRes extends WorkerMessageBase,
> {
  /** Factory that constructs a dedicated module Web Worker when running in a browser. */
  readonly createWorker: () => WorkerLike;
  /** Optional injected factory (e.g. mock Worker in unit tests). Bypasses `typeof Worker` check. */
  readonly workerFactory?: () => WorkerLike;
  /** Synchronous/async in-process fallback when Web Workers are unavailable (e.g. Node/SSR). */
  readonly fallbackExecute: (req: TReq) => Promise<TRes>;
  /**
   * When `true` (default, for execution workers), starting a new request while one is in flight
   * immediately terminates the running worker so infinite loops do not queue behind it.
   * When `false` (for warm LSP workers), the previous request is simply marked cancelled and
   * its stale response is ignored without restarting the worker.
   */
  readonly terminateOnSupersede?: boolean;
}

type ResponseWithKind = WorkerMessageBase & { readonly kind: string };

function isErrorResponse(msg: ResponseWithKind): msg is WorkerErrorResponse {
  return msg.kind === "error" && typeof (msg as { message?: unknown }).message === "string";
}

export class ManagedWorkerClient<
  TReq extends WorkerMessageBase,
  TRes extends ResponseWithKind,
> {
  private readonly createWorker: () => WorkerLike;
  private readonly workerFactory: (() => WorkerLike) | undefined;
  private readonly fallbackExecute: (req: TReq) => Promise<TRes>;
  private readonly terminateOnSupersede: boolean;

  private worker: WorkerLike | null = null;
  private disposed = false;
  private nextRequestId = 1;
  private activeRequestId: number | null = null;
  private pendingResolve: ((result: WorkerCallResult<TRes>) => void) | null = null;
  private spawnCount = 0;

  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    const data = event.data as TRes | null;
    if (
      data === null ||
      typeof data !== "object" ||
      data.version !== WORKER_PROTOCOL_VERSION
    ) {
      return;
    }
    // Strictly ignore stale or cancelled responses.
    if (this.activeRequestId === null || data.requestId !== this.activeRequestId) {
      return;
    }
    const resolve = this.pendingResolve;
    this.activeRequestId = null;
    this.pendingResolve = null;

    if (resolve === null) {
      return;
    }
    if (isErrorResponse(data)) {
      resolve({ status: "error", message: data.message });
    } else {
      resolve({ status: "ok", value: data });
    }
  };

  private readonly handleError = (event: Event): void => {
    const message =
      "message" in event && typeof (event as ErrorEvent).message === "string" && (event as ErrorEvent).message.length > 0
        ? (event as ErrorEvent).message
        : "Worker execution error";
    const resolve = this.pendingResolve;
    this.activeRequestId = null;
    this.pendingResolve = null;
    this.terminateWorker();
    if (resolve !== null) {
      resolve({ status: "error", message });
    }
  };

  constructor(options: ManagedWorkerClientOptions<TReq, TRes>) {
    this.createWorker = options.createWorker;
    this.workerFactory = options.workerFactory;
    this.fallbackExecute = options.fallbackExecute;
    this.terminateOnSupersede = options.terminateOnSupersede ?? true;
  }

  /** Number of workers spawned by this client (useful for lifecycle diagnostics & tests). */
  get workerSpawnCount(): number {
    return this.spawnCount;
  }

  /** Whether a live worker instance is currently attached. */
  get hasActiveWorker(): boolean {
    return this.worker !== null;
  }

  /** Whether a request is currently in flight. */
  get isBusy(): boolean {
    return this.activeRequestId !== null;
  }

  private ensureWorker(): WorkerLike | null {
    if (this.worker !== null) {
      return this.worker;
    }
    const factory =
      this.workerFactory ??
      (typeof Worker !== "undefined" ? this.createWorker : undefined);
    if (factory === undefined) {
      return null;
    }
    try {
      const instance = factory();
      instance.addEventListener("message", this.handleMessage);
      instance.addEventListener("error", this.handleError);
      this.worker = instance;
      this.spawnCount += 1;
      return instance;
    } catch {
      return null;
    }
  }

  private terminateWorker(): void {
    if (this.worker === null) {
      return;
    }
    const current = this.worker;
    this.worker = null;
    current.removeEventListener("message", this.handleMessage);
    current.removeEventListener("error", this.handleError);
    current.terminate();
  }

  /**
   * Sends a versioned request with a fresh monotonic `requestId`.
   * Supersedes any in-flight request cleanly.
   */
  send(buildRequest: (requestId: number) => TReq): Promise<WorkerCallResult<TRes>> {
    if (this.disposed) {
      return Promise.resolve({ status: "cancelled" });
    }

    // Cancel any previous in-flight request.
    if (this.pendingResolve !== null) {
      const prevResolve = this.pendingResolve;
      this.activeRequestId = null;
      this.pendingResolve = null;
      if (this.terminateOnSupersede) {
        this.terminateWorker();
      }
      prevResolve({ status: "cancelled" });
    }

    const requestId = this.nextRequestId++;
    const req = buildRequest(requestId);
    this.activeRequestId = requestId;

    const worker = this.ensureWorker();
    if (worker === null) {
      // Graceful in-process fallback (Node/Vitest SSR or Worker-less environment).
      return this.fallbackExecute(req).then(
        (res): WorkerCallResult<TRes> => {
          if (this.disposed || this.activeRequestId !== requestId) {
            return { status: "cancelled" };
          }
          this.activeRequestId = null;
          if (isErrorResponse(res)) {
            return { status: "error", message: res.message };
          }
          return { status: "ok", value: res };
        },
        (err: unknown): WorkerCallResult<TRes> => {
          if (this.disposed || this.activeRequestId !== requestId) {
            return { status: "cancelled" };
          }
          this.activeRequestId = null;
          return {
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          };
        },
      );
    }

    return new Promise<WorkerCallResult<TRes>>((resolve) => {
      this.pendingResolve = resolve;
      worker.postMessage(req);
    });
  }

  /**
   * Hard-aborts any active run by calling `worker.terminate()` and resolves the
   * pending promise with `{ status: "cancelled" }`. The next `send()` lazily
   * spawns a fresh worker.
   */
  cancel(): void {
    const resolve = this.pendingResolve;
    this.activeRequestId = null;
    this.pendingResolve = null;
    this.terminateWorker();
    if (resolve !== null) {
      resolve({ status: "cancelled" });
    }
  }

  /** Terminates any active worker and permanently marks this client disposed. */
  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

// --- Typed Facades ---

export interface WorkerClientInitOptions {
  readonly workerFactory?: () => WorkerLike;
}

export class JavaExecWorkerClient {
  private readonly client: ManagedWorkerClient<JavaExecRequest, JavaExecResponse>;

  constructor(options: WorkerClientInitOptions = {}) {
    this.client = new ManagedWorkerClient<JavaExecRequest, JavaExecResponse>({
      createWorker: () =>
        new Worker(new URL("./java-exec.worker.js", import.meta.url), {
          type: "module",
        }),
      ...(options.workerFactory !== undefined
        ? { workerFactory: options.workerFactory }
        : {}),
      fallbackExecute: async (req) => {
        const mod = await import("./java-exec.worker.js");
        return mod.executeJavaRequest(req);
      },
      terminateOnSupersede: true,
    });
  }

  get workerSpawnCount(): number {
    return this.client.workerSpawnCount;
  }

  get hasActiveWorker(): boolean {
    return this.client.hasActiveWorker;
  }

  get isBusy(): boolean {
    return this.client.isBusy;
  }

  async run(options: {
    readonly source: string;
    readonly compilationMode?: CompilationUnitMode;
    readonly stepBudget?: number;
  }): Promise<WorkerCallResult<JavaExecRunPayload>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId,
      source: options.source,
      ...(options.compilationMode !== undefined
        ? { compilationMode: options.compilationMode }
        : {}),
      ...(options.stepBudget !== undefined
        ? { stepBudget: options.stepBudget }
        : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:run:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.result };
  }

  async runJUnit(options: {
    readonly source: string;
    readonly compilationMode?: CompilationUnitMode;
  }): Promise<WorkerCallResult<JUnitRunReport>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:junit",
      requestId,
      source: options.source,
      ...(options.compilationMode !== undefined
        ? { compilationMode: options.compilationMode }
        : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:junit:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.report };
  }

  cancel(): void {
    this.client.cancel();
  }

  dispose(): void {
    this.client.dispose();
  }
}

export class PythonExecWorkerClient {
  private readonly client: ManagedWorkerClient<PythonExecRequest, PythonExecResponse>;

  constructor(options: WorkerClientInitOptions = {}) {
    this.client = new ManagedWorkerClient<PythonExecRequest, PythonExecResponse>({
      createWorker: () =>
        new Worker(new URL("./python-exec.worker.js", import.meta.url), {
          type: "module",
        }),
      ...(options.workerFactory !== undefined
        ? { workerFactory: options.workerFactory }
        : {}),
      fallbackExecute: async (req) => {
        const mod = await import("./python-exec.worker.js");
        return mod.executePythonRequest(req);
      },
      terminateOnSupersede: true,
    });
  }

  get workerSpawnCount(): number {
    return this.client.workerSpawnCount;
  }

  get hasActiveWorker(): boolean {
    return this.client.hasActiveWorker;
  }

  get isBusy(): boolean {
    return this.client.isBusy;
  }

  async run(options: {
    readonly source: string;
    readonly trace?: boolean;
    readonly fileName?: string;
    readonly maxSteps?: number;
  }): Promise<WorkerCallResult<PythonRunResult>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "python:run",
      requestId,
      source: options.source,
      ...(options.trace !== undefined ? { trace: options.trace } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "python:run:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.result };
  }

  cancel(): void {
    this.client.cancel();
  }

  dispose(): void {
    this.client.dispose();
  }
}

export class JavaLspWorkerClient {
  private readonly client: ManagedWorkerClient<JavaLspRequest, JavaLspResponse>;
  private fallbackServicePromise: Promise<import("@oide/java-engine/lsp").JavaLanguageService> | null = null;

  constructor(options: WorkerClientInitOptions = {}) {
    this.client = new ManagedWorkerClient<JavaLspRequest, JavaLspResponse>({
      createWorker: () =>
        new Worker(new URL("./java-lsp.worker.js", import.meta.url), {
          type: "module",
        }),
      ...(options.workerFactory !== undefined
        ? { workerFactory: options.workerFactory }
        : {}),
      fallbackExecute: async (req) => {
        if (this.fallbackServicePromise === null) {
          this.fallbackServicePromise = import("@oide/java-engine/lsp").then(
            (m) => new m.JavaLanguageService(),
          );
        }
        const [service, mod] = await Promise.all([
          this.fallbackServicePromise,
          import("./java-lsp.worker.js"),
        ]);
        return mod.executeJavaLspRequest(service, req);
      },
      // Keep the warm JavaLanguageService alive across rapid keystrokes;
      // stale responses are strictly dropped by monotonic requestId.
      terminateOnSupersede: false,
    });
  }

  get workerSpawnCount(): number {
    return this.client.workerSpawnCount;
  }

  get hasActiveWorker(): boolean {
    return this.client.hasActiveWorker;
  }

  async analyze(options: {
    readonly uri: string;
    readonly source: string;
    readonly examMode?: boolean;
  }): Promise<WorkerCallResult<JavaLspAnalyzePayload>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java-lsp:analyze",
      requestId,
      uri: options.uri,
      source: options.source,
      ...(options.examMode !== undefined ? { examMode: options.examMode } : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:analyze:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.result };
  }

  async validateQuickFix(options: {
    readonly uri: string;
    readonly source: string;
    readonly fixId: string;
    readonly examMode?: boolean;
  }): Promise<WorkerCallResult<QuickFix | null>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java-lsp:validate-quick-fix",
      requestId,
      uri: options.uri,
      source: options.source,
      fixId: options.fixId,
      ...(options.examMode !== undefined ? { examMode: options.examMode } : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:validate-quick-fix:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.fix };
  }

  cancel(): void {
    this.client.cancel();
  }

  dispose(): void {
    this.client.dispose();
  }
}
