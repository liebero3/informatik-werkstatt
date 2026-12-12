import {
  OIDE_API_PREFIX,
  type CollabFileStateResponse,
  type CollabJoinResponse,
  type CollabLeaveResponse,
  type CollabParticipant,
  type CollabPushUpdatesResponse,
  type CollabRole,
  type CollabRoleUpdateResponse,
  type CollabSerializedUpdate,
  type RealtimeEvent,
} from "@oide/contracts";
import {
  FetchSSEClient,
  type AuthClient,
  type FetchLike,
  type FetchSseStatus,
  type SseMessage,
  type VisibilitySource,
} from "@oide/client-core";

export const MIN_PRESENCE_THROTTLE_MS = 250 as const;

export type ApiFetchLike = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export interface CollabRemoteUpdateEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly version: number;
  readonly updates: readonly CollabSerializedUpdate[];
}

export interface CollabPresenceEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly colorSlot: number;
  readonly role: CollabRole;
  readonly anchor: number;
  readonly head: number;
}

export type CollabPushResult =
  | {
      readonly ok: true;
      readonly response: CollabPushUpdatesResponse;
    }
  | {
      readonly ok: false;
      readonly resynced: true;
      readonly state: CollabFileStateResponse;
    };

export type IncomingCollabUpdateDecision =
  | { readonly kind: "already_applied" }
  | { readonly kind: "gap" }
  | {
      readonly kind: "apply";
      readonly updates: readonly CollabSerializedUpdate[];
    };

/**
 * Compares a server-confirmed update batch ending at `batchEndVersion` against the
 * local `@codemirror/collab` `syncedVersion`:
 * - Drops updates whose version is `<= syncedVersion` (already applied via own-ACK or SSE replay).
 * - Signals a genuine `"gap"` only when `firstVersion > syncedVersion + 1`.
 * - Slices overlapping replay batches so only unseen updates (`version > syncedVersion`) are applied.
 */
export function filterIncomingCollabUpdates(
  syncedVersion: number,
  batchEndVersion: number,
  updates: readonly CollabSerializedUpdate[],
): IncomingCollabUpdateDecision {
  if (updates.length === 0 || batchEndVersion <= syncedVersion) {
    return { kind: "already_applied" };
  }
  const firstVersion = batchEndVersion - updates.length + 1;
  if (firstVersion > syncedVersion + 1) {
    return { kind: "gap" };
  }
  const skipCount = Math.max(0, syncedVersion - firstVersion + 1);
  const unseen = skipCount > 0 ? updates.slice(skipCount) : updates;
  if (unseen.length === 0) {
    return { kind: "already_applied" };
  }
  return { kind: "apply", updates: unseen };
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
  readonly apiFetch: ApiFetchLike;
  readonly authClient?: AuthClient;
  readonly baseUrl?: string;
  readonly sseFetch?: FetchLike;
  readonly visibilitySource?: VisibilitySource;
  readonly presenceThrottleMs?: number;
  readonly now?: () => number;
  readonly onParticipantsChange?: (
    participants: readonly CollabParticipant[],
    hasTeacherGuest: boolean,
  ) => void;
  readonly onRemoteUpdates?: (event: CollabRemoteUpdateEvent) => void;
  readonly onPresence?: (event: CollabPresenceEvent) => void;
  readonly onResync?: (state: CollabFileStateResponse) => void;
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
 * - Automatically resyncs full file state on HTTP 409 version mismatch and SSE reconnect
 */
export class CollabClient {
  static readonly filterIncomingUpdates = filterIncomingCollabUpdates;

  readonly workspaceId: string;
  readonly selfUserId: string;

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
  private readonly onRemoteUpdatesCb:
    | ((event: CollabRemoteUpdateEvent) => void)
    | undefined;
  private readonly onPresenceCb:
    | ((event: CollabPresenceEvent) => void)
    | undefined;
  private readonly onResyncCb:
    | ((state: CollabFileStateResponse) => void)
    | undefined;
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
  private activeFileId: string | null = null;

  private lastPresenceSentAtMs = -Infinity;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPresence: {
    readonly fileId: string;
    readonly anchor: number;
    readonly head: number;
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
    this.onRemoteUpdatesCb = options.onRemoteUpdates;
    this.onPresenceCb = options.onPresence;
    this.onResyncCb = options.onResync;
    this.onEvictedCb = options.onEvicted;
    this.onStatusChangeCb = options.onStatusChange;
    this.onErrorCb = options.onError;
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

  getActiveFileId(): string | null {
    return this.activeFileId;
  }

  setActiveFileId(fileId: string | null): void {
    this.activeFileId = fileId;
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

    const res = await this.apiFetch(this.buildCollabPath("/join"), {
      method: "POST",
      body: JSON.stringify(
        preferredRole !== undefined ? { preferredRole } : {},
      ),
    });

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    const data = (await res.json()) as CollabJoinResponse;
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
    this.onParticipantsChangeCb?.(this.participants, this.hasTeacherGuest);

    this.connectSseStream();
    return data;
  }

  /**
   * Leaves the collaboration session and cleanly tears down the SSE stream and timers.
   */
  async leave(): Promise<CollabLeaveResponse | null> {
    const wasJoined = this.joined;
    this.joined = false;
    this.clearPresenceTimer();
    this.pendingPresence = null;
    await this.disconnectSseStream();

    this.participants = [];
    this.hasTeacherGuest = false;
    this.onParticipantsChangeCb?.(this.participants, false);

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
   * Fetches the authoritative document state and version for a file.
   */
  async fetchFileState(fileId: string): Promise<CollabFileStateResponse> {
    this.activeFileId = fileId;
    const res = await this.apiFetch(
      this.buildCollabPath(`/files/${encodeURIComponent(fileId)}/state`),
      { method: "GET" },
    );
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const state = (await res.json()) as CollabFileStateResponse;
    this.applyParticipantsUpdate(
      state.participants,
      state.participants.some((p) => p.role === "teacher_guest"),
    );
    return state;
  }

  /**
   * Pushes local `@codemirror/collab` updates to the authority.
   * On HTTP `409` version mismatch, automatically fetches the authoritative file
   * state and invokes `onResync` so the editor can recover cleanly.
   */
  async pushUpdates(
    fileId: string,
    version: number,
    updates: readonly CollabSerializedUpdate[],
  ): Promise<CollabPushResult> {
    if (updates.length === 0) {
      return {
        ok: true,
        response: {
          workspaceId: this.workspaceId,
          fileId,
          version,
          acceptedCount: 0,
        },
      };
    }

    this.activeFileId = fileId;
    const res = await this.apiFetch(
      this.buildCollabPath(`/files/${encodeURIComponent(fileId)}/updates`),
      {
        method: "POST",
        body: JSON.stringify({ version, updates }),
      },
    );

    if (res.status === 409) {
      const state = await this.fetchFileState(fileId);
      if (!this.disposed && this.joined) {
        this.onResyncCb?.(state);
      }
      return { ok: false, resynced: true, state };
    }

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    const response = (await res.json()) as CollabPushUpdatesResponse;
    return { ok: true, response };
  }

  /**
   * Sends collaborator cursor/selection presence throttled to <= 4 Hz (`>= 250 ms`).
   * Coalesces rapid movements and flushes the final resting cursor position at the
   * end of the throttle window.
   */
  sendPresence(fileId: string, cursorPos: number, selectionEnd: number): void {
    if (this.disposed || !this.joined) {
      return;
    }
    const anchor = clampNonNegativeInt(cursorPos);
    const head = clampNonNegativeInt(selectionEnd);
    const now = this.nowFn();
    const elapsed = now - this.lastPresenceSentAtMs;

    if (elapsed >= this.presenceThrottleMs) {
      this.clearPresenceTimer();
      this.pendingPresence = null;
      this.lastPresenceSentAtMs = now;
      this.dispatchPresenceRequest(fileId, anchor, head);
      return;
    }

    this.pendingPresence = { fileId, anchor, head };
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
        this.dispatchPresenceRequest(next.fileId, next.anchor, next.head);
      }, waitMs);
    }
  }

  private dispatchPresenceRequest(
    fileId: string,
    anchor: number,
    head: number,
  ): void {
    void this.apiFetch(this.buildCollabPath("/presence"), {
      method: "POST",
      body: JSON.stringify({ fileId, anchor, head }),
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

        // Resync active file after reconnect or return from background tab
        if (status === "open") {
          const isReconnect = this.hasOpenedSseOnce;
          this.hasOpenedSseOnce = true;
          if (
            isReconnect &&
            this.joined &&
            !this.disposed &&
            this.activeFileId !== null
          ) {
            const targetFileId = this.activeFileId;
            void this.fetchFileState(targetFileId)
              .then((state) => {
                if (
                  !this.disposed &&
                  this.joined &&
                  this.activeFileId === targetFileId
                ) {
                  this.onResyncCb?.(state);
                }
              })
              .catch((err: unknown) => {
                if (!this.disposed) {
                  this.onErrorCb?.(err);
                }
              });
          }
        }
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
      case "collab.update":
        if (event.workspaceId === this.workspaceId) {
          this.onRemoteUpdatesCb?.({
            workspaceId: event.workspaceId,
            fileId: event.fileId,
            version: event.version,
            updates: event.updates,
          });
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
    this.clearPresenceTimer();
    this.pendingPresence = null;
    this.participants = [];
    this.hasTeacherGuest = false;
    const client = this.sseClient;
    this.sseClient = null;
    if (client !== null) {
      void client.disconnect();
    }
    this.onParticipantsChangeCb?.([], false);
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
