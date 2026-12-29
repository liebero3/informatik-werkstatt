import {
  COLLAB_SESSION_NOTE_MAX_LENGTH,
  OIDE_API_PREFIX,
  type CollabHandoverRequestState,
  type CollabHandoverResponse,
  type CollabHandoverStatus,
  type CollabJoinResponse,
  type CollabLeaveResponse,
  type CollabParticipant,
  type CollabRole,
  type CollabRoleUpdateResponse,
  type CollabSessionNoteResponse,
  type RealtimeEvent,
  type WorkspaceFile,
} from "@oide/contracts";
import {
  FetchSSEClient,
  type AuthClient,
  type DirtyJournal,
  type FetchLike,
  type FetchSseStatus,
  type SseMessage,
  type TrackedFileSnapshot,
  type VisibilitySource,
} from "@oide/client-core";
import { SharedFileSet, type ApiFetchLike, type SharedFilesState } from "./shared-file-set.js";

export const MIN_PRESENCE_THROTTLE_MS = 250 as const;

export interface CollabPresenceEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly colorSlot: number;
  readonly role: CollabRole;
  readonly anchor: number;
  readonly head: number;
  readonly filePath?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface CollabPresenceUpdateInput {
  readonly fileId: string;
  readonly anchor: number;
  readonly head: number;
  readonly filePath?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface CollabHandoverEvent {
  readonly workspaceId: string;
  readonly status: CollabHandoverStatus;
  readonly request?: CollabHandoverRequestState;
  readonly resolvedByUserId?: string;
  readonly newDriverUserId?: string;
}

export interface CollabSessionNoteEvent {
  readonly workspaceId: string;
  readonly note: string;
  readonly updatedByUserId: string;
  readonly updatedByDisplayName: string;
  readonly updatedAt: string;
}

/** `connected`: text is on its way for longer than usual; `refused`: the server does not take it. */
export type CollabSyncStatus =
  | "disconnected"
  | "connected"
  | "reconnecting"
  | "resyncing"
  | "refused"
  | "synced";

export interface CollabEditorLocation {
  readonly fileId: string;
  readonly filePath?: string;
  readonly line: number;
  readonly column?: number;
  readonly anchor?: number;
  readonly head?: number;
}

export type CollabFollowMode = "idle" | "following" | "paused";

export interface FollowState {
  readonly mode: CollabFollowMode;
  readonly targetUserId: string | null;
  readonly returnLocation: CollabEditorLocation | null;
}

export interface FollowNavigationTarget {
  readonly fileId: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly column?: number;
  readonly anchor: number;
  readonly head: number;
}

/**
 * Creates an initial idle follow state (never auto-follows on presence alone).
 */
export function createInitialFollowState(): FollowState {
  return {
    mode: "idle",
    targetUserId: null,
    returnLocation: null,
  };
}

/**
 * Explicitly starts voluntary following of `targetUserId`, remembering the
 * caller's current location so they can jump back at any time.
 */
export function startFollowing(
  targetUserId: string,
  currentLocation: CollabEditorLocation | null,
): FollowState {
  return {
    mode: "following",
    targetUserId,
    returnLocation: currentLocation,
  };
}

/**
 * Stops voluntary following while preserving any remembered `returnLocation`.
 */
export function stopFollowing(state: FollowState): FollowState {
  return {
    mode: "idle",
    targetUserId: null,
    returnLocation: state.returnLocation,
  };
}

/**
 * Pauses voluntary following immediately when the user scrolls manually,
 * keeping `returnLocation` intact for one-click return.
 */
export function pauseFollowOnManualScroll(state: FollowState): FollowState {
  if (state.mode !== "following") {
    return state;
  }
  return {
    mode: "paused",
    targetUserId: state.targetUserId,
    returnLocation: state.returnLocation,
  };
}

/**
 * One-shot jump to a partner's location without enabling continuous follow.
 * Remembers `currentLocation` as `returnLocation`.
 */
export function jumpOnceToPartner(
  presence: Pick<
    CollabPresenceEvent,
    "fileId" | "filePath" | "line" | "column" | "anchor" | "head"
  >,
  currentLocation: CollabEditorLocation | null,
): {
  readonly nextState: FollowState;
  readonly target: FollowNavigationTarget;
} {
  return {
    nextState: {
      mode: "idle",
      targetUserId: null,
      returnLocation: currentLocation,
    },
    target: {
      fileId: presence.fileId,
      ...(presence.filePath !== undefined ? { filePath: presence.filePath } : {}),
      ...(presence.line !== undefined ? { line: presence.line } : {}),
      ...(presence.column !== undefined ? { column: presence.column } : {}),
      anchor: presence.anchor,
      head: presence.head,
    },
  };
}

/**
 * Resolves whether an incoming presence event should move the viewport.
 * Security/UX invariant (#128): NEVER triggers a file/scroll jump from mere
 * presence — only returns a target when `state.mode === "following"` and
 * `state.targetUserId === presence.userId`.
 */
export function resolveFollowTargetOnPresence(
  state: FollowState,
  presence: Pick<
    CollabPresenceEvent,
    "userId" | "fileId" | "filePath" | "line" | "column" | "anchor" | "head"
  >,
): FollowNavigationTarget | null {
  if (state.mode !== "following" || state.targetUserId !== presence.userId) {
    return null;
  }
  return {
    fileId: presence.fileId,
    ...(presence.filePath !== undefined ? { filePath: presence.filePath } : {}),
    ...(presence.line !== undefined ? { line: presence.line } : {}),
    ...(presence.column !== undefined ? { column: presence.column } : {}),
    anchor: presence.anchor,
    head: presence.head,
  };
}

/**
 * Consumes the remembered `returnLocation` so the editor can jump back to the
 * user's previous file and line and resets follow state to idle.
 */
export function consumeReturnLocation(state: FollowState): {
  readonly location: CollabEditorLocation | null;
  readonly nextState: FollowState;
} {
  return {
    location: state.returnLocation,
    nextState: createInitialFollowState(),
  };
}

export class CollabClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CollabClientError";
    this.status = status;
    this.code = code;
  }
}

export interface CollabClientOptions {
  readonly workspaceId: string;
  readonly selfUserId: string;
  /** The id under which this page also saves files alone. */
  readonly clientSessionId: string;
  readonly apiFetch: ApiFetchLike;
  readonly authClient?: AuthClient;
  readonly baseUrl?: string;
  readonly sseFetch?: FetchLike;
  readonly visibilitySource?: VisibilitySource;
  readonly presenceThrottleMs?: number;
  readonly now?: () => number;
  readonly journal?: Pick<DirtyJournal, "put" | "delete">;
  /** The text of a file that is not connected with an editor has changed. */
  readonly onFileTextChange?: (fileId: string, content: string) => void;
  readonly onParticipantsChange?: (
    participants: readonly CollabParticipant[],
    hasTeacherGuest: boolean,
  ) => void;
  readonly onPresence?: (event: CollabPresenceEvent) => void;
  readonly onHandoverChange?: (
    pendingHandover: CollabHandoverRequestState | null,
    event?: CollabHandoverEvent,
  ) => void;
  readonly onSessionNoteChange?: (
    note: string,
    event?: CollabSessionNoteEvent,
  ) => void;
  readonly onSyncStatusChange?: (status: CollabSyncStatus, files: SharedFilesState) => void;
  /** Files were added, renamed, removed or locked, or might have been during a break. */
  readonly onFilesChanged?: () => void;
  /** The work was protected from being shown on the beamer, or released again. */
  readonly onBeamerOptOut?: (optedOut: boolean) => void;
  readonly onEvicted?: (reason: string) => void;
  readonly onStatusChange?: (status: FetchSseStatus) => void;
  readonly onError?: (error: unknown) => void;
}

function createDefaultBrowserVisibilitySource(): VisibilitySource | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  return {
    get isHidden() {
      return document.hidden;
    },
    subscribe(listener: (hidden: boolean) => void) {
      const handler = () => {
        listener(document.hidden);
      };
      document.addEventListener("visibilitychange", handler);
      return () => {
        document.removeEventListener("visibilitychange", handler);
      };
    },
  };
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

async function parseErrorResponse(res: Response): Promise<CollabClientError> {
  let code = `http_${res.status}`;
  let message = `Collaboration request failed with HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown };
    if (typeof body.code === "string" && body.code.length > 0) {
      code = body.code;
    }
    if (typeof body.message === "string" && body.message.length > 0) {
      message = body.message;
    }
  } catch {
    // Ignore JSON parse errors on error responses.
  }
  return new CollabClientError(res.status, code, message);
}

/**
 * Zone-1 realtime pair-programming client controller.
 *
 * Security & privacy invariants:
 * - Strictly 0 bytes local browser storage (100% ephemeral RAM state)
 * - Strictly 0 `innerHTML` and 0 `SharedArrayBuffer`
 * - Uses `apiFetch` (Bearer + CSRF) for REST mutations and `FetchSSEClient`
 *   for `workspace:<wsId>` WebKit-safe SSE streaming
 * - Enforces <= 4 Hz (`>= 250 ms`) client-side presence throttling
 * - `files` sends and receives the text of all files, see `SharedFileSet`
 */
export class CollabClient {
  readonly workspaceId: string;
  readonly selfUserId: string;
  readonly files: SharedFileSet;

  private readonly apiFetch: ApiFetchLike;
  private readonly authClient: AuthClient | undefined;
  private readonly baseUrl: string;
  private readonly sseFetch: FetchLike | undefined;
  private readonly visibilitySource: VisibilitySource | undefined;
  private readonly presenceThrottleMs: number;
  private readonly nowFn: () => number;

  private readonly onParticipantsChangeCb:
    | ((
        participants: readonly CollabParticipant[],
        hasTeacherGuest: boolean,
      ) => void)
    | undefined;
  private readonly onPresenceCb:
    | ((event: CollabPresenceEvent) => void)
    | undefined;
  private readonly onHandoverChangeCb:
    | ((
        pendingHandover: CollabHandoverRequestState | null,
        event?: CollabHandoverEvent,
      ) => void)
    | undefined;
  private readonly onSessionNoteChangeCb:
    | ((note: string, event?: CollabSessionNoteEvent) => void)
    | undefined;
  private readonly onSyncStatusChangeCb:
    | ((status: CollabSyncStatus, files: SharedFilesState) => void)
    | undefined;
  private readonly onFilesChangedCb: (() => void) | undefined;
  private readonly onBeamerOptOutCb: ((optedOut: boolean) => void) | undefined;
  private readonly onEvictedCb: ((reason: string) => void) | undefined;
  private readonly onStatusChangeCb:
    | ((status: FetchSseStatus) => void)
    | undefined;
  private readonly onErrorCb: ((error: unknown) => void) | undefined;

  private sseClient: FetchSSEClient | null = null;
  private hasOpenedSseOnce = false;
  private joined = false;
  private disposed = false;
  private role: CollabRole = "navigator";
  private colorSlot = 0;
  private participants: readonly CollabParticipant[] = [];
  private hasTeacherGuest = false;
  private pendingHandover: CollabHandoverRequestState | null = null;
  private sessionNote = "";
  private syncStatus: CollabSyncStatus = "disconnected";
  private filesState: SharedFilesState = "synced";
  private isStreamOpen = false;
  private isCatchingUp = false;
  private rejoining: Promise<boolean> | null = null;

  private lastPresenceSentAtMs = -Infinity;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPresence: {
    readonly fileId: string;
    readonly anchor: number;
    readonly head: number;
    readonly filePath?: string;
    readonly line?: number;
    readonly column?: number;
  } | null = null;

  constructor(options: CollabClientOptions) {
    this.workspaceId = options.workspaceId;
    this.selfUserId = options.selfUserId;
    this.apiFetch = options.apiFetch;
    this.authClient = options.authClient;
    this.baseUrl = options.baseUrl ?? "";
    this.sseFetch = options.sseFetch;
    this.visibilitySource =
      options.visibilitySource ?? createDefaultBrowserVisibilitySource();
    this.presenceThrottleMs = Math.max(
      MIN_PRESENCE_THROTTLE_MS,
      options.presenceThrottleMs ?? MIN_PRESENCE_THROTTLE_MS,
    );
    this.nowFn = options.now ?? (() => Date.now());
    this.onParticipantsChangeCb = options.onParticipantsChange;
    this.onPresenceCb = options.onPresence;
    this.onHandoverChangeCb = options.onHandoverChange;
    this.onSessionNoteChangeCb = options.onSessionNoteChange;
    this.onSyncStatusChangeCb = options.onSyncStatusChange;
    this.onFilesChangedCb = options.onFilesChanged;
    this.onBeamerOptOutCb = options.onBeamerOptOut;
    this.onEvictedCb = options.onEvicted;
    this.onStatusChangeCb = options.onStatusChange;
    this.onErrorCb = options.onError;
    this.files = new SharedFileSet({
      workspaceId: options.workspaceId,
      clientSessionId: options.clientSessionId,
      apiFetch: options.apiFetch,
      rejoin: () => this.rejoin(),
      onStateChange: () => this.updateSyncStatus(),
      onFilesChanged: () => this.onFilesChangedCb?.(),
      ...(options.journal !== undefined ? { journal: options.journal } : {}),
      ...(options.onFileTextChange !== undefined
        ? { onTextChange: options.onFileTextChange }
        : {}),
    });
  }

  isJoined(): boolean {
    return this.joined && !this.disposed;
  }

  getRole(): CollabRole {
    return this.role;
  }

  getColorSlot(): number {
    return this.colorSlot;
  }

  getParticipants(): readonly CollabParticipant[] {
    return this.participants;
  }

  getHasTeacherGuest(): boolean {
    return this.hasTeacherGuest;
  }

  getPendingHandover(): CollabHandoverRequestState | null {
    return this.pendingHandover;
  }

  getSessionNote(): string {
    return this.sessionNote;
  }

  getSyncStatus(): CollabSyncStatus {
    return this.syncStatus;
  }

  private setSyncStatus(next: CollabSyncStatus): void {
    const filesState = this.files.state;
    if (this.syncStatus === next && this.filesState === filesState) {
      return;
    }
    this.syncStatus = next;
    this.filesState = filesState;
    this.onSyncStatusChangeCb?.(next, filesState);
  }

  /** One status covers the connection and all files. */
  private updateSyncStatus(): void {
    if (!this.joined || this.disposed) {
      this.setSyncStatus("disconnected");
      return;
    }
    const { state } = this.files;
    if (state === "refused") {
      this.setSyncStatus("refused");
    } else if (state === "retrying" || (!this.isStreamOpen && this.hasOpenedSseOnce)) {
      this.setSyncStatus("reconnecting");
    } else if (this.isCatchingUp) {
      this.setSyncStatus("resyncing");
    } else {
      this.setSyncStatus(state === "pending" || !this.isStreamOpen ? "connected" : "synced");
    }
  }

  private buildCollabPath(suffix: string): string {
    return `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(this.workspaceId)}/collab${suffix}`;
  }

  /**
   * Joins the workspace collaboration session and opens the `workspace:<wsId>` SSE stream.
   */
  async join(
    preferredRole?: "driver" | "navigator",
  ): Promise<CollabJoinResponse> {
    if (this.disposed) {
      throw new CollabClientError(
        400,
        "collab_client_disposed",
        "CollabClient has already been disposed",
      );
    }

    const data = await this.requestJoin(preferredRole);
    if (this.disposed) {
      // Client was torn down while join was in flight; best-effort leave.
      void this.apiFetch(this.buildCollabPath("/leave"), {
        method: "POST",
      }).catch(() => {});
      return data;
    }

    this.joined = true;
    this.role = data.role;
    this.colorSlot = data.colorSlot;
    this.participants = data.participants;
    this.hasTeacherGuest = data.hasTeacherGuest;
    this.pendingHandover = data.pendingHandover ?? null;
    this.sessionNote = data.sessionNote ?? "";
    this.onParticipantsChangeCb?.(this.participants, this.hasTeacherGuest);
    if (this.pendingHandover !== null) {
      this.onHandoverChangeCb?.(this.pendingHandover);
    }
    if (this.sessionNote.length > 0) {
      this.onSessionNoteChangeCb?.(this.sessionNote);
    }

    this.connectSseStream();
    globalThis.addEventListener?.("pagehide", this.handlePageHide);
    return data;
  }

  private async requestJoin(
    preferredRole?: "driver" | "navigator",
  ): Promise<CollabJoinResponse> {
    const res = await this.apiFetch(this.buildCollabPath("/join"), {
      method: "POST",
      body: JSON.stringify(
        preferredRole !== undefined ? { preferredRole } : {},
      ),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return (await res.json()) as CollabJoinResponse;
  }

  /**
   * Joins again after the server has ended our participation although this page is still open, e.g.
   * because another tab of the same person has left or the connection was interrupted for long.
   * Resolves to `false` if that is not possible.
   */
  private rejoin(): Promise<boolean> {
    this.rejoining ??= this.requestJoin(this.role === "navigator" ? "navigator" : undefined)
      .then((data) => {
        if (!this.joined || this.disposed) {
          return false;
        }
        this.applyParticipantsUpdate(data.participants, data.hasTeacherGuest);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.rejoining = null;
      });
    return this.rejoining;
  }

  /** Otherwise somebody who has closed the page would stay in the session for the others. */
  private readonly handlePageHide = (): void => {
    void this.apiFetch(this.buildCollabPath("/leave"), {
      method: "POST",
      keepalive: true,
    }).catch(() => {});
  };

  /**
   * Leaves the collaboration session and cleanly tears down the SSE stream and timers.
   */
  async leave(): Promise<CollabLeaveResponse | null> {
    const wasJoined = this.joined;
    this.joined = false;
    this.stopSession();
    await this.disconnectSseStream();

    this.participants = [];
    this.hasTeacherGuest = false;
    this.pendingHandover = null;
    this.sessionNote = "";
    this.setSyncStatus("disconnected");
    this.onParticipantsChangeCb?.(this.participants, false);
    this.onHandoverChangeCb?.(null);
    this.onSessionNoteChangeCb?.("");

    if (!wasJoined) {
      return null;
    }

    try {
      const res = await this.apiFetch(this.buildCollabPath("/leave"), {
        method: "POST",
      });
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as CollabLeaveResponse;
    } catch {
      return null;
    }
  }

  private stopSession(): void {
    this.files.close();
    this.isStreamOpen = false;
    this.clearPresenceTimer();
    this.pendingPresence = null;
    globalThis.removeEventListener?.("pagehide", this.handlePageHide);
  }

  /**
   * Permanently disposes this client instance, tearing down SSE and leaving if active.
   */
  async destroy(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    await this.leave();
  }

  /**
   * Switches a participant's role between `driver` and `navigator`
   * (authorized for workspace owner or course teacher).
   */
  async setRole(
    targetUserId: string,
    role: "driver" | "navigator",
  ): Promise<CollabRoleUpdateResponse> {
    const res = await this.apiFetch(this.buildCollabPath("/role"), {
      method: "POST",
      body: JSON.stringify({ targetUserId, role }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = (await res.json()) as CollabRoleUpdateResponse;
    this.applyParticipantsUpdate(
      data.participants,
      data.participants.some((p) => p.role === "teacher_guest"),
    );
    return data;
  }

  /**
   * Requests keyboard handover as an active `navigator` collaborator.
   */
  async requestHandover(): Promise<CollabHandoverResponse> {
    const res = await this.apiFetch(this.buildCollabPath("/handover/request"), {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = (await res.json()) as CollabHandoverResponse;
    this.pendingHandover = data.pendingHandover ?? null;
    this.applyParticipantsUpdate(
      data.participants,
      data.participants.some((p) => p.role === "teacher_guest"),
    );
    this.onHandoverChangeCb?.(this.pendingHandover);
    return data;
  }

  /**
   * Accepts or declines a pending keyboard-handover request.
   */
  async respondHandover(
    accept: boolean,
    requesterUserId?: string,
  ): Promise<CollabHandoverResponse> {
    const res = await this.apiFetch(this.buildCollabPath("/handover/respond"), {
      method: "POST",
      body: JSON.stringify({
        accept,
        ...(requesterUserId !== undefined ? { requesterUserId } : {}),
      }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = (await res.json()) as CollabHandoverResponse;
    this.pendingHandover = data.pendingHandover ?? null;
    this.applyParticipantsUpdate(
      data.participants,
      data.participants.some((p) => p.role === "teacher_guest"),
    );
    this.onHandoverChangeCb?.(this.pendingHandover);
    return data;
  }

  /**
   * Updates the ephemeral in-RAM session note (max 160 chars, 0 persistence).
   */
  async setSessionNote(note: string): Promise<CollabSessionNoteResponse> {
    const bounded = note.slice(0, COLLAB_SESSION_NOTE_MAX_LENGTH);
    const res = await this.apiFetch(this.buildCollabPath("/note"), {
      method: "POST",
      body: JSON.stringify({ note: bounded }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = (await res.json()) as CollabSessionNoteResponse;
    this.sessionNote = data.note;
    this.onSessionNoteChangeCb?.(this.sessionNote);
    return data;
  }

  /**
   * Sends collaborator cursor/selection/location presence throttled to <= 4 Hz (`>= 250 ms`).
   * Coalesces rapid movements and flushes the final resting cursor position at the
   * end of the throttle window.
   */
  updatePresence(input: CollabPresenceUpdateInput): void {
    if (this.disposed || !this.joined) {
      return;
    }
    const anchor = clampNonNegativeInt(input.anchor);
    const head = clampNonNegativeInt(input.head);
    const line =
      input.line !== undefined && Number.isFinite(input.line)
        ? Math.max(1, Math.floor(input.line))
        : undefined;
    const column =
      input.column !== undefined && Number.isFinite(input.column)
        ? Math.max(1, Math.floor(input.column))
        : undefined;
    const filePath =
      input.filePath !== undefined && input.filePath.trim().length > 0
        ? input.filePath.trim().slice(0, 120)
        : undefined;

    const payload = {
      fileId: input.fileId,
      anchor,
      head,
      ...(filePath !== undefined ? { filePath } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    };

    const now = this.nowFn();
    const elapsed = now - this.lastPresenceSentAtMs;

    if (elapsed >= this.presenceThrottleMs) {
      this.clearPresenceTimer();
      this.pendingPresence = null;
      this.lastPresenceSentAtMs = now;
      this.dispatchPresenceRequest(payload);
      return;
    }

    this.pendingPresence = payload;
    if (this.presenceTimer === null) {
      const waitMs = Math.max(1, this.presenceThrottleMs - elapsed);
      this.presenceTimer = setTimeout(() => {
        this.presenceTimer = null;
        if (this.disposed || !this.joined || this.pendingPresence === null) {
          this.pendingPresence = null;
          return;
        }
        const next = this.pendingPresence;
        this.pendingPresence = null;
        this.lastPresenceSentAtMs = this.nowFn();
        this.dispatchPresenceRequest(next);
      }, waitMs);
    }
  }

  /**
   * Backwards-compatible wrapper for `updatePresence`.
   */
  sendPresence(fileId: string, cursorPos: number, selectionEnd: number): void {
    this.updatePresence({
      fileId,
      anchor: cursorPos,
      head: selectionEnd,
    });
  }

  private dispatchPresenceRequest(payload: {
    readonly fileId: string;
    readonly anchor: number;
    readonly head: number;
    readonly filePath?: string;
    readonly line?: number;
    readonly column?: number;
  }): void {
    void this.apiFetch(this.buildCollabPath("/presence"), {
      method: "POST",
      body: JSON.stringify(payload),
    }).catch((err: unknown) => {
      if (!this.disposed) {
        this.onErrorCb?.(err);
      }
    });
  }

  private connectSseStream(): void {
    if (this.sseClient !== null) {
      return;
    }

    this.hasOpenedSseOnce = false;
    const topic = `workspace:${this.workspaceId}` as const;

    const client = new FetchSSEClient({
      baseUrl: this.baseUrl,
      topics: [topic],
      ...(this.authClient !== undefined ? { authClient: this.authClient } : {}),
      ...(this.sseFetch !== undefined ? { fetch: this.sseFetch } : {}),
      ...(this.visibilitySource !== undefined
        ? { visibilitySource: this.visibilitySource }
        : {}),
      onEvent: (event: RealtimeEvent) => {
        this.handleRealtimeEvent(event);
      },
      onMessage: (message: SseMessage) => {
        this.handleRawSseMessage(message);
      },
      onEvicted: (reason: string) => {
        this.handleEviction(reason);
      },
      onStatusChange: (status: FetchSseStatus) => {
        this.onStatusChangeCb?.(status);

        this.isStreamOpen = status === "open";
        if (status === "open") {
          const isReconnect = this.hasOpenedSseOnce;
          this.hasOpenedSseOnce = true;
          if (this.joined && !this.disposed) {
            this.catchUp(isReconnect);
          }
        }
        this.updateSyncStatus();
      },
      onError: (error: unknown) => {
        if (!this.disposed) {
          this.onErrorCb?.(error);
        }
      },
    });

    this.sseClient = client;
    client.connect();
  }

  /** To be called after files were shared: they may have changed since they were loaded. */
  catchUpIfConnected(): void {
    // Otherwise this happens as soon as the stream is open.
    if (this.isStreamOpen) {
      this.catchUp(false);
    }
  }

  /**
   * The stream replays recent events, but not after a long break or a restart of the server, and
   * not what happened between reading the files and the first connection.
   */
  private catchUp(isReconnect: boolean): void {
    this.isCatchingUp = isReconnect;
    if (isReconnect) {
      void this.rejoin();
      this.onFilesChangedCb?.();
    }
    void this.files.catchUpAll().finally(() => {
      this.isCatchingUp = false;
      this.updateSyncStatus();
    });
  }

  private async disconnectSseStream(): Promise<void> {
    const client = this.sseClient;
    this.sseClient = null;
    if (client !== null) {
      await client.disconnect();
    }
  }

  private handleRealtimeEvent(event: RealtimeEvent): void {
    if (this.disposed || !this.joined) {
      return;
    }

    switch (event.type) {
      case "workspace.files_changed":
        if (event.workspaceId === this.workspaceId) {
          this.onFilesChangedCb?.();
        }
        break;
      case "beamer.optout":
        if (event.workspaceId === this.workspaceId) {
          this.onBeamerOptOutCb?.(event.optedOut);
        }
        break;
      case "collab.update":
        if (event.workspaceId === this.workspaceId && !this.files.receive(event)) {
          this.onFilesChangedCb?.();
        }
        break;
      case "collab.presence":
        if (event.workspaceId === this.workspaceId) {
          this.onPresenceCb?.({
            workspaceId: event.workspaceId,
            fileId: event.fileId,
            userId: event.userId,
            displayName: event.displayName,
            colorSlot: event.colorSlot,
            role: event.role,
            anchor: event.anchor,
            head: event.head,
            ...(event.filePath !== undefined
              ? { filePath: event.filePath }
              : {}),
            ...(event.line !== undefined ? { line: event.line } : {}),
            ...(event.column !== undefined ? { column: event.column } : {}),
          });
        }
        break;
      case "collab.participants":
        if (event.workspaceId === this.workspaceId) {
          this.applyParticipantsUpdate(
            event.participants,
            event.hasTeacherGuest,
          );
        }
        break;
      case "collab.handover":
        if (event.workspaceId === this.workspaceId) {
          this.pendingHandover =
            event.status === "requested" ? (event.request ?? null) : null;
          this.onHandoverChangeCb?.(this.pendingHandover, {
            workspaceId: event.workspaceId,
            status: event.status,
            ...(event.request !== undefined ? { request: event.request } : {}),
            ...(event.resolvedByUserId !== undefined
              ? { resolvedByUserId: event.resolvedByUserId }
              : {}),
            ...(event.newDriverUserId !== undefined
              ? { newDriverUserId: event.newDriverUserId }
              : {}),
          });
        }
        break;
      case "collab.note":
        if (event.workspaceId === this.workspaceId) {
          this.sessionNote = event.note;
          this.onSessionNoteChangeCb?.(this.sessionNote, {
            workspaceId: event.workspaceId,
            note: event.note,
            updatedByUserId: event.updatedByUserId,
            updatedByDisplayName: event.updatedByDisplayName,
            updatedAt: event.updatedAt,
          });
        }
        break;
      default:
        break;
    }
  }

  private handleRawSseMessage(message: SseMessage): void {
    if (this.disposed || !this.joined) {
      return;
    }
    if (message.event === "collab.evicted") {
      let reason = "collab_evicted";
      try {
        const parsed = JSON.parse(message.data) as {
          reason?: unknown;
          workspaceId?: unknown;
        };
        if (
          typeof parsed.workspaceId === "string" &&
          parsed.workspaceId !== this.workspaceId
        ) {
          return;
        }
        if (typeof parsed.reason === "string" && parsed.reason.length > 0) {
          reason = parsed.reason;
        }
      } catch {
        // Use fallback reason string.
      }
      this.handleEviction(reason);
    }
  }

  private handleEviction(reason: string): void {
    if (!this.joined && this.sseClient === null) {
      return;
    }
    this.joined = false;
    this.stopSession();
    this.participants = [];
    this.hasTeacherGuest = false;
    this.pendingHandover = null;
    this.sessionNote = "";
    this.setSyncStatus("disconnected");
    const client = this.sseClient;
    this.sseClient = null;
    if (client !== null) {
      void client.disconnect();
    }
    this.onParticipantsChangeCb?.([], false);
    this.onHandoverChangeCb?.(null);
    this.onSessionNoteChangeCb?.("");
    this.onEvictedCb?.(reason);
  }

  private applyParticipantsUpdate(
    participants: readonly CollabParticipant[],
    hasTeacherGuest: boolean,
  ): void {
    this.participants = participants;
    this.hasTeacherGuest = hasTeacherGuest;
    const selfEntry = participants.find((p) => p.userId === this.selfUserId);
    if (selfEntry !== undefined) {
      this.role = selfEntry.role;
      this.colorSlot = selfEntry.colorSlot;
    } else if (this.joined && !this.disposed) {
      void this.rejoin();
    }
    this.onParticipantsChangeCb?.(participants, hasTeacherGuest);
  }

  private clearPresenceTimer(): void {
    if (this.presenceTimer !== null) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
    }
  }
}
