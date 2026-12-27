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

/** Abort reason for a request that is sent again right away. */
const SENDING_AGAIN = new Error("File save is sent again");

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
  /** Aborts the running request; `null` while none is running. */
  request: AbortController | null;
  priority: FileSavePriority;
  debounceTimer: ReturnType<typeof setTimeout> | null;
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
  private readonly onSaved: ((event: SaveSuccessEvent) => void) | undefined;
  private readonly onConflict: ((event: SaveConflictEvent) => void) | undefined;
  private readonly onExamLateSave: ((event: ExamLateSaveEvent) => void) | undefined;
  private readonly onStaleSeq: ((event: SaveStaleSeqEvent) => void) | undefined;
  private readonly onError: ((event: SaveErrorEvent) => void) | undefined;

  private readonly files = new Map<string, InternalFileState>();
  private readonly activeFlushes = new Map<string, Promise<FileSaveResponse | null>>();
  /** Highest `clientSeq` of dropped files, so that a file registered again counts on from there. */
  private readonly droppedSeqs = new Map<string, number>();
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
    this.onSaved = options.onSaved;
    this.onConflict = options.onConflict;
    this.onExamLateSave = options.onExamLateSave;
    this.onStaleSeq = options.onStaleSeq;
    this.onError = options.onError;
  }

  /**
   * Registers or refreshes the baseline state of a workspace file.
   */
  registerFile(input: RegisterFileInput): void {
    const key = makeFileKey(input.workspaceId, input.fileId);
    const existing = this.files.get(key);
    if (existing !== undefined) {
      existing.content = input.content;
      existing.expectedVersion = input.version;
      existing.priority = input.priority ?? existing.priority;
      existing.dirty = false;
      existing.lastFailureKind = null;
      return;
    }

    this.files.set(key, {
      workspaceId: input.workspaceId,
      fileId: input.fileId,
      content: input.content,
      expectedVersion: input.version,
      clientSeq: this.droppedSeqs.get(key) ?? 0,
      lastCollectedNativeSeq: null,
      dirty: false,
      inFlight: false,
      request: null,
      priority: input.priority ?? "practice_code",
      debounceTimer: null,
      staleSeqRetries: 0,
      lastFailureKind: null,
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
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.dirty = false;
      this.droppedSeqs.set(key, state.clientSeq);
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
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.dirty = false;
      this.droppedSeqs.set(key, state.clientSeq);
      this.files.delete(key);
      this.activeFlushes.delete(key);
      void this.dirtyJournal.delete(state.workspaceId, state.fileId).catch(() => {});
    }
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

  private runningRequests(workspaceId: string): AbortController[] {
    return [...this.files.values()].flatMap((state) =>
      state.workspaceId === workspaceId && state.request !== null ? [state.request] : [],
    );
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
        state.lastFailureKind === "error"
      ) {
        return true;
      }
    }
    return false;
  }

  /** The most serious failure among the files of a workspace; `null` while none has failed. */
  getFailureKind(workspaceId: string): FileSaveFailureKind | null {
    const kinds = new Set(
      [...this.files.values()].flatMap((state) =>
        state.workspaceId === workspaceId ? [state.lastFailureKind] : [],
      ),
    );
    return (["conflict", "frozen", "error"] as const).find((kind) => kinds.has(kind)) ?? null;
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
        clientSeq: this.droppedSeqs.get(key) ?? 0,
        lastCollectedNativeSeq: null,
        dirty: false,
        inFlight: false,
        request: null,
        priority: "practice_code",
        debounceTimer: null,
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
      // The running save goes on until nothing is dirty any more.
      return;
    }

    if (state.debounceTimer !== null) {
      clearTimeout(state.debounceTimer);
    }
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      void this.flushFile(workspaceId, fileId);
    }, this.debounceMs);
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

    if (state.debounceTimer !== null) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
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
   * flushes them through the 56 KiB `KeepaliveBudgetScheduler`.
   */
  async flushPagehide(
    extraItems: readonly KeepaliveItem[] = [],
  ): Promise<KeepaliveFlushResult> {
    const items: KeepaliveItem[] = [];

    for (const state of this.files.values()) {
      if (!state.dirty) {
        continue;
      }
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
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

    for (const extra of extraItems) {
      items.push(extra);
    }

    return this.keepaliveScheduler.flushPagehide(items);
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
      if (matchesLatestLocalEdit && !state.inFlight) {
        if (state.debounceTimer !== null) {
          clearTimeout(state.debounceTimer);
          state.debounceTimer = null;
        }
        state.dirty = false;
        state.staleSeqRetries = 0;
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
        if (this.files.get(makeFileKey(ack.workspaceId, ack.fileId)) !== state) {
          return;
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
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.lastFailureKind = "conflict";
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
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.lastFailureKind = "frozen";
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
   * Cancels all pending autosave debounce timers.
   */
  dispose(): void {
    this.disposed = true;
    for (const state of this.files.values()) {
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
    }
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
    const failWith = (error: unknown, httpStatus?: number): void => {
      state.lastFailureKind = "error";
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

        const payload: FileSaveRequest = {
          content: sentContent,
          expectedVersion: state.expectedVersion,
          clientSessionId: this.clientSessionId,
          clientSeq: sentSeq,
          isKeepalive: false,
        };

        const request = new AbortController();
        state.request = request;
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
              body: JSON.stringify(payload),
              signal: request.signal,
            },
          );
          // HTTP 200 (normal), 409 (conflict / stale_client_seq), and 423 (exam frozen) can return FileSaveResponse JSON.
          if (response.ok || response.status === 409 || response.status === 423) {
            parsedBody = await response.json();
          }
        } catch (error: unknown) {
          if (request.signal.reason === SENDING_AGAIN) {
            continue;
          }
          if (this.files.get(key) !== state) {
            return lastResponse;
          }
          failWith(error);
          break;
        } finally {
          state.request = null;
        }

        if (this.files.get(key) !== state) {
          return lastResponse;
        }

        if (!response.ok && response.status !== 409 && response.status !== 423) {
          failWith(new Error(`File save failed with HTTP ${response.status}`), response.status);
          break;
        }

        if (!Value.Check(FileSaveResponseSchema, parsedBody)) {
          failWith(new Error("Invalid FileSaveResponse payload from server"));
          break;
        }

        const data: FileSaveResponse = parsedBody;
        lastResponse = data;

        const outcome = data.outcome;
        if (isSuccessOutcome(outcome)) {
          state.expectedVersion = data.version;
          state.staleSeqRetries = 0;
          state.lastFailureKind = null;

          if (state.clientSeq === sentSeq) {
            state.dirty = false;
            state.lastCollectedNativeSeq = null;
            try {
              await this.dirtyJournal.delete(state.workspaceId, state.fileId);
            } catch (error: unknown) {
              this.onError?.({
                workspaceId: state.workspaceId,
                fileId: state.fileId,
                error,
              });
            }
          }

          if (this.files.get(key) !== state) {
            return lastResponse;
          }
          const reportSaved = () =>
            this.onSaved?.({
              workspaceId: state.workspaceId,
              fileId: state.fileId,
              outcome,
              version: data.version,
              contentSha256: data.contentSha256,
              showcaseOptOut: data.showcaseOptOut,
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

          state.staleSeqRetries += 1;
          if (state.staleSeqRetries > this.maxStaleSeqRetries) {
            failWith(new Error("Server keeps rejecting the save as outdated"));
            break;
          }

          // Ensure the re-sync flush uses a strictly newer monotonic clientSeq.
          if (state.clientSeq <= sentSeq) {
            state.clientSeq = sentSeq + 1;
          }
          continue;
        }

        if (outcome === "conflict") {
          state.lastFailureKind = "conflict";
          // Preserve user's local draft untouched; stop flushing until UI resolves conflict.
          reportResult = () =>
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
