import {
  FileSaveResponseSchema,
  OIDE_API_PREFIX,
  Value,
  type FileSaveOutcome,
  type FileSaveRequest,
  type FileSaveResponse,
  type NativeDirtyFileSnapshot,
  type NativeSaveAckEvent,
} from "@oide/contracts";
import type { AuthClient, FetchLike } from "./auth-client.js";
import type { DirtyJournal } from "./dirty-journal.js";
import type {
  KeepaliveBudgetScheduler,
  KeepaliveFlushResult,
  KeepaliveItem,
} from "./keepalive-scheduler.js";

export const SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS = 1_000 as const;
export const PERSONAL_DEVICE_AUTOSAVE_DEBOUNCE_MS = 2_500 as const;

/** Automatic retries wait a random time between the minimum and a limit that doubles up to the maximum. */
export const SAVE_RETRY_MIN_DELAY_MS = 2_000 as const;
export const SAVE_RETRY_MAX_DELAY_MS = 30_000 as const;

/** A save without an answer is given up after this time, plus upload time for large files. */
export const SAVE_REQUEST_TIMEOUT_MS = 15_000 as const;
/** Slowest upload (about 256 kbit/s) that must still succeed. */
const SLOW_UPLOAD_CHARS_PER_MS = 32;

/** Abort reason for a request that may still wait on the connection from before the outage. */
const CONNECTION_RESTORED = new Error("Connection restored, sending the file again");

export type FileSavePriority = "exam_code" | "practice_code";

export interface RegisterFileInput {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly content: string;
  readonly version: number;
  readonly priority?: FileSavePriority;
}

export interface SaveSuccessEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly outcome: "saved" | "idempotent_replay" | "semantic_noop" | "continued";
  readonly version: number;
  readonly contentSha256: string;
  readonly showcaseOptOut: boolean;
}

export interface SaveConflictEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly localContent: string;
  readonly serverContent: string | undefined;
  readonly serverVersion: number;
  readonly conflictBackupArtifactId: string | undefined;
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
  readonly expectedVersion: number;
  readonly clientSeq: number;
  readonly dirty: boolean;
  readonly inFlight: boolean;
  readonly priority: FileSavePriority;
  readonly lastFailureKind: FileSaveFailureKind | null;
}

interface InternalFileState {
  readonly workspaceId: string;
  readonly fileId: string;
  content: string;
  expectedVersion: number;
  clientSeq: number;
  lastCollectedNativeSeq: number | null;
  dirty: boolean;
  inFlight: boolean;
  pendingFlush: boolean;
  /** Aborts the running request; `null` while none is running. */
  request: AbortController | null;
  priority: FileSavePriority;
  /** Next planned save: the autosave after an edit or the retry after a failure. */
  saveTimer: ReturnType<typeof setTimeout> | null;
  /** Failed attempts in a row that are being retried; 0 when no retry is due. */
  retryCount: number;
  staleSeqRetries: number;
  lastFailureKind: FileSaveFailureKind | null;
}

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
 * - Policy-driven debounced autosave (`1000 ms` on shared devices, `2500 ms` otherwise)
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
  private disposed = false;

  constructor(options: SaveEngineOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.authClient = options.authClient;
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
   * still running for the previous baseline are ignored.
   */
  registerFile(input: RegisterFileInput): void {
    const key = makeFileKey(input.workspaceId, input.fileId);
    const existing = this.files.get(key);
    if (existing !== undefined) {
      this.unregisterFile(input.workspaceId, input.fileId);
    }

    this.files.set(key, {
      workspaceId: input.workspaceId,
      fileId: input.fileId,
      content: input.content,
      expectedVersion: input.version,
      clientSeq: existing?.clientSeq ?? 0,
      lastCollectedNativeSeq: existing?.lastCollectedNativeSeq ?? null,
      dirty: false,
      inFlight: false,
      pendingFlush: false,
      request: null,
      priority: input.priority ?? existing?.priority ?? "practice_code",
      saveTimer: null,
      retryCount: 0,
      staleSeqRetries: 0,
      lastFailureKind: null,
    });
  }

  /**
   * Unregisters a deleted or removed file from the save engine, canceling any
   * pending debounce timer, clearing `pendingFlush`/`dirty` flags, and removing
   * its `DirtyJournal` entry so deleted files never trigger follow-up 404 saves.
   */
  unregisterFile(fileId: string): void;
  unregisterFile(workspaceId: string, fileId: string): void;
  unregisterFile(workspaceIdOrFileId: string, maybeFileId?: string): void {
    const keysToRemove: string[] = [];
    if (maybeFileId !== undefined) {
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
      const state = this.files.get(key);
      if (state === undefined) {
        continue;
      }
      if (state.saveTimer !== null) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      state.dirty = false;
      state.pendingFlush = false;
      this.files.delete(key);
      this.activeFlushes.delete(key);
      void this.dirtyJournal.delete(state.workspaceId, state.fileId).catch(() => {});
    }
  }

  /**
   * Clears tracked files (all files, or only those belonging to `workspaceId`),
   * canceling pending debounce timers, dropping pending flushes, and clearing
   * their `DirtyJournal` entries. Use before re-registering files on workspace
   * switch or snapshot restore.
   */
  resetFiles(workspaceId?: string): void {
    const keysToRemove: string[] = [];
    for (const [key, state] of this.files.entries()) {
      if (workspaceId === undefined || state.workspaceId === workspaceId) {
        keysToRemove.push(key);
      }
    }

    for (const key of keysToRemove) {
      const state = this.files.get(key);
      if (state === undefined) {
        continue;
      }
      if (state.saveTimer !== null) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      state.dirty = false;
      state.pendingFlush = false;
      this.files.delete(key);
      this.activeFlushes.delete(key);
      void this.dirtyJournal.delete(state.workspaceId, state.fileId).catch(() => {});
    }
  }

  /**
   * Returns a read-only snapshot of a tracked file's save state.
   */
  getFileState(workspaceId: string, fileId: string): TrackedFileSnapshot | undefined {
    const state = this.files.get(makeFileKey(workspaceId, fileId));
    if (state === undefined) {
      return undefined;
    }
    return {
      workspaceId: state.workspaceId,
      fileId: state.fileId,
      content: state.content,
      expectedVersion: state.expectedVersion,
      clientSeq: state.clientSeq,
      dirty: state.dirty,
      inFlight: state.inFlight,
      priority: state.priority,
      lastFailureKind: state.lastFailureKind,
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
        state.pendingFlush ||
        state.lastFailureKind !== null
      ) {
        return true;
      }
    }
    return false;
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
        state.pendingFlush ||
        state.lastFailureKind === "error"
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Records a local edit, increments the monotonic per-file `clientSeq`, persists to the
   * policy-driven `DirtyJournal`, and schedules (or coalesces) a debounced autosave.
   */
  markDirty(workspaceId: string, fileId: string, content: string): void {
    if (this.disposed) {
      return;
    }

    const key = makeFileKey(workspaceId, fileId);
    let state = this.files.get(key);
    if (state === undefined) {
      state = {
        workspaceId,
        fileId,
        content,
        expectedVersion: 0,
        clientSeq: 0,
        lastCollectedNativeSeq: null,
        dirty: false,
        inFlight: false,
        pendingFlush: false,
        request: null,
        priority: "practice_code",
        saveTimer: null,
        retryCount: 0,
        staleSeqRetries: 0,
        lastFailureKind: null,
      };
      this.files.set(key, state);
    }

    state.content = content;
    state.clientSeq += 1;
    state.dirty = true;
    state.staleSeqRetries = 0;
    state.lastFailureKind = null;

    void this.dirtyJournal
      .put({
        workspaceId,
        fileId,
        content,
        expectedVersion: state.expectedVersion,
        clientSessionId: this.clientSessionId,
        clientSeq: state.clientSeq,
        updatedAt: this.nowFn(),
      })
      .catch((error: unknown) => {
        this.onError?.({ workspaceId, fileId, error });
      });

    if (state.inFlight) {
      state.pendingFlush = true;
      return;
    }

    this.planSave(state, this.debounceMs);
  }

  /**
   * Resolves a previously reported 3-way merge conflict by updating the expected server
   * version and marking the merged content dirty for the next save.
   */
  resolveConflict(
    workspaceId: string,
    fileId: string,
    resolvedContent: string,
    newExpectedVersion: number,
  ): void {
    const key = makeFileKey(workspaceId, fileId);
    const state = this.files.get(key);
    if (state !== undefined) {
      state.expectedVersion = newExpectedVersion;
    } else {
      this.registerFile({
        workspaceId,
        fileId,
        content: resolvedContent,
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
      state.pendingFlush = true;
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
   * saved on the server.
   */
  async flushAll(
    workspaceId?: string,
    options?: { readonly skipConflictAndFrozen?: boolean },
  ): Promise<FlushAllResult> {
    const skipHalted = options?.skipConflictAndFrozen === true;
    const flushPromises: Array<Promise<FileSaveResponse | null>> = [];
    for (const [key, state] of this.files.entries()) {
      if (workspaceId !== undefined && state.workspaceId !== workspaceId) {
        continue;
      }
      if (
        skipHalted &&
        (state.lastFailureKind === "conflict" || state.lastFailureKind === "frozen")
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

    const failedFileIds: string[] = [];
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
        state.pendingFlush ||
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
    const items = [...this.buildKeepaliveItems(), ...extraItems];
    const burst = this.keepaliveScheduler.flushPagehide(items);
    this.saveNormally(this.keepaliveScheduler.planPagehide(items).droppedByBudget);
    return burst;
  }

  private buildKeepaliveItems(): KeepaliveItem[] {
    const items: KeepaliveItem[] = [];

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
      if (matchesLatestLocalEdit && !state.inFlight && !state.pendingFlush) {
        if (state.saveTimer !== null) {
          clearTimeout(state.saveTimer);
          state.saveTimer = null;
        }
        state.dirty = false;
        state.staleSeqRetries = 0;
        state.retryCount = 0;
        state.lastFailureKind = null;
        state.lastCollectedNativeSeq = null;
        try {
          await this.dirtyJournal.delete(ack.workspaceId, ack.fileId);
        } catch (error: unknown) {
          this.onError?.({
            workspaceId: ack.workspaceId,
            fileId: ack.fileId,
            error,
          });
        }
        this.onSaved?.({
          workspaceId: ack.workspaceId,
          fileId: ack.fileId,
          outcome: ack.outcome,
          version: ack.version,
          contentSha256: ack.contentSha256 ?? "",
          showcaseOptOut: ack.showcaseOptOut ?? false,
        });
      }
      return;
    }

    if (ack.outcome === "conflict") {
      if (isStaleAck) {
        return;
      }
      if (state.saveTimer !== null) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      state.lastFailureKind = "conflict";
      state.retryCount = 0;
      this.onConflict?.({
        workspaceId: ack.workspaceId,
        fileId: ack.fileId,
        localContent: state.content,
        serverContent: ack.serverContent,
        serverVersion: ack.serverVersion ?? ack.version,
        conflictBackupArtifactId: ack.conflictBackupArtifactId,
      });
      return;
    }

    if (ack.outcome === "exam_late_save") {
      if (state.saveTimer !== null) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      state.lastFailureKind = "frozen";
      state.retryCount = 0;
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
        state.request.abort(CONNECTION_RESTORED);
      } else if (state.retryCount > 0 && !isHalted(state)) {
        state.retryCount = 0;
        void this.flushFile(state.workspaceId, state.fileId);
      }
    }
  };

  /**
   * Closing the tab would lose large files and files whose saves are failing,
   * so the browser asks first while they are being saved.
   */
  private readonly handleBeforeUnload = (event: Event): void => {
    const plan = this.keepaliveScheduler.planPagehide(this.buildKeepaliveItems());
    const failing = plan.usedNativeBypass
      ? []
      : plan.sent.filter((item) => {
          const state = this.files.get(item.id);
          return state !== undefined && (state.retryCount > 0 || state.lastFailureKind === "error");
        });
    if (this.saveNormally([...plan.droppedByBudget, ...failing])) {
      event.preventDefault();
      // Chrome and Edge before version 119 only ask when returnValue is set.
      (event as BeforeUnloadEvent).returnValue = "unsaved";
    }
  };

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

  private failSave(
    state: InternalFileState,
    failure: { readonly error: unknown; readonly httpStatus?: number },
    isTemporary: boolean,
  ): void {
    state.lastFailureKind = "error";
    if (isTemporary) {
      this.planRetry(state);
    } else {
      state.retryCount = 0;
    }
    this.onError?.({ workspaceId: state.workspaceId, fileId: state.fileId, ...failure });
  }

  private buildFileUrl(workspaceId: string, fileId: string): string {
    return `${this.baseUrl}${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}`;
  }

  private async executeFlushLoop(
    key: string,
    state: InternalFileState,
  ): Promise<FileSaveResponse | null> {
    let lastResponse: FileSaveResponse | null = null;
    let settledEvent: SaveSuccessEvent | null = null;
    state.inFlight = true;

    try {
      while (!this.disposed && state.dirty && this.files.get(key) === state) {
        state.pendingFlush = false;
        const sentSeq = state.clientSeq;
        const sentContent = state.content;

        const payload: FileSaveRequest = {
          content: sentContent,
          expectedVersion: state.expectedVersion,
          clientSessionId: this.clientSessionId,
          clientSeq: sentSeq,
          isKeepalive: false,
        };

        const body = JSON.stringify(payload);
        const abort = new AbortController();
        state.request = abort;
        const timeout = setTimeout(
          () => abort.abort(new Error("File save timed out")),
          SAVE_REQUEST_TIMEOUT_MS + body.length / SLOW_UPLOAD_CHARS_PER_MS,
        );
        let response: Response;
        let parsedBody: unknown;
        try {
          response = await this.fetchImpl(
            this.buildFileUrl(state.workspaceId, state.fileId),
            {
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
              signal: abort.signal,
            },
          );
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
          if (abort.signal.reason === CONNECTION_RESTORED) {
            continue;
          }
          if (this.files.get(key) === state) {
            this.failSave(state, { error }, true);
          }
          return lastResponse;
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
          if (hasNewerText && !isTemporaryStatus(response.status)) {
            continue;
          }
          this.failSave(
            state,
            {
              error: new Error(`File save failed with HTTP ${response.status}`),
              httpStatus: response.status,
            },
            isTemporaryStatus(response.status),
          );
          return lastResponse;
        }

        if (!Value.Check(FileSaveResponseSchema, parsedBody)) {
          if (hasNewerText && !response.ok) {
            continue;
          }
          this.failSave(
            state,
            { error: new Error("Invalid FileSaveResponse payload from server") },
            response.ok,
          );
          return lastResponse;
        }

        const data: FileSaveResponse = parsedBody;
        lastResponse = data;

        const outcome = data.outcome;
        if (isSuccessOutcome(outcome)) {
          state.expectedVersion = data.version;
          state.staleSeqRetries = 0;
          state.retryCount = 0;
          state.lastFailureKind = null;

          if (state.clientSeq === sentSeq) {
            state.dirty = false;
            state.lastCollectedNativeSeq = null;
            let journalFailure: { readonly error: unknown } | null = null;
            try {
              await this.dirtyJournal.delete(state.workspaceId, state.fileId);
            } catch (error: unknown) {
              journalFailure = { error };
            }
            if (this.files.get(key) !== state) {
              return lastResponse;
            }
            if (journalFailure !== null) {
              this.onError?.({
                workspaceId: state.workspaceId,
                fileId: state.fileId,
                ...journalFailure,
              });
            }
          }

          const event: SaveSuccessEvent = {
            workspaceId: state.workspaceId,
            fileId: state.fileId,
            outcome,
            version: data.version,
            contentSha256: data.contentSha256,
            showcaseOptOut: data.showcaseOptOut,
          };
          if (state.dirty) {
            this.onSaved?.(event);
            continue;
          }
          settledEvent = event;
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
            this.failSave(
              state,
              { error: new Error("Server kept answering stale_client_seq") },
              true,
            );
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
          this.onConflict?.({
            workspaceId: state.workspaceId,
            fileId: state.fileId,
            localContent: state.content,
            serverContent: data.serverContent,
            serverVersion: data.serverVersion ?? data.version,
            conflictBackupArtifactId: data.conflictBackupArtifactId,
          });
          break;
        }

        if (outcome === "exam_late_save") {
          state.lastFailureKind = "frozen";
          state.retryCount = 0;
          // Preserve local text without losing it; notify UI that exam is frozen.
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
      state.pendingFlush = false;
    }

    // Reported only now, so that listeners see a file without pending changes.
    if (settledEvent !== null) {
      this.onSaved?.(settledEvent);
    }
    return lastResponse;
  }
}
