import {
  FileSaveResponseSchema,
  OIDE_API_PREFIX,
  Value,
  type FileSaveOutcome,
  type FileSaveRequest,
  type FileSaveResponse,
  type NativeDirtyFileSnapshot,
  type NativeSaveAckEvent,
  type TextOrigin,
} from "@oide/contracts";
import type { AuthClient, FetchLike } from "./auth-client.js";
import type { DirtyJournal } from "./dirty-journal.js";
import type {
  KeepaliveBudgetScheduler,
  KeepaliveFlushResult,
  KeepaliveItem,
} from "./keepalive-scheduler.js";
import type { SharedFiles } from "./shared-files.js";

export const SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS = 1_000 as const;
export const PERSONAL_DEVICE_AUTOSAVE_DEBOUNCE_MS = 2_500 as const;
/** Someone who types without a pause is saved after this time at the latest. */
export const AUTOSAVE_MAX_WAIT_MS = 10_000 as const;

/** Automatic retries wait a random time between the minimum and a limit that doubles up to the maximum. */
export const SAVE_RETRY_MIN_DELAY_MS = 2_000 as const;
export const SAVE_RETRY_MAX_DELAY_MS = 30_000 as const;

/** A save without an answer is given up after this time, plus upload time for large files. */
export const SAVE_REQUEST_TIMEOUT_MS = 15_000 as const;
/** Slowest upload (about 256 kbit/s) that must still succeed. */
const SLOW_UPLOAD_CHARS_PER_MS = 32;

/** Abort reason for a request that is sent again right away. */
const SENDING_AGAIN = new Error("File save is sent again");

export type FileSavePriority = "exam_code" | "practice_code";

export interface RegisterFileInput {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly content: string;
  readonly version: number;
  readonly priority?: FileSavePriority;
  /** Earlier pages whose unsaved text follows with `markDirty()`. */
  readonly formerOrigins?: readonly TextOrigin[];
}

export interface SaveSuccessEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly outcome: "saved" | "idempotent_replay" | "semantic_noop" | "continued";
  readonly version: number;
  readonly contentSha256: string;
  readonly showcaseOptOut: boolean;
  /** Others are working in this workspace right now. */
  readonly collabActive: boolean;
}

export interface SaveConflictEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly localContent: string;
  readonly serverContent: string | undefined;
  readonly serverVersion: number;
  readonly conflictBackupArtifactId: string | undefined;
  /** Others are working in this workspace right now; joining them merges both texts. */
  readonly collabActive: boolean;
}

export interface ExamLateSaveEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly localContent: string;
  readonly serverVersion: number;
  readonly contentSha256: string;
}

export interface SaveStaleSeqEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly sentSeq: number;
  readonly serverVersion: number;
}

export interface SaveErrorEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly error: unknown;
  /** Set when the server answered with an error. */
  readonly httpStatus?: number;
}

/** The part of `window` the engine listens to. */
export interface PageEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export interface SaveEngineOptions {
  readonly baseUrl?: string;
  readonly sharedDevice: boolean;
  readonly authClient: AuthClient;
  readonly dirtyJournal: DirtyJournal;
  readonly keepaliveScheduler: KeepaliveBudgetScheduler;
  readonly fetch?: FetchLike;
  readonly clientSessionId?: string;
  readonly debounceMs?: number;
  readonly maxStaleSeqRetries?: number;
  readonly now?: () => number;
  /** Source of `online` and `beforeunload` events; defaults to the browser window. */
  readonly pageEvents?: PageEventTarget;
  readonly random?: () => number;
  readonly onSaved?: (event: SaveSuccessEvent) => void;
  readonly onConflict?: (event: SaveConflictEvent) => void;
  readonly onExamLateSave?: (event: ExamLateSaveEvent) => void;
  readonly onStaleSeq?: (event: SaveStaleSeqEvent) => void;
  readonly onError?: (event: SaveErrorEvent) => void;
}

export type FileSaveFailureKind = "error" | "conflict" | "frozen";

export interface FlushAllResult {
  readonly ok: boolean;
  readonly failedFileIds: readonly string[];
  readonly conflictFileIds: readonly string[];
  readonly frozenFileIds: readonly string[];
}

export interface TrackedFileSnapshot {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly content: string;
  /** The last text the server has confirmed. */
  readonly savedContent: string;
  readonly expectedVersion: number;
  readonly clientSeq: number;
  readonly dirty: boolean;
  readonly inFlight: boolean;
  readonly priority: FileSavePriority;
  readonly lastFailureKind: FileSaveFailureKind | null;
  /** Earlier pages whose unsaved text is part of `content`. */
  readonly formerOrigins: readonly TextOrigin[];
}

interface InternalFileState {
  readonly workspaceId: string;
  readonly fileId: string;
  content: string;
  savedContent: string;
  expectedVersion: number;
  clientSeq: number;
  lastCollectedNativeSeq: number | null;
  dirty: boolean;
  inFlight: boolean;
  /** Aborts the running request; `null` while none is running. */
  request: AbortController | null;
  priority: FileSavePriority;
  /** Next planned save: the autosave after an edit or the retry after a failure. */
  saveTimer: ReturnType<typeof setTimeout> | null;
  /** When the autosave stops waiting for a pause; `null` until the first edit after an attempt. */
  autosaveDeadline: number | null;
  /** Failed attempts in a row that are being retried; 0 when no retry is due. */
  retryCount: number;
  staleSeqRetries: number;
  lastFailureKind: FileSaveFailureKind | null;
  formerOrigins: readonly TextOrigin[];
}

type FileSeqs = Pick<InternalFileState, "clientSeq" | "lastCollectedNativeSeq">;

const KEY_SEPARATOR = "\u0000";

function makeFileKey(workspaceId: string, fileId: string): string {
  return `${workspaceId}${KEY_SEPARATOR}${fileId}`;
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) {
    return "";
  }
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function browserPageEvents(): PageEventTarget | undefined {
  const scope = globalThis as unknown as Partial<PageEventTarget>;
  return typeof scope.addEventListener === "function" ? (scope as PageEventTarget) : undefined;
}

/** Timeouts, rate limits and server errors pass; other refusals would only repeat. */
function isTemporaryStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isHalted(state: InternalFileState): boolean {
  return state.lastFailureKind === "conflict" || state.lastFailureKind === "frozen";
}

function isSuccessOutcome(
  outcome: FileSaveOutcome,
): outcome is "saved" | "idempotent_replay" | "semantic_noop" | "continued" {
  return (
    outcome === "saved" ||
    outcome === "idempotent_replay" ||
    outcome === "semantic_noop" ||
    outcome === "continued"
  );
}

export interface ClientCryptoLike {
  readonly randomUUID?: (() => string) | undefined;
  readonly getRandomValues?:
    | ((array: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>)
    | undefined;
}

/**
 * Generates an RFC 4122 version 4 UUID for `SaveEngine.clientSessionId`.
 *
 * Uses `crypto.randomUUID()` when available (Secure Contexts) and falls back to
 * `crypto.getRandomValues()` on non-HTTPS origins (e.g. Tailscale HTTP previews)
 * where `randomUUID` is unavailable. Fails closed if neither CSPRNG API exists.
 */
export function generateClientSessionUuid(
  cryptoObj: ClientCryptoLike | null | undefined = globalThis.crypto,
): string {
  if (typeof cryptoObj?.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }

  if (typeof cryptoObj?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);

    // RFC 4122 §4.4: set version (4) and variant (10xx) bits.
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
    }

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  throw new Error(
    "Cryptographically secure random UUID generation is unavailable (neither crypto.randomUUID nor crypto.getRandomValues is present)",
  );
}

/**
 * Same-Session-OCC `SaveEngine` managing:
 * - Stable per-tab `clientSessionId` and monotonically increasing per-file `clientSeq`
 * - Policy-driven debounced autosave (`1000 ms` on shared devices, `2500 ms` otherwise,
 *   after `10 s` even without a pause)
 * - Coalescing of rapid edits and in-flight serialization without self-conflicts
 * - Time limit per request and automatic retries after connection problems and server errors
 * - Deterministic handling of all 7 `FileSaveOutcome` results
 * - Integration with `DirtyJournal`, `KeepaliveBudgetScheduler`, and `NativeHostAdapter`
 */
export class SaveEngine {
  readonly clientSessionId: string;
  readonly debounceMs: number;

  private readonly baseUrl: string;
  private readonly authClient: AuthClient;
  /** All texts here belong to the account that was signed in at the start. */
  private readonly userId: string | null;
  private readonly dirtyJournal: DirtyJournal;
  private readonly keepaliveScheduler: KeepaliveBudgetScheduler;
  private readonly fetchImpl: FetchLike;
  private readonly maxStaleSeqRetries: number;
  private readonly nowFn: () => number;
  private readonly pageEvents: PageEventTarget | undefined;
  private readonly randomFn: () => number;
  private onSaved: ((event: SaveSuccessEvent) => void) | undefined;
  private onConflict: ((event: SaveConflictEvent) => void) | undefined;
  private onExamLateSave: ((event: ExamLateSaveEvent) => void) | undefined;
  private onStaleSeq: ((event: SaveStaleSeqEvent) => void) | undefined;
  private onError: ((event: SaveErrorEvent) => void) | undefined;

  private readonly files = new Map<string, InternalFileState>();
  private readonly activeFlushes = new Map<string, Promise<FileSaveResponse | null>>();
  /** Where a dropped file goes on counting, so that late answers to its old saves stay outdated. */
  private readonly droppedSeqs = new Map<string, FileSeqs>();
  private sharedFiles: SharedFiles | null = null;
  private disposed = false;

  constructor(options: SaveEngineOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.authClient = options.authClient;
    this.userId = options.authClient.getPrincipal()?.userId ?? null;
    this.dirtyJournal = options.dirtyJournal;
    this.keepaliveScheduler = options.keepaliveScheduler;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.clientSessionId = options.clientSessionId ?? generateClientSessionUuid();
    this.debounceMs =
      options.debounceMs ??
      (options.sharedDevice
        ? SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS
        : PERSONAL_DEVICE_AUTOSAVE_DEBOUNCE_MS);
    this.maxStaleSeqRetries = options.maxStaleSeqRetries ?? 3;
    this.nowFn = options.now ?? (() => Date.now());
    this.pageEvents = options.pageEvents ?? browserPageEvents();
    this.randomFn = options.random ?? Math.random;
    this.onSaved = options.onSaved;
    this.onConflict = options.onConflict;
    this.onExamLateSave = options.onExamLateSave;
    this.onStaleSeq = options.onStaleSeq;
    this.onError = options.onError;
    this.pageEvents?.addEventListener("online", this.handleOnline);
    this.pageEvents?.addEventListener("beforeunload", this.handleBeforeUnload);
  }

  /**
   * Registers a workspace file or gives it a new baseline. Answers to a save that is
   * still running for the previous baseline are ignored; the higher clientSeq also
   * marks late answers of the native app as outdated.
   */
  registerFile(input: RegisterFileInput): void {
    const key = makeFileKey(input.workspaceId, input.fileId);
    const existing = this.files.get(key);
    this.unregisterFile(input.workspaceId, input.fileId);

    this.files.set(key, {
      workspaceId: input.workspaceId,
      fileId: input.fileId,
      content: input.content,
      savedContent: input.content,
      expectedVersion: input.version,
      ...this.firstSeqs(key),
      dirty: false,
      inFlight: false,
      request: null,
      priority: input.priority ?? existing?.priority ?? "practice_code",
      saveTimer: null,
      autosaveDeadline: null,
      retryCount: 0,
      staleSeqRetries: 0,
      lastFailureKind: null,
      formerOrigins: input.formerOrigins ?? [],
    });
  }

  /**
   * Unregisters a deleted or removed file from the save engine, canceling any
   * pending debounce timer, clearing the `dirty` flag, and removing
   * its `DirtyJournal` entry so deleted files never trigger follow-up 404 saves.
   */
  unregisterFile(fileId: string): void;
  unregisterFile(workspaceId: string, fileId: string): void;
  unregisterFile(workspaceIdOrFileId: string, maybeFileId?: string): void {
    const keysToRemove: string[] = [];
    if (maybeFileId !== undefined) {
      this.dropSharedFile(this.sharedIn(workspaceIdOrFileId), maybeFileId);
      const key = makeFileKey(workspaceIdOrFileId, maybeFileId);
      if (this.files.has(key)) {
        keysToRemove.push(key);
      }
    } else {
      for (const [key, state] of this.files.entries()) {
        if (state.fileId === workspaceIdOrFileId) {
          keysToRemove.push(key);
        }
      }
    }

    for (const key of keysToRemove) {
      this.dropFile(key);
    }
  }

  /**
   * Clears tracked files (all files, or only those belonging to `workspaceId`),
   * canceling pending debounce timers, dropping pending flushes, and clearing
   * their `DirtyJournal` entries. Use before re-registering files on workspace
   * switch or snapshot restore.
   */
  resetFiles(workspaceId?: string): void {
    const shared = this.sharedIn(workspaceId);
    for (const { fileId } of shared?.list() ?? []) {
      this.dropSharedFile(shared, fileId);
    }
    const keysToRemove: string[] = [];
    for (const [key, state] of this.files.entries()) {
      if (workspaceId === undefined || state.workspaceId === workspaceId) {
        keysToRemove.push(key);
      }
    }

    for (const key of keysToRemove) {
      this.dropFile(key);
    }
  }

  /** Stops saving a file. The answer to a save that is still running is ignored. */
  private dropFile(key: string): void {
    const state = this.files.get(key);
    if (state === undefined) {
      return;
    }
    this.cancelPlannedSave(state);
    if (state.dirty) {
      // Otherwise an entry can only hold unsaved text from an earlier visit or another tab.
      void this.dirtyJournal.delete(state.workspaceId, state.fileId).catch(() => {});
    }
    state.dirty = false;
    this.droppedSeqs.set(key, {
      clientSeq: state.clientSeq + 1,
      lastCollectedNativeSeq: state.lastCollectedNativeSeq,
    });
    this.files.delete(key);
    this.activeFlushes.delete(key);
  }

  private dropSharedFile(shared: SharedFiles | null, fileId: string): void {
    const file = shared?.get(fileId);
    if (file !== undefined) {
      this.droppedSeqs.set(makeFileKey(shared!.workspaceId, fileId), {
        clientSeq: file.clientSeq + 1,
        lastCollectedNativeSeq: null,
      });
      shared!.remove(fileId);
    }
  }

  /**
   * From now on a pair session saves the files of `shared`; it must have begun with their current
   * state (`getFileState()`). It recognizes a save that is still running by its `clientSeq`.
   * `null` ends that without saving anything here.
   */
  setSharedFiles(shared: SharedFiles | null): void {
    this.sharedFiles = shared;
    for (const { fileId } of shared?.list() ?? []) {
      const key = makeFileKey(shared!.workspaceId, fileId);
      const state = this.files.get(key);
      if (state !== undefined) {
        // The text stays in the journal until the session has sent it.
        state.dirty = false;
        this.dropFile(key);
      }
    }
  }

  /** Each file is saved alone again, beginning with what the session has not sent any more. */
  takeBackSharedFiles(): void {
    const shared = this.sharedFiles;
    this.sharedFiles = null;
    for (const file of shared?.list() ?? []) {
      const { workspaceId } = shared!;
      this.dropSharedFile(shared, file.fileId);
      this.registerFile({
        workspaceId,
        fileId: file.fileId,
        content: file.savedContent,
        version: file.version,
        formerOrigins: file.formerOrigins,
      });
      if (file.unsent) {
        this.markDirty(workspaceId, file.fileId, file.content);
      }
    }
  }

  private sharedIn(workspaceId: string | undefined): SharedFiles | null {
    return workspaceId === undefined || this.sharedFiles?.workspaceId === workspaceId
      ? this.sharedFiles
      : null;
  }

  /**
   * Drops the unsaved changes of a workspace and aborts requests still carrying them. A request
   * that has already reached the server cannot be taken back.
   */
  discardChanges(workspaceId: string): void {
    const requests = this.runningRequests(workspaceId);
    this.resetFiles(workspaceId);
    for (const request of requests) {
      request.abort();
    }
  }

  /**
   * Replaces running requests, which may never be answered, by new ones with the current text.
   * The server recognizes a save it already has by its `clientSeq`.
   */
  resendRunningSaves(workspaceId: string): void {
    for (const request of this.runningRequests(workspaceId)) {
      request.abort(SENDING_AGAIN);
    }
  }

  private firstSeqs(key: string): FileSeqs {
    return this.droppedSeqs.get(key) ?? { clientSeq: 0, lastCollectedNativeSeq: null };
  }

  private runningRequests(workspaceId: string): AbortController[] {
    return [...this.files.values()].flatMap((state) =>
      state.workspaceId === workspaceId && state.request !== null ? [state.request] : [],
    );
  }

  /**
   * Returns a read-only snapshot of a tracked file's save state.
   */
  getFileState(workspaceId: string, fileId: string): TrackedFileSnapshot | undefined {
    const file = this.sharedIn(workspaceId)?.get(fileId);
    if (file !== undefined) {
      return {
        workspaceId,
        fileId,
        content: file.content,
        savedContent: file.savedContent,
        expectedVersion: file.version,
        clientSeq: file.clientSeq,
        dirty: file.unsent,
        inFlight: false,
        priority: "practice_code",
        lastFailureKind: file.failed ? "error" : null,
        formerOrigins: file.formerOrigins,
      };
    }
    const state = this.files.get(makeFileKey(workspaceId, fileId));
    if (state === undefined) {
      return undefined;
    }
    return {
      workspaceId: state.workspaceId,
      fileId: state.fileId,
      content: state.content,
      savedContent: state.savedContent,
      expectedVersion: state.expectedVersion,
      clientSeq: state.clientSeq,
      dirty: state.dirty,
      inFlight: state.inFlight,
      priority: state.priority,
      lastFailureKind: state.lastFailureKind,
      formerOrigins: state.formerOrigins,
    };
  }

  /**
   * Returns `true` if any tracked file (optionally scoped to `workspaceId`) still has
   * unconfirmed local edits, an in-flight save, or a previous save failure/conflict/freeze.
   */
  hasPendingOrFailedChanges(workspaceId?: string): boolean {
    for (const state of this.files.values()) {
      if (workspaceId !== undefined && state.workspaceId !== workspaceId) {
        continue;
      }
      if (
        state.dirty ||
        state.inFlight ||
        state.lastFailureKind !== null
      ) {
        return true;
      }
    }
    return this.hasUnsentSharedText(workspaceId);
  }

  private hasUnsentSharedText(workspaceId: string | undefined): boolean {
    return this.sharedIn(workspaceId)?.list().some((file) => file.unsent) ?? false;
  }

  /**
   * Returns `true` if any tracked file (optionally scoped to `workspaceId`) has
   * retryable unconfirmed edits (excluding files already halted on `conflict` or `frozen`).
   */
  hasRetryableDirtyChanges(workspaceId?: string): boolean {
    for (const state of this.files.values()) {
      if (workspaceId !== undefined && state.workspaceId !== workspaceId) {
        continue;
      }
      if (
        state.lastFailureKind === "conflict" ||
        state.lastFailureKind === "frozen"
      ) {
        continue;
      }
      if (
        state.dirty ||
        state.inFlight ||
        state.lastFailureKind === "error"
      ) {
        return true;
      }
    }
    return this.hasUnsentSharedText(workspaceId);
  }

  /** The most serious failure among the files of a workspace; `null` while none has failed. */
  getFailureKind(workspaceId: string): FileSaveFailureKind | null {
    const kinds = new Set(
      [...this.files.values()].flatMap((state) =>
        state.workspaceId === workspaceId ? [state.lastFailureKind] : [],
      ),
    );
    if (this.sharedIn(workspaceId)?.list().some((file) => file.failed)) {
      kinds.add("error");
    }
    return (["conflict", "error", "frozen"] as const).find((kind) => kinds.has(kind)) ?? null;
  }

  /**
   * Records a local edit, increments the monotonic per-file `clientSeq`, persists to the
   * policy-driven `DirtyJournal`, and schedules (or coalesces) a debounced autosave.
   * `typedAt` keeps the time of text that was typed in an earlier visit.
   */
  markDirty(workspaceId: string, fileId: string, content: string, typedAt?: number): void {
    if (this.disposed) {
      return;
    }

    const shared = this.sharedIn(workspaceId);
    if (shared?.get(fileId) !== undefined) {
      shared.setText(fileId, content);
      return;
    }

    const key = makeFileKey(workspaceId, fileId);
    let state = this.files.get(key);
    if (state === undefined) {
      state = {
        workspaceId,
        fileId,
        content,
        savedContent: "",
        expectedVersion: 0,
        ...this.firstSeqs(key),
        dirty: false,
        inFlight: false,
        request: null,
        priority: "practice_code",
        saveTimer: null,
        autosaveDeadline: null,
        retryCount: 0,
        staleSeqRetries: 0,
        lastFailureKind: null,
        formerOrigins: [],
      };
      this.files.set(key, state);
    }

    state.content = content;
    state.clientSeq += 1;
    state.dirty = true;
    state.staleSeqRetries = 0;
    // A conflict only ends with a decision: until then the server would refuse every save.
    const isConflict = state.lastFailureKind === "conflict";
    if (!isConflict) {
      state.lastFailureKind = null;
    }

    void this.dirtyJournal
      .put({
        workspaceId,
        fileId,
        content,
        savedContent: state.savedContent,
        expectedVersion: state.expectedVersion,
        clientSessionId: this.clientSessionId,
        clientSeq: state.clientSeq,
        ...(state.formerOrigins.length > 0 ? { formerOrigins: state.formerOrigins } : {}),
        updatedAt: typedAt ?? this.nowFn(),
      })
      .catch((error: unknown) => {
        this.onError?.({ workspaceId, fileId, error });
      });

    // A running save goes on until nothing is dirty any more.
    if (state.inFlight || isConflict) {
      return;
    }

    const now = this.nowFn();
    state.autosaveDeadline ??= now + AUTOSAVE_MAX_WAIT_MS;
    this.planSave(state, Math.max(0, Math.min(this.debounceMs, state.autosaveDeadline - now)));
  }

  /**
   * Resolves a previously reported 3-way merge conflict by updating the expected server
   * version and marking the merged content dirty for the next save. `serverContent` is the text the
   * server has at this version.
   */
  resolveConflict(
    workspaceId: string,
    fileId: string,
    resolvedContent: string,
    newExpectedVersion: number,
    serverContent: string,
  ): void {
    const key = makeFileKey(workspaceId, fileId);
    const state = this.files.get(key);
    if (state !== undefined) {
      state.expectedVersion = newExpectedVersion;
      state.savedContent = serverContent;
      state.lastFailureKind = null;
    } else {
      this.registerFile({
        workspaceId,
        fileId,
        content: serverContent,
        version: newExpectedVersion,
      });
    }
    this.markDirty(workspaceId, fileId, resolvedContent);
  }

  /**
   * Immediately flushes a single dirty file via `PUT /api/v2/workspaces/:wsId/files/:fileId`.
   */
  async flushFile(workspaceId: string, fileId: string): Promise<FileSaveResponse | null> {
    const key = makeFileKey(workspaceId, fileId);
    const state = this.files.get(key);
    if (state === undefined || !state.dirty) {
      return null;
    }

    if (state.saveTimer !== null) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }

    if (state.inFlight) {
      return this.activeFlushes.get(key) ?? null;
    }

    const promise = this.executeFlushLoop(key, state);
    this.activeFlushes.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.activeFlushes.get(key) === promise) {
        this.activeFlushes.delete(key);
      }
    }
  }

  /**
   * Flushes all currently dirty (or in-flight) files in parallel and returns an
   * authoritative structured summary indicating whether every tracked file is confirmed
   * saved on the server. The server has answered for files in conflict and for late exam text,
   * so those are not sent again; `retryConflicts` fetches the latest version of the server.
   */
  async flushAll(
    workspaceId?: string,
    options?: { readonly retryConflicts?: boolean },
  ): Promise<FlushAllResult> {
    const flushPromises: Array<Promise<unknown>> = [
      Promise.resolve(this.sharedIn(workspaceId)?.flush()),
    ];
    for (const [key, state] of this.files.entries()) {
      if (workspaceId !== undefined && state.workspaceId !== workspaceId) {
        continue;
      }
      if (
        !state.inFlight &&
        isHalted(state) &&
        !(options?.retryConflicts === true && state.lastFailureKind === "conflict")
      ) {
        continue;
      }
      if (state.dirty) {
        flushPromises.push(this.flushFile(state.workspaceId, state.fileId));
      } else if (state.inFlight) {
        const active = this.activeFlushes.get(key);
        if (active !== undefined) {
          flushPromises.push(active);
        }
      }
    }
    await Promise.all(flushPromises);

    const failedFileIds: string[] = (this.sharedIn(workspaceId)?.list() ?? [])
      .filter((file) => file.unsent)
      .map((file) => file.fileId);
    const conflictFileIds: string[] = [];
    const frozenFileIds: string[] = [];

    for (const state of this.files.values()) {
      if (workspaceId !== undefined && state.workspaceId !== workspaceId) {
        continue;
      }
      if (state.lastFailureKind === "conflict") {
        conflictFileIds.push(state.fileId);
      } else if (state.lastFailureKind === "frozen") {
        frozenFileIds.push(state.fileId);
      } else if (
        state.dirty ||
        state.inFlight ||
        state.lastFailureKind === "error"
      ) {
        failedFileIds.push(state.fileId);
      }
    }

    return {
      ok:
        failedFileIds.length === 0 &&
        conflictFileIds.length === 0 &&
        frozenFileIds.length === 0,
      failedFileIds,
      conflictFileIds,
      frozenFileIds,
    };
  }

  /**
   * Builds `KeepaliveItem` payloads for all dirty files (with `isKeepalive: true`) and
   * flushes them through the 56 KiB `KeepaliveBudgetScheduler`. Files that do not fit
   * are saved with a normal request, which completes if the page is only in the background.
   * Planned saves stay planned, because nobody notices when a keepalive request fails.
   * The same clientSeq makes the second request harmless.
   */
  async flushPagehide(
    extraItems: readonly KeepaliveItem[] = [],
  ): Promise<KeepaliveFlushResult> {
    void this.sharedFiles?.flush();
    const items = [...this.buildKeepaliveItems(), ...extraItems];
    const burst = this.keepaliveScheduler.flushPagehide(items);
    this.saveNormally(this.keepaliveScheduler.planPagehide(items).droppedByBudget);
    return burst;
  }

  private buildKeepaliveItems(): KeepaliveItem[] {
    const items: KeepaliveItem[] = [];
    if (!this.authClient.maySend(this.userId)) {
      return items;
    }

    for (const state of this.files.values()) {
      if (!state.dirty || isHalted(state)) {
        continue;
      }

      const requestBody: FileSaveRequest = {
        content: state.content,
        expectedVersion: state.expectedVersion,
        clientSessionId: this.clientSessionId,
        clientSeq: state.clientSeq,
        isKeepalive: true,
      };

      const snapshot: NativeDirtyFileSnapshot = {
        workspaceId: state.workspaceId,
        fileId: state.fileId,
        content: state.content,
        expectedVersion: state.expectedVersion,
        clientSessionId: this.clientSessionId,
        clientSeq: state.clientSeq,
      };

      items.push({
        id: makeFileKey(state.workspaceId, state.fileId),
        url: this.buildFileUrl(state.workspaceId, state.fileId),
        method: "PUT",
        priority: state.priority,
        body: JSON.stringify(requestBody),
        headers: this.authClient.buildAuthHeaders({
          includeCsrf: true,
          extra: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        }),
        credentials: this.authClient.getCredentialsMode(),
        nativeSnapshot: snapshot,
      });
    }

    return items;
  }

  /**
   * Starts a normal save for files that keepalive cannot carry or is likely to lose.
   * Returns `false` if there is nothing to save.
   */
  private saveNormally(items: readonly KeepaliveItem[]): boolean {
    let found = false;
    for (const item of items) {
      const state = this.files.get(item.id);
      if (state === undefined) {
        continue;
      }
      found = true;
      void this.flushFile(state.workspaceId, state.fileId);
    }
    return found;
  }

  /**
   * Synchronously collects dirty file snapshots for the native iPadOS bridge
   * (`window.oideNative.registerDirtyCollector`).
   * Skips files already halted on `conflict` or `frozen` until a newer local edit
   * or explicit conflict resolution resets `lastFailureKind`.
   */
  collectDirtySnapshots(): readonly NativeDirtyFileSnapshot[] {
    const snapshots: NativeDirtyFileSnapshot[] = [];
    if (!this.authClient.maySend(this.userId)) {
      return snapshots;
    }
    for (const state of this.files.values()) {
      if (
        !state.dirty ||
        state.lastFailureKind === "conflict" ||
        state.lastFailureKind === "frozen"
      ) {
        continue;
      }
      state.lastCollectedNativeSeq = state.clientSeq;
      snapshots.push({
        workspaceId: state.workspaceId,
        fileId: state.fileId,
        content: state.content,
        expectedVersion: state.expectedVersion,
        clientSessionId: this.clientSessionId,
        clientSeq: state.clientSeq,
      });
    }
    return snapshots;
  }

  /**
   * Applies an acknowledgement received from the native iPadOS background save manager.
   * - Rejects acknowledgements after `dispose()` or from a different `clientSessionId`.
   * - Only clears dirty state, debounce timer, and journal entry if no newer local edit
   *   arrived since the snapshot was collected (`ackSeq === state.clientSeq`).
   * - Propagates `saved`, `conflict`, `exam_late_save`, and `stale_client_seq` outcomes
   *   to the registered callbacks so the web UI stays truthful after returning from background.
   */
  async applyNativeSaveAck(ack: NativeSaveAckEvent): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (
      ack.clientSessionId !== undefined &&
      ack.clientSessionId !== this.clientSessionId
    ) {
      return;
    }

    const state = this.files.get(makeFileKey(ack.workspaceId, ack.fileId));
    if (state === undefined) {
      return;
    }

    const ackSeq = ack.clientSeq ?? state.lastCollectedNativeSeq;
    const isStaleAck = ackSeq !== null && ackSeq < state.clientSeq;
    const matchesLatestLocalEdit = ackSeq !== null && ackSeq === state.clientSeq;

    if (isSuccessOutcome(ack.outcome)) {
      if (ack.version > state.expectedVersion) {
        state.expectedVersion = ack.version;
      }
      if (matchesLatestLocalEdit && !state.inFlight) {
        this.cancelPlannedSave(state);
        state.dirty = false;
        state.savedContent = state.content;
        state.staleSeqRetries = 0;
        state.retryCount = 0;
        state.lastFailureKind = null;
        state.lastCollectedNativeSeq = null;
        if (!(await this.clearJournal(state))) {
          return;
        }
        this.onSaved?.({
          workspaceId: ack.workspaceId,
          fileId: ack.fileId,
          outcome: ack.outcome,
          version: ack.version,
          contentSha256: ack.contentSha256 ?? "",
          showcaseOptOut: ack.showcaseOptOut ?? false,
          collabActive: false,
        });
      }
      return;
    }

    if (ack.outcome === "conflict") {
      if (isStaleAck) {
        return;
      }
      this.cancelPlannedSave(state);
      state.lastFailureKind = "conflict";
      state.retryCount = 0;
      this.onConflict?.({
        workspaceId: ack.workspaceId,
        fileId: ack.fileId,
        localContent: state.content,
        serverContent: ack.serverContent,
        serverVersion: ack.serverVersion ?? ack.version,
        conflictBackupArtifactId: ack.conflictBackupArtifactId,
        collabActive: false,
      });
      return;
    }

    if (ack.outcome === "exam_late_save") {
      if (isStaleAck) {
        return;
      }
      this.cancelPlannedSave(state);
      state.lastFailureKind = "frozen";
      state.retryCount = 0;
      if (matchesLatestLocalEdit) {
        this.forgetLateText(state);
      }
      this.onExamLateSave?.({
        workspaceId: ack.workspaceId,
        fileId: ack.fileId,
        localContent: state.content,
        serverVersion: ack.version,
        contentSha256: ack.contentSha256 ?? "",
      });
      return;
    }

    if (ack.outcome === "stale_client_seq") {
      state.expectedVersion = Math.max(state.expectedVersion, ack.version);
      if (isStaleAck) {
        return;
      }
      const reportedSeq = ackSeq ?? state.clientSeq;
      if (state.clientSeq <= reportedSeq) {
        state.clientSeq = reportedSeq + 1;
      }
      this.onStaleSeq?.({
        workspaceId: ack.workspaceId,
        fileId: ack.fileId,
        sentSeq: reportedSeq,
        serverVersion: ack.version,
      });
    }
  }

  /**
   * Cancels all planned saves and stops listening to page events. Requests that are already
   * running may finish, so that their text is not lost, but nothing is reported any more.
   */
  dispose(): void {
    this.disposed = true;
    this.onSaved = undefined;
    this.onConflict = undefined;
    this.onExamLateSave = undefined;
    this.onStaleSeq = undefined;
    this.onError = undefined;
    this.pageEvents?.removeEventListener("online", this.handleOnline);
    this.pageEvents?.removeEventListener("beforeunload", this.handleBeforeUnload);
    for (const state of this.files.values()) {
      if (state.saveTimer !== null) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
    }
  }

  private readonly handleOnline = (): void => {
    for (const state of this.files.values()) {
      if (state.request !== null) {
        // The same clientSeq makes it harmless if the server already has this save.
        state.retryCount = 0;
        state.request.abort(SENDING_AGAIN);
      } else if (state.retryCount > 0 && !isHalted(state)) {
        state.retryCount = 0;
        void this.flushFile(state.workspaceId, state.fileId);
      }
    }
  };

  /**
   * Closing the tab would lose large files and files whose saves are failing, so the browser
   * asks first while they are being saved. It also asks while a conflict waits for a decision, and
   * after the session has ended, when nothing can be saved, not even by the iPad app.
   */
  private readonly handleBeforeUnload = (event: Event): void => {
    const isSignedOut = !this.authClient.maySend(this.userId);
    const plan = this.keepaliveScheduler.planPagehide(this.buildKeepaliveItems());
    const isOffline = globalThis.navigator?.onLine === false;
    const failing = plan.usedNativeBypass
      ? []
      : plan.sent.filter((item) => {
          const state = this.files.get(item.id);
          return (
            state !== undefined &&
            (isOffline || state.retryCount > 0 || state.lastFailureKind === "error")
          );
        });
    const isWaiting = [...this.files.values()].some(
      (state) =>
        state.dirty &&
        (state.lastFailureKind === "conflict" ||
          (isSignedOut && state.lastFailureKind !== "frozen")),
    );
    const hasUnsentText = this.hasUnsentSharedText(undefined);
    if (hasUnsentText) {
      void this.sharedFiles?.flush();
    }
    if (
      this.saveNormally([...plan.droppedByBudget, ...failing]) ||
      isWaiting ||
      hasUnsentText
    ) {
      event.preventDefault();
      // Chrome and Edge before version 119 only ask when returnValue is set.
      (event as BeforeUnloadEvent).returnValue = "unsaved";
    }
  };

  /** For a save that was answered elsewhere: the next edit waits for a pause again. */
  private cancelPlannedSave(state: InternalFileState): void {
    if (state.saveTimer !== null) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    state.autosaveDeadline = null;
  }

  private planSave(state: InternalFileState, delayMs: number): void {
    if (state.saveTimer !== null) {
      clearTimeout(state.saveTimer);
    }
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void this.flushFile(state.workspaceId, state.fileId);
    }, delayMs);
  }

  /** The random delay keeps a whole class from saving at the same moment after an outage. */
  private planRetry(state: InternalFileState): void {
    if (this.disposed) {
      return;
    }
    state.retryCount += 1;
    const limitMs = Math.min(
      SAVE_RETRY_MAX_DELAY_MS,
      SAVE_RETRY_MIN_DELAY_MS * 2 ** state.retryCount,
    );
    this.planSave(
      state,
      SAVE_RETRY_MIN_DELAY_MS + this.randomFn() * (limitMs - SAVE_RETRY_MIN_DELAY_MS),
    );
  }

  /** Returns `false` if the file was removed or got a new baseline in the meantime. */
  private async clearJournal(state: InternalFileState): Promise<boolean> {
    const { workspaceId, fileId } = state;
    const isCurrent = () => this.files.get(makeFileKey(workspaceId, fileId)) === state;
    try {
      await this.dirtyJournal.delete(workspaceId, fileId);
    } catch (error: unknown) {
      if (isCurrent()) {
        this.onError?.({ workspaceId, fileId, error });
      }
    }
    return isCurrent();
  }

  /** The server keeps late exam text. In the journal it would be handed in again on every visit. */
  private forgetLateText({ workspaceId, fileId }: InternalFileState): void {
    void this.dirtyJournal.delete(workspaceId, fileId).catch(() => {});
  }

  private buildFileUrl(workspaceId: string, fileId: string): string {
    return `${this.baseUrl}${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}`;
  }

  private async executeFlushLoop(
    key: string,
    state: InternalFileState,
  ): Promise<FileSaveResponse | null> {
    let lastResponse: FileSaveResponse | null = null;
    // Called after the loop, so listeners find the final state and can start a new save.
    let reportResult = (): void => {};
    const failWith = (error: unknown, isTemporary: boolean, httpStatus?: number): void => {
      if (state.lastFailureKind !== "conflict") {
        state.lastFailureKind = "error";
        if (isTemporary) {
          this.planRetry(state);
        } else {
          state.retryCount = 0;
        }
      } else if (isTemporary) {
        return; // The server still has another version, so the decision is still due.
      }
      // A final refusal counts during a conflict as well: the file may be locked or gone by now.
      reportResult = () =>
        this.onError?.({
          workspaceId: state.workspaceId,
          fileId: state.fileId,
          error,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        });
    };
    state.inFlight = true;

    try {
      while (!this.disposed && state.dirty && this.files.get(key) === state) {
        const sentSeq = state.clientSeq;
        const sentContent = state.content;
        state.autosaveDeadline = null;

        const payload: FileSaveRequest = {
          content: sentContent,
          expectedVersion: state.expectedVersion,
          clientSessionId: this.clientSessionId,
          clientSeq: sentSeq,
          isKeepalive: false,
        };

        const body = JSON.stringify(payload);
        const request = new AbortController();
        state.request = request;
        const timeout = setTimeout(
          () => request.abort(new Error("File save timed out")),
          SAVE_REQUEST_TIMEOUT_MS + body.length / SLOW_UPLOAD_CHARS_PER_MS,
        );
        let response: Response;
        let parsedBody: unknown;
        try {
          response = await this.authClient.send(async () => {
            if (this.files.get(key) !== state) {
              throw new Error("File was dropped while its save was being repeated");
            }
            return this.fetchImpl(this.buildFileUrl(state.workspaceId, state.fileId), {
              method: "PUT",
              headers: this.authClient.buildAuthHeaders({
                includeCsrf: true,
                extra: {
                  "Content-Type": "application/json",
                  Accept: "application/json",
                },
              }),
              credentials: this.authClient.getCredentialsMode(),
              body,
              signal: request.signal,
            });
          }, this.userId);
          // HTTP 200 (normal), 409 (conflict / stale_client_seq), and 423 (exam frozen) can return FileSaveResponse JSON.
          if (response.ok || response.status === 409 || response.status === 423) {
            parsedBody = await response.json().catch((error: unknown) => {
              if (error instanceof SyntaxError) {
                return undefined; // Not JSON, e.g. an error page: rejected by the schema check below.
              }
              throw error;
            });
          }
        } catch (error: unknown) {
          if (request.signal.reason === SENDING_AGAIN) {
            continue;
          }
          if (this.files.get(key) !== state) {
            return lastResponse;
          }
          failWith(error, true);
          break;
        } finally {
          clearTimeout(timeout);
          state.request = null;
        }

        if (this.files.get(key) !== state) {
          return lastResponse;
        }

        // A refusal only counts for the text it was given for. Newer text is sent at once.
        const hasNewerText = state.clientSeq !== sentSeq;

        if (!response.ok && response.status !== 409 && response.status !== 423) {
          const isTemporary = isTemporaryStatus(response.status);
          if (hasNewerText && !isTemporary) {
            continue;
          }
          failWith(
            new Error(`File save failed with HTTP ${response.status}`),
            isTemporary,
            response.status,
          );
          break;
        }

        if (!Value.Check(FileSaveResponseSchema, parsedBody)) {
          if (hasNewerText && !response.ok) {
            continue;
          }
          failWith(new Error("Invalid FileSaveResponse payload from server"), response.ok);
          break;
        }

        const data: FileSaveResponse = parsedBody;
        lastResponse = data;

        const outcome = data.outcome;
        if (isSuccessOutcome(outcome)) {
          state.expectedVersion = data.version;
          state.savedContent = sentContent;
          state.formerOrigins = [];
          state.staleSeqRetries = 0;
          state.retryCount = 0;
          state.lastFailureKind = null;

          if (state.clientSeq === sentSeq) {
            state.dirty = false;
            state.lastCollectedNativeSeq = null;
            if (!(await this.clearJournal(state))) {
              return lastResponse;
            }
          }

          const reportSaved = () =>
            this.onSaved?.({
              workspaceId: state.workspaceId,
              fileId: state.fileId,
              outcome,
              version: data.version,
              contentSha256: data.contentSha256,
              showcaseOptOut: data.showcaseOptOut,
              collabActive: data.collabActive === true,
            });
          if (state.dirty) {
            // Typed since the request was sent, perhaps while the journal was being cleared.
            reportSaved();
            continue;
          }
          reportResult = reportSaved;
          break;
        }

        if (outcome === "stale_client_seq") {
          state.expectedVersion = Math.max(state.expectedVersion, data.version);
          this.onStaleSeq?.({
            workspaceId: state.workspaceId,
            fileId: state.fileId,
            sentSeq,
            serverVersion: data.version,
          });

          // Ensure the re-sync flush uses a strictly newer monotonic clientSeq.
          if (state.clientSeq <= sentSeq) {
            state.clientSeq = sentSeq + 1;
          }

          state.staleSeqRetries += 1;
          if (state.staleSeqRetries > this.maxStaleSeqRetries) {
            state.staleSeqRetries = 0;
            failWith(new Error("Server keeps rejecting the save as outdated"), true);
            break;
          }
          continue;
        }

        if (hasNewerText) {
          continue;
        }

        if (outcome === "conflict") {
          state.lastFailureKind = "conflict";
          state.retryCount = 0;
          // Preserve user's local draft untouched; stop flushing until UI resolves conflict.
          reportResult = () =>
            this.onConflict?.({
              workspaceId: state.workspaceId,
              fileId: state.fileId,
              localContent: state.content,
              serverContent: data.serverContent,
              serverVersion: data.serverVersion ?? data.version,
              conflictBackupArtifactId: data.conflictBackupArtifactId,
              collabActive: data.collabActive === true,
            });
          break;
        }

        if (outcome === "exam_late_save") {
          state.lastFailureKind = "frozen";
          state.retryCount = 0;
          this.forgetLateText(state);
          // Preserve local text without losing it; notify UI that exam is frozen.
          reportResult = () =>
            this.onExamLateSave?.({
              workspaceId: state.workspaceId,
              fileId: state.fileId,
              localContent: state.content,
              serverVersion: data.version,
              contentSha256: data.contentSha256,
            });
          break;
        }

        break;
      }
    } finally {
      state.inFlight = false;
    }

    reportResult();
    return lastResponse;
  }
}
