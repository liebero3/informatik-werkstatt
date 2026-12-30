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
import type {
  CompletionItem,
  HoverResult,
  SignatureHelpResult,
} from "@oide/java-engine/lsp";
import type { JUnitRunReport } from "@oide/java-engine/stdlib";
import type {
  EditorCompletionItem,
  EditorHoverInfo,
  EditorLspProvider,
  EditorSignatureInfo,
} from "@oide/ui";
import {
  WORKER_PROTOCOL_VERSION,
  type JavaDatabaseConfig,
  type JavaDatabaseSnapshot,
  type JavaDbQueryResult,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type JavaLspAnalyzePayload,
  type JavaLspRequest,
  type JavaLspResponse,
  type JavaRunLimits,
  type PythonExecRequest,
  type PythonExecResponse,
  type PythonExecRunPayload,
  type WorkerCallResult,
  type WorkerErrorResponse,
  type WorkerLike,
  type WorkerMessageBase,
  type WorkerSourceFile,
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
  private readonly activeRequestIdByLane = new Map<string, number>();
  private readonly pendingByRequestId = new Map<
    number,
    { readonly lane: string; readonly resolve: (result: WorkerCallResult<TRes>) => void }
  >();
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
    const entry = this.pendingByRequestId.get(data.requestId);
    if (entry === undefined) {
      return;
    }
    this.pendingByRequestId.delete(data.requestId);
    if (this.activeRequestIdByLane.get(entry.lane) === data.requestId) {
      this.activeRequestIdByLane.delete(entry.lane);
    }

    if (isErrorResponse(data)) {
      entry.resolve({ status: "error", message: data.message });
    } else {
      entry.resolve({ status: "ok", value: data });
    }
  };

  private readonly handleError = (event: Event): void => {
    const message =
      "message" in event && typeof (event as ErrorEvent).message === "string" && (event as ErrorEvent).message.length > 0
        ? (event as ErrorEvent).message
        : "Worker execution error";
    const pending = [...this.pendingByRequestId.values()];
    this.pendingByRequestId.clear();
    this.activeRequestIdByLane.clear();
    this.terminateWorker();
    for (const entry of pending) {
      entry.resolve({ status: "error", message });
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
    return this.pendingByRequestId.size > 0;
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
   * Supersedes any in-flight request in the same `lane` cleanly.
   */
  send(
    buildRequest: (requestId: number) => TReq,
    lane = "default",
  ): Promise<WorkerCallResult<TRes>> {
    if (this.disposed) {
      return Promise.resolve({ status: "cancelled" });
    }

    // Cancel any previous in-flight request in the same lane.
    const prevRequestId = this.activeRequestIdByLane.get(lane);
    if (prevRequestId !== undefined) {
      this.activeRequestIdByLane.delete(lane);
      const prevEntry = this.pendingByRequestId.get(prevRequestId);
      this.pendingByRequestId.delete(prevRequestId);
      if (this.terminateOnSupersede) {
        const remaining = [...this.pendingByRequestId.values()];
        this.pendingByRequestId.clear();
        this.activeRequestIdByLane.clear();
        this.terminateWorker();
        for (const entry of remaining) {
          entry.resolve({ status: "cancelled" });
        }
      }
      prevEntry?.resolve({ status: "cancelled" });
    }

    const requestId = this.nextRequestId++;
    const req = buildRequest(requestId);
    this.activeRequestIdByLane.set(lane, requestId);

    const worker = this.ensureWorker();
    if (worker === null) {
      // Graceful in-process fallback (Node/Vitest SSR or Worker-less environment).
      return new Promise<WorkerCallResult<TRes>>((resolve) => {
        this.pendingByRequestId.set(requestId, { lane, resolve });
        void this.fallbackExecute(req).then(
          (res) => {
            const entry = this.pendingByRequestId.get(requestId);
            if (entry === undefined) {
              return;
            }
            this.pendingByRequestId.delete(requestId);
            if (this.activeRequestIdByLane.get(lane) === requestId) {
              this.activeRequestIdByLane.delete(lane);
            }
            if (isErrorResponse(res)) {
              entry.resolve({ status: "error", message: res.message });
            } else {
              entry.resolve({ status: "ok", value: res });
            }
          },
          (err: unknown) => {
            const entry = this.pendingByRequestId.get(requestId);
            if (entry === undefined) {
              return;
            }
            this.pendingByRequestId.delete(requestId);
            if (this.activeRequestIdByLane.get(lane) === requestId) {
              this.activeRequestIdByLane.delete(lane);
            }
            entry.resolve({
              status: "error",
              message: err instanceof Error ? err.message : String(err),
            });
          },
        );
      });
    }

    return new Promise<WorkerCallResult<TRes>>((resolve) => {
      this.pendingByRequestId.set(requestId, { lane, resolve });
      try {
        worker.postMessage(req);
      } catch (err: unknown) {
        this.pendingByRequestId.delete(requestId);
        if (this.activeRequestIdByLane.get(lane) === requestId) {
          this.activeRequestIdByLane.delete(lane);
        }
        resolve({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  /**
   * Hard-aborts any active run by calling `worker.terminate()` and resolves all
   * pending promises with `{ status: "cancelled" }`. The next `send()` lazily
   * spawns a fresh worker.
   */
  cancel(): void {
    const pending = [...this.pendingByRequestId.values()];
    this.pendingByRequestId.clear();
    this.activeRequestIdByLane.clear();
    this.terminateWorker();
    for (const entry of pending) {
      entry.resolve({ status: "cancelled" });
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
        return mod.executeJavaRequestAsync(req);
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
    readonly uri?: string;
    readonly extraFiles?: readonly WorkerSourceFile[];
    readonly compilationMode?: CompilationUnitMode;
    readonly limits?: JavaRunLimits;
    readonly stdinLines?: readonly string[];
    readonly interactiveInput?: boolean;
    readonly stdinReplay?: boolean;
    readonly database?: JavaDatabaseConfig;
  }): Promise<WorkerCallResult<JavaExecRunPayload>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run",
      requestId,
      source: options.source,
      ...(options.uri !== undefined ? { uri: options.uri } : {}),
      ...(options.extraFiles !== undefined && options.extraFiles.length > 0
        ? { extraFiles: options.extraFiles }
        : {}),
      ...(options.compilationMode !== undefined
        ? { compilationMode: options.compilationMode }
        : {}),
      ...(options.limits?.timeLimitMs !== undefined
        ? { timeLimitMs: options.limits.timeLimitMs }
        : {}),
      ...(options.limits?.stepBudget !== undefined
        ? { stepBudget: options.limits.stepBudget }
        : {}),
      ...(options.stdinLines !== undefined
        ? { stdinLines: options.stdinLines }
        : {}),
      ...(options.interactiveInput !== undefined
        ? { interactiveInput: options.interactiveInput }
        : {}),
      ...(options.stdinReplay !== undefined
        ? { stdinReplay: options.stdinReplay }
        : {}),
      ...(options.database !== undefined ? { database: options.database } : {}),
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
    readonly uri?: string;
    readonly extraFiles?: readonly WorkerSourceFile[];
    readonly compilationMode?: CompilationUnitMode;
    readonly database?: JavaDatabaseConfig;
  }): Promise<WorkerCallResult<JUnitRunReport>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:junit",
      requestId,
      source: options.source,
      ...(options.uri !== undefined ? { uri: options.uri } : {}),
      ...(options.extraFiles !== undefined && options.extraFiles.length > 0
        ? { extraFiles: options.extraFiles }
        : {}),
      ...(options.compilationMode !== undefined
        ? { compilationMode: options.compilationMode }
        : {}),
      ...(options.database !== undefined ? { database: options.database } : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:junit:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.report };
  }

  async inspectDatabase(
    database: JavaDatabaseConfig,
  ): Promise<WorkerCallResult<JavaDatabaseSnapshot>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:inspect",
      requestId,
      database,
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:db:snapshot") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.snapshot };
  }

  async queryDatabase(options: {
    readonly database: JavaDatabaseConfig;
    readonly sql: string;
    readonly maxRows?: number;
  }): Promise<WorkerCallResult<JavaDbQueryResult>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:query",
      requestId,
      database: options.database,
      sql: options.sql,
      ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:db:query:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.result };
  }

  async resetDatabase(
    database: JavaDatabaseConfig,
  ): Promise<WorkerCallResult<JavaDatabaseSnapshot>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:db:reset",
      requestId,
      database,
    }));
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java:db:snapshot") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.snapshot };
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
    readonly stdinLines?: readonly string[];
    readonly interactiveInput?: boolean;
    readonly files?: Readonly<Record<string, string>>;
  }): Promise<WorkerCallResult<PythonExecRunPayload>> {
    const res = await this.client.send((requestId) => ({
      version: WORKER_PROTOCOL_VERSION,
      kind: "python:run",
      requestId,
      source: options.source,
      ...(options.trace !== undefined ? { trace: options.trace } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.stdinLines !== undefined ? { stdinLines: options.stdinLines } : {}),
      ...(options.interactiveInput !== undefined
        ? { interactiveInput: options.interactiveInput }
        : {}),
      ...(options.files !== undefined ? { files: options.files } : {}),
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
    readonly extraFiles?: readonly WorkerSourceFile[];
    readonly examMode?: boolean;
  }): Promise<WorkerCallResult<JavaLspAnalyzePayload>> {
    const res = await this.client.send(
      (requestId) => ({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:analyze",
        requestId,
        uri: options.uri,
        source: options.source,
        ...(options.extraFiles !== undefined && options.extraFiles.length > 0
          ? { extraFiles: options.extraFiles }
          : {}),
        ...(options.examMode !== undefined ? { examMode: options.examMode } : {}),
      }),
      "analyze",
    );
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
    readonly extraFiles?: readonly WorkerSourceFile[];
    readonly fixId: string;
    readonly examMode?: boolean;
  }): Promise<WorkerCallResult<QuickFix | null>> {
    const res = await this.client.send(
      (requestId) => ({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:validate-quick-fix",
        requestId,
        uri: options.uri,
        source: options.source,
        ...(options.extraFiles !== undefined && options.extraFiles.length > 0
          ? { extraFiles: options.extraFiles }
          : {}),
        fixId: options.fixId,
        ...(options.examMode !== undefined ? { examMode: options.examMode } : {}),
      }),
      "validateQuickFix",
    );
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:validate-quick-fix:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.fix };
  }

  async complete(
    source: string,
    offset: number,
    options?: { readonly uri?: string; readonly extraFiles?: readonly WorkerSourceFile[] },
  ): Promise<WorkerCallResult<readonly CompletionItem[]>> {
    const uri = options?.uri ?? "ws:///Main.java";
    const res = await this.client.send(
      (requestId) => ({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:complete",
        requestId,
        uri,
        source,
        ...(options?.extraFiles !== undefined && options.extraFiles.length > 0
          ? { extraFiles: options.extraFiles }
          : {}),
        offset,
      }),
      "complete",
    );
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:complete:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.items };
  }

  async hover(
    source: string,
    offset: number,
    options?: { readonly uri?: string; readonly extraFiles?: readonly WorkerSourceFile[] },
  ): Promise<WorkerCallResult<HoverResult | null>> {
    const uri = options?.uri ?? "ws:///Main.java";
    const res = await this.client.send(
      (requestId) => ({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:hover",
        requestId,
        uri,
        source,
        ...(options?.extraFiles !== undefined && options.extraFiles.length > 0
          ? { extraFiles: options.extraFiles }
          : {}),
        offset,
      }),
      "hover",
    );
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:hover:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.hover };
  }

  async signatureHelp(
    source: string,
    offset: number,
    options?: { readonly uri?: string; readonly extraFiles?: readonly WorkerSourceFile[] },
  ): Promise<WorkerCallResult<SignatureHelpResult | null>> {
    const uri = options?.uri ?? "ws:///Main.java";
    const res = await this.client.send(
      (requestId) => ({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:signature-help",
        requestId,
        uri,
        source,
        ...(options?.extraFiles !== undefined && options.extraFiles.length > 0
          ? { extraFiles: options.extraFiles }
          : {}),
        offset,
      }),
      "signatureHelp",
    );
    if (res.status !== "ok") {
      return res;
    }
    if (res.value.kind !== "java-lsp:signature-help:result") {
      return { status: "error", message: `Unexpected response kind: ${res.value.kind}` };
    }
    return { status: "ok", value: res.value.signatureHelp };
  }

  cancel(): void {
    this.client.cancel();
  }

  dispose(): void {
    this.client.dispose();
  }
}

export interface JavaLspEditorProviderOptions {
  readonly enabled?: boolean;
  readonly uri?: string;
  readonly getUri?: () => string;
  readonly extraFiles?: readonly WorkerSourceFile[];
  readonly getExtraFiles?: () => readonly WorkerSourceFile[];
}

/**
 * Adapts a `JavaLspWorkerClient` into a framework-agnostic `EditorLspProvider`
 * ready to be passed directly to `<CodeEditorCm6 lspProvider={...} />`.
 */
export function createJavaLspEditorProvider(
  client: JavaLspWorkerClient,
  options?: JavaLspEditorProviderOptions,
): EditorLspProvider {
  const resolveCallOptions = (): {
    readonly uri?: string;
    readonly extraFiles?: readonly WorkerSourceFile[];
  } | undefined => {
    const uri = options?.getUri?.() ?? options?.uri;
    const extraFiles = options?.getExtraFiles?.() ?? options?.extraFiles;
    if (uri === undefined && (extraFiles === undefined || extraFiles.length === 0)) {
      return undefined;
    }
    return {
      ...(uri !== undefined ? { uri } : {}),
      ...(extraFiles !== undefined && extraFiles.length > 0 ? { extraFiles } : {}),
    };
  };
  return {
    ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}),
    completionTriggers: [".", "::"],
    async complete(
      source: string,
      offset: number,
      _explicit: boolean,
    ): Promise<readonly EditorCompletionItem[]> {
      if (options?.enabled === false) {
        return [];
      }
      const res = await client.complete(source, offset, resolveCallOptions());
      if (res.status !== "ok") {
        return [];
      }
      return res.value.map((item): EditorCompletionItem => ({
        label: item.label,
        kind: item.kind,
        ...(item.detail.length > 0 ? { detail: item.detail } : {}),
        ...(item.documentationDe !== undefined ? { documentation: item.documentationDe } : {}),
        ...(item.insertText !== undefined ? { insertText: item.insertText } : {}),
      }));
    },
    async hover(source: string, offset: number): Promise<EditorHoverInfo | null> {
      if (options?.enabled === false) {
        return null;
      }
      const res = await client.hover(source, offset, resolveCallOptions());
      if (res.status !== "ok" || res.value === null) {
        return null;
      }
      return {
        signature: res.value.signature,
        ...(res.value.documentationDe !== undefined
          ? { documentation: res.value.documentationDe }
          : {}),
        from: res.value.span.from,
        to: res.value.span.to,
      };
    },
    async signatureHelp(source: string, offset: number): Promise<EditorSignatureInfo | null> {
      if (options?.enabled === false) {
        return null;
      }
      const res = await client.signatureHelp(source, offset, resolveCallOptions());
      if (res.status !== "ok" || res.value === null || res.value.signatures.length === 0) {
        return null;
      }
      const active =
        res.value.signatures[res.value.activeSignature] ?? res.value.signatures[0]!;
      return {
        label: active.label,
        activeParameter: res.value.activeParameter,
        parameters: active.parameters.map((p) => p.label),
        ...(active.documentationDe !== undefined
          ? { documentation: active.documentationDe }
          : {}),
      };
    },
  };
}
