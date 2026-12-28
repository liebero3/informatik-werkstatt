import { createHash } from "node:crypto";
import {
  COLLAB_SESSION_NOTE_MAX_LENGTH,
  isHiddenTestConventionPath,
  type CollabChangeSetJson,
  type CollabFileStateResponse,
  type CollabHandoverRequestState,
  type CollabHandoverResponse,
  type CollabJoinResponse,
  type CollabLeaveResponse,
  type CollabParticipant,
  type CollabPushUpdatesResponse,
  type CollabRole,
  type CollabRoleUpdateResponse,
  type CollabSerializedUpdate,
  type CollabSessionNoteResponse,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import type { RealtimeBroker } from "./broker.js";

export const MAX_STUDENT_COLLABORATORS = 4;
export const COLLAB_COLOR_SLOT_COUNT = 8;
const DEFAULT_FLUSH_DEBOUNCE_MS = 3_000;
const DEFAULT_PRESENCE_THROTTLE_MS = 250;
const MAX_HISTORY_UPDATES_PER_FILE = 500;
const MAX_COLLAB_DOC_BYTES = 256 * 1024;
const MAX_CHANGESET_OPS = 512;
const MAX_CHANGESET_INSERT_BYTES = 128 * 1024;
const MAX_PRESENCE_FILE_PATH_LENGTH = 120;
const MAX_PRESENCE_LINE = 1_000_000;
const MAX_PRESENCE_COLUMN = 100_000;
/** Identical for missing and hidden files, so nobody can probe ids for hidden tests. */
const FILE_NOT_FOUND_MESSAGE = "File not found";
// eslint-disable-next-line no-control-regex
const COLLAB_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

function sanitizeCollabText(raw: string, maxLength: number): string {
  return raw
    .replace(COLLAB_CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export class CollabError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    statusCode: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CollabError";
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Normalizes line endings (`\r\n` and lone `\r`) to `\n` so server document
 * offsets match CodeMirror 6 `Text.of(...)` UTF-16 positions identically.
 */
export function normalizeLineEndings(text: string): string {
  if (!text.includes("\r")) {
    return text;
  }
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Applies a CodeMirror 6 `ChangeSet.toJSON()` representation to a UTF-16 JS string.
 *
 * CM6 ChangeSet JSON format:
 * - integer `n >= 0`: retain `n` UTF-16 code units from the current document position
 * - array `[deleteLen, ...insertedLines]`: delete `deleteLen` code units and insert
 *   `insertedLines.join("\n")` (an array `[deleteLen]` deletes without inserting).
 *
 * Enforces strict op-count and inserted-byte bounds, forbids raw `\n`/`\r` inside
 * individual line elements, and requires exact document-length coverage.
 */
export function applyCm6ChangeSetJson(
  doc: string,
  changes: CollabChangeSetJson,
): string {
  if (!Array.isArray(changes) || changes.length > MAX_CHANGESET_OPS) {
    throw new CollabError(
      "collab_invalid_changeset",
      400,
      `ChangeSet exceeds maximum of ${MAX_CHANGESET_OPS} operations`,
    );
  }

  let pos = 0;
  let totalInsertedBytes = 0;
  const parts: string[] = [];

  for (const item of changes) {
    if (typeof item === "number") {
      if (!Number.isInteger(item) || item < 0) {
        throw new CollabError(
          "collab_invalid_changeset",
          400,
          "Invalid retain length in ChangeSet",
        );
      }
      if (pos + item > doc.length) {
        throw new CollabError(
          "collab_invalid_changeset",
          400,
          "ChangeSet retain length exceeds document length",
        );
      }
      if (item > 0) {
        parts.push(doc.slice(pos, pos + item));
        pos += item;
      }
      continue;
    }

    if (!Array.isArray(item) || item.length === 0 || item.length > MAX_CHANGESET_OPS) {
      throw new CollabError(
        "collab_invalid_changeset",
        400,
        "Invalid replacement entry in ChangeSet",
      );
    }

    const delLen = item[0];
    if (typeof delLen !== "number" || !Number.isInteger(delLen) || delLen < 0) {
      throw new CollabError(
        "collab_invalid_changeset",
        400,
        "Invalid delete length in ChangeSet",
      );
    }
    if (pos + delLen > doc.length) {
      throw new CollabError(
        "collab_invalid_changeset",
        400,
        "ChangeSet delete length exceeds document length",
      );
    }
    pos += delLen;

    if (item.length > 1) {
      const insertedLines: string[] = [];
      for (let i = 1; i < item.length; i += 1) {
        const line = item[i];
        if (typeof line !== "string") {
          throw new CollabError(
            "collab_invalid_changeset",
            400,
            "ChangeSet inserted line must be a string",
          );
        }
        if (line.includes("\n") || line.includes("\r")) {
          throw new CollabError(
            "collab_invalid_changeset",
            400,
            "ChangeSet line elements must not contain raw newline or carriage-return characters",
          );
        }
        insertedLines.push(line);
      }
      const insertedText = insertedLines.join("\n");
      totalInsertedBytes += Buffer.byteLength(insertedText, "utf8");
      if (totalInsertedBytes > MAX_CHANGESET_INSERT_BYTES) {
        throw new CollabError(
          "collab_invalid_changeset",
          400,
          `ChangeSet inserted payload exceeds maximum of ${MAX_CHANGESET_INSERT_BYTES} bytes`,
        );
      }
      parts.push(insertedText);
    }
  }

  if (pos !== doc.length) {
    throw new CollabError(
      "collab_invalid_changeset",
      400,
      `ChangeSet length mismatch: consumed ${pos} of ${doc.length} characters`,
    );
  }

  const nextDoc = parts.join("");
  if (Buffer.byteLength(nextDoc, "utf8") > MAX_COLLAB_DOC_BYTES) {
    throw new CollabError(
      "collab_doc_too_large",
      413,
      `Collaborative document exceeds maximum size of ${MAX_COLLAB_DOC_BYTES} bytes`,
    );
  }
  return nextDoc;
}

function sha256TextHex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface ActiveParticipant {
  readonly userId: number;
  readonly displayName: string;
  role: CollabRole;
  readonly colorSlot: number;
  readonly joinedAtMs: number;
}

interface HistoryEntry {
  readonly version: number;
  readonly update: CollabSerializedUpdate;
}

interface CollabFileDoc {
  readonly fileId: number;
  readonly mimeType: string;
  readonly isLocked: boolean;
  readonly isHiddenTest: boolean;
  doc: string;
  version: number;
  dirtyRevision: number;
  flushedRevision: number;
  readonly history: HistoryEntry[];
  readonly pendingContributors: Set<number>;
}

interface PendingHandover {
  readonly requesterUserId: number;
  readonly requesterDisplayName: string;
  readonly requestedAtMs: number;
}

interface WorkspaceCollabSession {
  readonly workspaceId: number;
  readonly participants: Map<number, ActiveParticipant>;
  readonly files: Map<number, CollabFileDoc>;
  readonly lastPresenceByUser: Map<number, number>;
  pendingHandover: PendingHandover | null;
  sessionNote: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

interface WorkspaceFileRow {
  readonly id: number;
  readonly path: string;
  readonly mime_type: string;
  readonly content_text: string;
  readonly version: number;
  readonly is_locked: number;
  readonly is_hidden_test: number;
}

export interface CollabAuthorityOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly broker: RealtimeBroker;
  readonly flushDebounceMs?: number;
  readonly presenceThrottleMs?: number;
}

export interface CollabJoinParams {
  readonly workspaceId: number;
  readonly userId: number;
  readonly displayName: string;
  readonly isTeacherGuest: boolean;
  readonly isWorkspaceOwner: boolean;
  readonly preferredRole?: "driver" | "navigator";
}

export interface CollabPushUpdatesParams {
  readonly workspaceId: number;
  readonly fileId: number;
  readonly userId: number;
  readonly isStaff: boolean;
  readonly clientVersion: number;
  readonly updates: readonly CollabSerializedUpdate[];
}

export interface CollabPresenceParams {
  readonly workspaceId: number;
  readonly fileId: number;
  readonly userId: number;
  readonly isStaff?: boolean;
  readonly anchor: number;
  readonly head: number;
  readonly filePath?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface CollabRequestHandoverParams {
  readonly workspaceId: number;
  readonly userId: number;
}

export interface CollabRespondHandoverParams {
  readonly workspaceId: number;
  readonly actorUserId: number;
  readonly isWorkspaceOwner: boolean;
  readonly isTeacherGuest: boolean;
  readonly accept: boolean;
  readonly requesterUserId?: number;
}

export interface CollabSetSessionNoteParams {
  readonly workspaceId: number;
  readonly userId: number;
  readonly note: string;
}

/**
 * Server-authoritative in-memory Operational-Transform authority for realtime
 * pair-programming and live-help sessions backed by `fetch`-SSE 2.0, CAS blob
 * persistence, and SQLite `workspace_collaborators`.
 */
export class CollabAuthority {
  private readonly dbManager: DatabaseManager;
  private readonly casStore: CasBlobStore;
  private readonly broker: RealtimeBroker;
  private readonly flushDebounceMs: number;
  private readonly presenceThrottleMs: number;

  private readonly sessions = new Map<number, WorkspaceCollabSession>();
  private readonly flushInFlight = new Map<number, Promise<void>>();

  constructor(options: CollabAuthorityOptions) {
    this.dbManager = options.dbManager;
    this.casStore = options.casStore;
    this.broker = options.broker;
    this.flushDebounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.presenceThrottleMs =
      options.presenceThrottleMs ?? DEFAULT_PRESENCE_THROTTLE_MS;
  }

  private loadActiveParticipantsFromDb(workspaceId: number): ActiveParticipant[] {
    const rows = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT wc.user_id, wc.collab_role, wc.color_slot, wc.joined_at, u.display_name
             FROM workspace_collaborators wc
             JOIN users u ON u.id = wc.user_id
            WHERE wc.workspace_id = ? AND wc.left_at IS NULL
            ORDER BY wc.joined_at ASC`,
        )
        .all(workspaceId) as Array<{
        user_id: number;
        collab_role: CollabRole;
        color_slot: number;
        joined_at: number;
        display_name: string;
      }>;
    });

    return rows.map((row) => ({
      userId: row.user_id,
      displayName: row.display_name,
      role: row.collab_role,
      colorSlot: row.color_slot,
      joinedAtMs: row.joined_at,
    }));
  }

  /**
   * Returns an existing in-memory session or hydrates one from SQLite ONLY if
   * active collaborators exist (avoids unbounded RAM allocation on read-only probes).
   */
  private getExistingOrHydrateSession(
    workspaceId: number,
  ): WorkspaceCollabSession | null {
    const existing = this.sessions.get(workspaceId);
    if (existing !== undefined) {
      return existing;
    }
    const dbParticipants = this.loadActiveParticipantsFromDb(workspaceId);
    if (dbParticipants.length === 0) {
      return null;
    }
    const session: WorkspaceCollabSession = {
      workspaceId,
      participants: new Map<number, ActiveParticipant>(),
      files: new Map<number, CollabFileDoc>(),
      lastPresenceByUser: new Map<number, number>(),
      pendingHandover: null,
      sessionNote: "",
      flushTimer: null,
    };
    for (const p of dbParticipants) {
      session.participants.set(p.userId, p);
    }
    this.sessions.set(workspaceId, session);
    return session;
  }

  private getOrCreateSession(workspaceId: number): WorkspaceCollabSession {
    const existing = this.getExistingOrHydrateSession(workspaceId);
    if (existing !== undefined && existing !== null) {
      return existing;
    }
    const session: WorkspaceCollabSession = {
      workspaceId,
      participants: new Map<number, ActiveParticipant>(),
      files: new Map<number, CollabFileDoc>(),
      lastPresenceByUser: new Map<number, number>(),
      pendingHandover: null,
      sessionNote: "",
      flushTimer: null,
    };
    this.sessions.set(workspaceId, session);
    return session;
  }

  private serializePendingHandover(
    pending: PendingHandover | null,
  ): CollabHandoverRequestState | undefined {
    if (pending === null) {
      return undefined;
    }
    return {
      requesterUserId: String(pending.requesterUserId),
      requesterDisplayName: pending.requesterDisplayName,
      requestedAt: new Date(pending.requestedAtMs).toISOString(),
    };
  }

  private serializeParticipantsList(
    participants: Iterable<ActiveParticipant>,
  ): CollabParticipant[] {
    return [...participants]
      .sort((a, b) => a.joinedAtMs - b.joinedAtMs || a.userId - b.userId)
      .map((p) => ({
        userId: String(p.userId),
        displayName: p.displayName,
        role: p.role,
        colorSlot: p.colorSlot,
        joinedAt: new Date(p.joinedAtMs).toISOString(),
      }));
  }

  private serializeParticipants(
    session: WorkspaceCollabSession,
  ): CollabParticipant[] {
    return this.serializeParticipantsList(session.participants.values());
  }

  private countActiveStudents(session: WorkspaceCollabSession): number {
    let count = 0;
    for (const p of session.participants.values()) {
      if (p.role !== "teacher_guest") {
        count += 1;
      }
    }
    return count;
  }

  private pickColorSlot(session: WorkspaceCollabSession): number {
    const used = new Set<number>();
    for (const p of session.participants.values()) {
      used.add(p.colorSlot);
    }
    for (let slot = 0; slot < COLLAB_COLOR_SLOT_COUNT; slot += 1) {
      if (!used.has(slot)) {
        return slot;
      }
    }
    return session.participants.size % COLLAB_COLOR_SLOT_COUNT;
  }

  private hasActiveTeacherGuest(session: WorkspaceCollabSession): boolean {
    for (const p of session.participants.values()) {
      if (p.role === "teacher_guest") {
        return true;
      }
    }
    return false;
  }

  private broadcastParticipants(session: WorkspaceCollabSession): void {
    const participants = this.serializeParticipants(session);
    this.broker.publish(`workspace:${session.workspaceId}`, {
      type: "collab.participants",
      workspaceId: String(session.workspaceId),
      participants,
      hasTeacherGuest: this.hasActiveTeacherGuest(session),
    });
  }

  private readWorkspaceFileRow(
    workspaceId: number,
    fileId: number,
  ): WorkspaceFileRow | undefined {
    return this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT id, path, mime_type, content_text, version, is_locked, is_hidden_test
             FROM workspace_files
            WHERE id = ? AND workspace_id = ? AND is_folder = 0`,
        )
        .get(fileId, workspaceId) as WorkspaceFileRow | undefined;
    });
  }

  private assertNotHiddenTest(isHiddenTest: boolean, isStaff: boolean): void {
    if (!isHiddenTest) {
      return;
    }
    if (!isStaff) {
      throw new CollabError("file_not_found", 404, FILE_NOT_FOUND_MESSAGE);
    }
    throw new CollabError(
      "hidden_test_collab_forbidden",
      403,
      "Hidden test files cannot be accessed or edited via collaboration",
    );
  }

  private getOrLoadFileDoc(
    session: WorkspaceCollabSession,
    fileId: number,
    isStaff: boolean,
  ): CollabFileDoc {
    const existing = session.files.get(fileId);
    if (existing !== undefined) {
      this.assertNotHiddenTest(existing.isHiddenTest, isStaff);
      return existing;
    }

    const row = this.readWorkspaceFileRow(session.workspaceId, fileId);
    if (row === undefined) {
      throw new CollabError(
        "file_not_found",
        404,
        FILE_NOT_FOUND_MESSAGE,
      );
    }

    const isHiddenTest = row.is_hidden_test === 1;
    this.assertNotHiddenTest(isHiddenTest, isStaff);

    const fileDoc: CollabFileDoc = {
      fileId: row.id,
      mimeType: row.mime_type,
      isLocked: row.is_locked === 1,
      isHiddenTest,
      doc: normalizeLineEndings(row.content_text),
      version: row.version,
      dirtyRevision: 0,
      flushedRevision: 0,
      history: [],
      pendingContributors: new Set<number>(),
    };
    session.files.set(fileId, fileDoc);
    return fileDoc;
  }

  /** Text of a jointly edited file while the database does not have it yet. */
  readUnsavedContent(workspaceId: number, fileId: number): string | undefined {
    const fileDoc = this.sessions.get(workspaceId)?.files.get(fileId);
    return fileDoc !== undefined && fileDoc.dirtyRevision > fileDoc.flushedRevision
      ? fileDoc.doc
      : undefined;
  }

  /** Drops cached documents whose rows were replaced; the next access reads the new row. */
  forgetFiles(workspaceId: number, fileIds: readonly number[]): void {
    const files = this.sessions.get(workspaceId)?.files;
    for (const fileId of fileIds) {
      files?.delete(fileId);
    }
  }

  private scheduleFlush(session: WorkspaceCollabSession): void {
    if (session.flushTimer !== null) {
      return;
    }
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      void this.flushWorkspace(session.workspaceId).catch(() => {
        // Never allow background flush errors to trigger unhandledRejection;
        // dirtyRevision > flushedRevision remains set for retry or shutdown drain.
      });
    }, this.flushDebounceMs);
    session.flushTimer.unref?.();
  }

  /**
   * Checks whether `userId` is currently an active collaborator on `workspaceId`.
   */
  isActiveCollaborator(workspaceId: number, userId: number): boolean {
    const session = this.sessions.get(workspaceId);
    if (session !== undefined && session.participants.has(userId)) {
      return true;
    }
    return this.dbManager.read((db) => {
      const row = db
        .prepare(
          `SELECT 1 AS ok
             FROM workspace_collaborators
            WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
        )
        .get(workspaceId, userId) as { ok: number } | undefined;
      return row !== undefined;
    });
  }

  /**
   * Joins a user into a workspace collaboration session.
   *
   * Security invariants:
   * - Max 4 student collaborators (`teacher_guest` does not consume student slots).
   * - Non-owner classmates ALWAYS join as read-only `"navigator"` (cannot self-promote
   *   via `preferredRole: "driver"`). Only the workspace owner, course staff
   *   (`"teacher_guest"`), or an explicit `POST /role` promotion grants write access.
   */
  join(params: CollabJoinParams): CollabJoinResponse {
    const session = this.getOrCreateSession(params.workspaceId);
    const existing = session.participants.get(params.userId);
    if (existing !== undefined) {
      const participants = this.serializeParticipants(session);
      const pendingHandover = this.serializePendingHandover(session.pendingHandover);
      return {
        workspaceId: String(params.workspaceId),
        role: existing.role,
        colorSlot: existing.colorSlot,
        participants,
        hasTeacherGuest: this.hasActiveTeacherGuest(session),
        ...(pendingHandover !== undefined ? { pendingHandover } : {}),
        ...(session.sessionNote.length > 0 ? { sessionNote: session.sessionNote } : {}),
      };
    }

    if (!params.isTeacherGuest) {
      const studentCount = this.countActiveStudents(session);
      if (studentCount >= MAX_STUDENT_COLLABORATORS) {
        throw new CollabError(
          "collab_room_full",
          409,
          `Collaborative session is full (maximum ${MAX_STUDENT_COLLABORATORS} students)`,
          { maxStudents: MAX_STUDENT_COLLABORATORS },
        );
      }
    }

    let role: CollabRole;
    if (params.isTeacherGuest) {
      role = "teacher_guest";
    } else if (params.isWorkspaceOwner) {
      role = params.preferredRole ?? "driver";
    } else {
      // Non-owner classmates ALWAYS start as read-only navigator.
      role = "navigator";
    }

    const colorSlot = this.pickColorSlot(session);
    const joinedAtMs = Date.now();

    const participant: ActiveParticipant = {
      userId: params.userId,
      displayName: params.displayName,
      role,
      colorSlot,
      joinedAtMs,
    };

    this.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspace_collaborators (
           workspace_id, user_id, collab_role, color_slot, joined_at, left_at
         ) VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT(workspace_id, user_id) DO UPDATE SET
           collab_role = excluded.collab_role,
           color_slot = excluded.color_slot,
           joined_at = excluded.joined_at,
           left_at = NULL`,
      ).run(params.workspaceId, params.userId, role, colorSlot, joinedAtMs);
    }, "collab:join");

    session.participants.set(params.userId, participant);
    this.broadcastParticipants(session);

    const pendingHandover = this.serializePendingHandover(session.pendingHandover);
    return {
      workspaceId: String(params.workspaceId),
      role,
      colorSlot,
      participants: this.serializeParticipants(session),
      hasTeacherGuest: this.hasActiveTeacherGuest(session),
      ...(pendingHandover !== undefined ? { pendingHandover } : {}),
      ...(session.sessionNote.length > 0 ? { sessionNote: session.sessionNote } : {}),
    };
  }

  /**
   * Removes a participant from a workspace collaboration session.
   * Flushes dirty files to CAS + SQLite when the last participant leaves.
   */
  async leave(
    workspaceId: number,
    userId: number,
  ): Promise<CollabLeaveResponse> {
    const session = this.getExistingOrHydrateSession(workspaceId);
    const leftAtMs = Date.now();

    if (session === null) {
      this.dbManager.writeTx((db) => {
        db.prepare(
          `UPDATE workspace_collaborators
              SET left_at = ?
            WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
        ).run(leftAtMs, workspaceId, userId);
      }, "collab:leave");
      return {
        workspaceId: String(workspaceId),
        left: false,
        participants: [],
      };
    }

    const existed = session.participants.delete(userId);
    session.lastPresenceByUser.delete(userId);

    if (session.pendingHandover?.requesterUserId === userId) {
      session.pendingHandover = null;
      this.broker.publish(`workspace:${workspaceId}`, {
        type: "collab.handover",
        workspaceId: String(workspaceId),
        status: "cancelled",
        resolvedByUserId: String(userId),
      });
    }

    this.dbManager.writeTx((db) => {
      db.prepare(
        `UPDATE workspace_collaborators
            SET left_at = ?
          WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
      ).run(leftAtMs, workspaceId, userId);
    }, "collab:leave");

    this.broadcastParticipants(session);
    const participants = this.serializeParticipants(session);

    if (session.participants.size === 0) {
      // Clear ephemeral RAM state synchronously BEFORE awaiting async flush
      // so a participant rejoining mid-flush never sees stale note or handover state.
      session.sessionNote = "";
      session.pendingHandover = null;
      await this.flushWorkspace(workspaceId);
      if (session.participants.size === 0) {
        if (session.flushTimer !== null) {
          clearTimeout(session.flushTimer);
          session.flushTimer = null;
        }
        this.sessions.delete(workspaceId);
      }
    }

    return {
      workspaceId: String(workspaceId),
      left: existed,
      participants,
    };
  }

  /**
   * Immediately evicts a user from all active collaboration sessions AND severs
   * any open `workspace:*` SSE streams owned by that user (invoked on exam entry/resume).
   */
  async evictUserFromAllSessions(userId: number): Promise<number> {
    const workspaceIds = new Set<number>();

    for (const [wsId, session] of this.sessions.entries()) {
      if (session.participants.has(userId)) {
        workspaceIds.add(wsId);
      }
    }

    const dbRows = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT workspace_id
             FROM workspace_collaborators
            WHERE user_id = ? AND left_at IS NULL`,
        )
        .all(userId) as Array<{ workspace_id: number }>;
    });
    for (const row of dbRows) {
      workspaceIds.add(row.workspace_id);
    }

    let evicted = 0;
    for (const wsId of workspaceIds) {
      await this.leave(wsId, userId);
      evicted += 1;
    }

    // Sever all active workspace:* SSE streams for this user immediately!
    this.broker.evictOwnerTopicStreams(
      `user:${userId}`,
      "workspace:",
      "session_revoked",
    );

    return evicted;
  }

  /**
   * Switches a student collaborator between `driver` and `navigator`.
   */
  updateRole(params: {
    readonly workspaceId: number;
    readonly targetUserId: number;
    readonly role: "driver" | "navigator";
  }): CollabRoleUpdateResponse {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    if (session === null) {
      throw new CollabError(
        "collab_participant_not_found",
        404,
        "Target user is not an active collaborator in this workspace",
      );
    }
    const target = session.participants.get(params.targetUserId);
    if (target === undefined) {
      throw new CollabError(
        "collab_participant_not_found",
        404,
        "Target user is not an active collaborator in this workspace",
      );
    }
    if (target.role === "teacher_guest") {
      throw new CollabError(
        "collab_cannot_change_teacher_role",
        400,
        "Cannot change role of a teacher_guest collaborator",
      );
    }

    target.role = params.role;
    this.dbManager.writeTx((db) => {
      db.prepare(
        `UPDATE workspace_collaborators
            SET collab_role = ?
          WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
      ).run(params.role, params.workspaceId, params.targetUserId);
    }, "collab:role");

    if (session.pendingHandover?.requesterUserId === params.targetUserId) {
      session.pendingHandover = null;
      this.broker.publish(`workspace:${params.workspaceId}`, {
        type: "collab.handover",
        workspaceId: String(params.workspaceId),
        status: "cancelled",
      });
    }

    this.broadcastParticipants(session);

    return {
      workspaceId: String(params.workspaceId),
      participants: this.serializeParticipants(session),
    };
  }

  /**
   * Returns the authoritative full text, monotonic version, and participant list
   * for deterministic resync (e.g. after iPad 9s background teardown or disconnect).
   * Does NOT allocate persistent `sessions` Map entries when no session is active.
   */
  getFileState(
    workspaceId: number,
    fileId: number,
    options?: { readonly isStaff?: boolean },
  ): CollabFileStateResponse {
    const isStaff = options?.isStaff === true;
    const session = this.getExistingOrHydrateSession(workspaceId);
    if (session !== null) {
      const fileDoc = this.getOrLoadFileDoc(session, fileId, isStaff);
      const pendingHandover = this.serializePendingHandover(session.pendingHandover);
      return {
        workspaceId: String(workspaceId),
        fileId: String(fileId),
        version: fileDoc.version,
        content: fileDoc.doc,
        contentSha256: sha256TextHex(fileDoc.doc),
        participants: this.serializeParticipants(session),
        ...(pendingHandover !== undefined ? { pendingHandover } : {}),
        ...(session.sessionNote.length > 0 ? { sessionNote: session.sessionNote } : {}),
      };
    }

    // No active collab session: read directly from SQLite without leaking a Map entry.
    const row = this.readWorkspaceFileRow(workspaceId, fileId);
    if (row === undefined) {
      throw new CollabError(
        "file_not_found",
        404,
        FILE_NOT_FOUND_MESSAGE,
      );
    }
    this.assertNotHiddenTest(row.is_hidden_test === 1, isStaff);
    const normalized = normalizeLineEndings(row.content_text);
    return {
      workspaceId: String(workspaceId),
      fileId: String(fileId),
      version: row.version,
      content: normalized,
      contentSha256: sha256TextHex(normalized),
      participants: [],
    };
  }

  /**
   * Accepts a batch of CM6 operational-transform updates at `clientVersion`.
   * Rejects `navigator` edits with 403, `is_locked` files with 403, `is_hidden_test`
   * files unconditionally, and stale versions with 409.
   */
  pushUpdates(params: CollabPushUpdatesParams): CollabPushUpdatesResponse {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    const participant = session?.participants.get(params.userId);
    if (session === null || participant === undefined) {
      throw new CollabError(
        "collab_not_joined",
        403,
        "Join the collaboration session before pushing updates",
      );
    }
    if (participant.role === "navigator") {
      throw new CollabError(
        "collab_read_only_navigator",
        403,
        "Navigator role is read-only; switch to driver to edit",
      );
    }

    const fileDoc = this.getOrLoadFileDoc(session, params.fileId, params.isStaff);
    if (fileDoc.isLocked) {
      throw new CollabError(
        "file_locked",
        403,
        "This file is locked and cannot be edited",
      );
    }

    if (params.clientVersion !== fileDoc.version) {
      const missedUpdates =
        params.clientVersion < fileDoc.version
          ? fileDoc.history
              .filter((entry) => entry.version > params.clientVersion)
              .map((entry) => entry.update)
          : [];
      const hasCompleteCatchup =
        params.clientVersion < fileDoc.version &&
        missedUpdates.length === fileDoc.version - params.clientVersion;

      throw new CollabError(
        "collab_version_conflict",
        409,
        `Version mismatch: expected ${fileDoc.version}, got ${params.clientVersion}`,
        {
          serverVersion: fileDoc.version,
          ...(hasCompleteCatchup ? { missedUpdates } : { resyncRequired: true }),
        },
      );
    }

    // Apply all updates atomically in memory before mutating fileDoc.
    let nextDoc = fileDoc.doc;
    for (const update of params.updates) {
      nextDoc = applyCm6ChangeSetJson(nextDoc, update.changes);
    }

    fileDoc.doc = nextDoc;
    for (const update of params.updates) {
      fileDoc.version += 1;
      fileDoc.history.push({ version: fileDoc.version, update });
    }
    while (fileDoc.history.length > MAX_HISTORY_UPDATES_PER_FILE) {
      fileDoc.history.shift();
    }
    fileDoc.dirtyRevision += 1;
    fileDoc.pendingContributors.add(params.userId);

    this.scheduleFlush(session);

    this.broker.publish(`workspace:${params.workspaceId}`, {
      type: "collab.update",
      workspaceId: String(params.workspaceId),
      fileId: String(params.fileId),
      version: fileDoc.version,
      updates: [...params.updates],
    });

    return {
      workspaceId: String(params.workspaceId),
      fileId: String(params.fileId),
      version: fileDoc.version,
      acceptedCount: params.updates.length,
    };
  }

  /**
   * Broadcasts ephemeral cursor/selection/location presence over SSE, throttled to ~4 Hz
   * per user with zero SQLite writes and zero Map allocation for non-joined callers.
   * Never broadcasts presence for `is_hidden_test = 1` or hidden-test convention paths.
   */
  publishPresence(params: CollabPresenceParams): { readonly broadcast: boolean } {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    const participant = session?.participants.get(params.userId);
    if (session === null || participant === undefined) {
      throw new CollabError(
        "collab_not_joined",
        403,
        "Join the collaboration session before sending presence",
      );
    }

    const fileRow = this.readWorkspaceFileRow(params.workspaceId, params.fileId);
    if (fileRow !== undefined && fileRow.is_hidden_test === 1) {
      this.assertNotHiddenTest(true, params.isStaff === true);
    }

    if (fileRow === undefined && params.isStaff !== true) {
      throw new CollabError("file_not_found", 404, FILE_NOT_FOUND_MESSAGE);
    }

    let safeFilePath: string | undefined;
    if (fileRow !== undefined) {
      if (!isHiddenTestConventionPath(fileRow.path)) {
        safeFilePath = sanitizeCollabText(fileRow.path, MAX_PRESENCE_FILE_PATH_LENGTH);
      }
    } else if (params.filePath !== undefined) {
      const sanitized = sanitizeCollabText(
        params.filePath,
        MAX_PRESENCE_FILE_PATH_LENGTH,
      );
      if (sanitized.length > 0 && !isHiddenTestConventionPath(sanitized)) {
        safeFilePath = sanitized;
      }
    }

    const safeLine =
      params.line !== undefined && Number.isInteger(params.line)
        ? Math.min(MAX_PRESENCE_LINE, Math.max(1, params.line))
        : undefined;
    const safeColumn =
      params.column !== undefined && Number.isInteger(params.column)
        ? Math.min(MAX_PRESENCE_COLUMN, Math.max(1, params.column))
        : undefined;

    const nowMs = Date.now();
    const lastMs = session.lastPresenceByUser.get(params.userId) ?? 0;
    if (nowMs - lastMs < this.presenceThrottleMs) {
      return { broadcast: false };
    }
    session.lastPresenceByUser.set(params.userId, nowMs);

    this.broker.publish(`workspace:${params.workspaceId}`, {
      type: "collab.presence",
      workspaceId: String(params.workspaceId),
      fileId: String(params.fileId),
      userId: String(participant.userId),
      displayName: participant.displayName,
      colorSlot: participant.colorSlot,
      role: participant.role,
      anchor: params.anchor,
      head: params.head,
      ...(safeFilePath !== undefined && safeFilePath.length > 0
        ? { filePath: safeFilePath }
        : {}),
      ...(safeLine !== undefined ? { line: safeLine } : {}),
      ...(safeColumn !== undefined ? { column: safeColumn } : {}),
    });

    return { broadcast: true };
  }

  /**
   * Creates a pending keyboard-handover request from an active `navigator`.
   * Security invariant: never promotes the requester without explicit confirmation
   * by the active `driver`, workspace owner, or `teacher_guest`.
   */
  requestHandover(params: CollabRequestHandoverParams): CollabHandoverResponse {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    const participant = session?.participants.get(params.userId);
    if (session === null || participant === undefined) {
      throw new CollabError(
        "collab_not_joined",
        403,
        "Join the collaboration session before requesting keyboard handover",
      );
    }
    if (participant.role !== "navigator") {
      throw new CollabError(
        "collab_handover_not_needed",
        409,
        "Only a navigator collaborator can request keyboard handover",
      );
    }

    const pending: PendingHandover = {
      requesterUserId: participant.userId,
      requesterDisplayName: participant.displayName,
      requestedAtMs: Date.now(),
    };
    session.pendingHandover = pending;
    const serialized = this.serializePendingHandover(pending)!;

    this.broker.publish(`workspace:${params.workspaceId}`, {
      type: "collab.handover",
      workspaceId: String(params.workspaceId),
      status: "requested",
      request: serialized,
    });

    return {
      workspaceId: String(params.workspaceId),
      status: "requested",
      pendingHandover: serialized,
      participants: this.serializeParticipants(session),
    };
  }

  /**
   * Accepts or declines a pending keyboard-handover request.
   *
   * Security invariants:
   * - Accepting (`accept: true`) is strictly restricted to an active `driver`,
   *   the workspace owner, or a `teacher_guest` — a `navigator` (including the
   *   requester) can NEVER self-promote.
   * - Accepting atomically demotes previous student driver(s) to `navigator` and
   *   promotes the requester to `driver` in SQLite and RAM.
   * - Declining (`accept: false`) is allowed for active `driver`, owner, `teacher_guest`,
   *   or the requester themselves (cancelling their own pending request).
   */
  respondHandover(params: CollabRespondHandoverParams): CollabHandoverResponse {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    if (session === null || session.pendingHandover === null) {
      throw new CollabError(
        "collab_no_pending_handover",
        404,
        "No pending keyboard handover request exists",
      );
    }

    const pending = session.pendingHandover;
    if (
      params.requesterUserId !== undefined &&
      params.requesterUserId !== pending.requesterUserId
    ) {
      throw new CollabError(
        "collab_no_pending_handover",
        404,
        "Pending keyboard handover request does not match requesterUserId",
      );
    }

    const actor = session.participants.get(params.actorUserId);
    const canConfirmHandover =
      params.isWorkspaceOwner ||
      params.isTeacherGuest ||
      actor?.role === "driver" ||
      actor?.role === "teacher_guest";

    if (params.accept) {
      if (params.actorUserId === pending.requesterUserId) {
        throw new CollabError(
          "collab_handover_self_accept_forbidden",
          403,
          "A collaborator cannot accept their own keyboard handover request",
        );
      }
      if (!canConfirmHandover) {
        throw new CollabError(
          "collab_handover_respond_forbidden",
          403,
          "Only the active driver, workspace owner, or course teacher can confirm a keyboard handover",
        );
      }

      const requester = session.participants.get(pending.requesterUserId);
      if (requester === undefined) {
        session.pendingHandover = null;
        this.broker.publish(`workspace:${params.workspaceId}`, {
          type: "collab.handover",
          workspaceId: String(params.workspaceId),
          status: "cancelled",
        });
        throw new CollabError(
          "collab_participant_not_found",
          404,
          "Requesting collaborator is no longer in the session",
        );
      }
      if (requester.role !== "navigator") {
        session.pendingHandover = null;
        this.broker.publish(`workspace:${params.workspaceId}`, {
          type: "collab.handover",
          workspaceId: String(params.workspaceId),
          status: "cancelled",
        });
        throw new CollabError(
          "collab_handover_stale",
          409,
          "Requesting collaborator is no longer a navigator",
        );
      }

      // Atomically swap roles in SQLite first, then update in-memory state.
      const demotedUserIds: number[] = [];
      for (const participant of session.participants.values()) {
        if (
          participant.role === "driver" &&
          participant.userId !== requester.userId
        ) {
          demotedUserIds.push(participant.userId);
        }
      }

      this.dbManager.writeTx((db) => {
        const demoteStmt = db.prepare(
          `UPDATE workspace_collaborators
              SET collab_role = 'navigator'
            WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
        );
        for (const uid of demotedUserIds) {
          demoteStmt.run(params.workspaceId, uid);
        }
        db.prepare(
          `UPDATE workspace_collaborators
              SET collab_role = 'driver'
            WHERE workspace_id = ? AND user_id = ? AND left_at IS NULL`,
        ).run(params.workspaceId, requester.userId);
      }, "collab:handover-accept");

      for (const uid of demotedUserIds) {
        const p = session.participants.get(uid);
        if (p !== undefined) {
          p.role = "navigator";
        }
      }
      requester.role = "driver";
      session.pendingHandover = null;

      this.broadcastParticipants(session);
      this.broker.publish(`workspace:${params.workspaceId}`, {
        type: "collab.handover",
        workspaceId: String(params.workspaceId),
        status: "accepted",
        resolvedByUserId: String(params.actorUserId),
        newDriverUserId: String(requester.userId),
      });

      return {
        workspaceId: String(params.workspaceId),
        status: "accepted",
        resolvedByUserId: String(params.actorUserId),
        newDriverUserId: String(requester.userId),
        participants: this.serializeParticipants(session),
      };
    }

    // Decline or requester self-cancel
    const isRequesterSelf = params.actorUserId === pending.requesterUserId;
    if (!canConfirmHandover && !isRequesterSelf) {
      throw new CollabError(
        "collab_handover_respond_forbidden",
        403,
        "Not authorized to decline this keyboard handover request",
      );
    }

    const status = !canConfirmHandover && isRequesterSelf ? "cancelled" : "declined";
    session.pendingHandover = null;

    this.broker.publish(`workspace:${params.workspaceId}`, {
      type: "collab.handover",
      workspaceId: String(params.workspaceId),
      status,
      resolvedByUserId: String(params.actorUserId),
    });

    return {
      workspaceId: String(params.workspaceId),
      status,
      resolvedByUserId: String(params.actorUserId),
      participants: this.serializeParticipants(session),
    };
  }

  /**
   * Updates the strictly ephemeral in-RAM session note (max 160 chars, 0 SQLite writes).
   * Automatically cleared when the session ends or is emptied.
   */
  setSessionNote(params: CollabSetSessionNoteParams): CollabSessionNoteResponse {
    const session = this.getExistingOrHydrateSession(params.workspaceId);
    const participant = session?.participants.get(params.userId);
    if (session === null || participant === undefined) {
      throw new CollabError(
        "collab_not_joined",
        403,
        "Join the collaboration session before updating the session note",
      );
    }

    const sanitized = sanitizeCollabText(
      params.note,
      COLLAB_SESSION_NOTE_MAX_LENGTH,
    );
    session.sessionNote = sanitized;
    const updatedAt = new Date().toISOString();

    this.broker.publish(`workspace:${params.workspaceId}`, {
      type: "collab.note",
      workspaceId: String(params.workspaceId),
      note: sanitized,
      updatedByUserId: String(participant.userId),
      updatedByDisplayName: participant.displayName,
      updatedAt,
    });

    return {
      workspaceId: String(params.workspaceId),
      note: sanitized,
      updatedByUserId: String(participant.userId),
      updatedByDisplayName: participant.displayName,
      updatedAt,
    };
  }

  /**
   * Records contributor user IDs for a snapshot (zero keystroke surveillance).
   */
  recordSnapshotContributors(
    snapshotId: number,
    workspaceId: number,
    extraUserIds?: readonly number[],
  ): void {
    const contributorIds = new Set<number>(extraUserIds ?? []);
    const session = this.sessions.get(workspaceId);
    if (session !== undefined) {
      for (const userId of session.participants.keys()) {
        contributorIds.add(userId);
      }
      for (const fileDoc of session.files.values()) {
        for (const userId of fileDoc.pendingContributors) {
          contributorIds.add(userId);
        }
        fileDoc.pendingContributors.clear();
      }
    }
    if (contributorIds.size === 0) {
      return;
    }

    this.dbManager.writeTx((db) => {
      const stmt = db.prepare(
        "INSERT OR IGNORE INTO snapshot_contributors (snapshot_id, user_id) VALUES (?, ?)",
      );
      for (const userId of contributorIds) {
        stmt.run(snapshotId, userId);
      }
    }, "collab:snapshot-contributors");
  }

  /**
   * Persists all dirty collaborative files for a workspace atomically to CAS + `workspace_files`.
   * Uses monotonic `dirtyRevision` vs `flushedRevision` so edits arriving mid-flush
   * are guaranteed to be persisted on a follow-up pass.
   */
  async flushWorkspace(workspaceId: number): Promise<void> {
    const inFlight = this.flushInFlight.get(workspaceId);
    if (inFlight !== undefined) {
      await inFlight;
    }

    const session = this.sessions.get(workspaceId);
    if (session === undefined) {
      return;
    }

    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }

    const run = (async () => {
      const dirtyFiles = [...session.files.values()].filter(
        (f) => f.dirtyRevision > f.flushedRevision,
      );
      if (dirtyFiles.length === 0) {
        return;
      }

      const snapshots = dirtyFiles.map((fileDoc) => ({
        fileDoc,
        fileId: fileDoc.fileId,
        mimeType: fileDoc.mimeType,
        doc: fileDoc.doc,
        version: fileDoc.version,
        targetRevision: fileDoc.dirtyRevision,
      }));

      const persistedBlobs: Array<{
        readonly fileDoc: CollabFileDoc;
        readonly fileId: number;
        readonly doc: string;
        readonly version: number;
        readonly targetRevision: number;
        readonly sha256: string;
        readonly sizeBytes: number;
      }> = [];

      for (const snap of snapshots) {
        const buf = Buffer.from(snap.doc, "utf8");
        const blob = await this.casStore.put(buf, { mimeType: snap.mimeType });
        persistedBlobs.push({
          fileDoc: snap.fileDoc,
          fileId: snap.fileId,
          doc: snap.doc,
          version: snap.version,
          targetRevision: snap.targetRevision,
          sha256: blob.sha256,
          sizeBytes: blob.uncompressedBytes,
        });
      }

      if (this.dbManager.isClosed()) {
        return;
      }

      this.dbManager.writeTx((db) => {
        const updateFile = db.prepare(
          `UPDATE workspace_files
              SET content_text = ?,
                  content_sha256 = ?,
                  size_bytes = ?,
                  version = MAX(version, ?),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ? AND workspace_id = ? AND is_locked = 0 AND is_hidden_test = 0`,
        );
        for (const item of persistedBlobs) {
          updateFile.run(
            item.doc,
            item.sha256,
            item.sizeBytes,
            item.version,
            item.fileId,
            workspaceId,
          );
        }
        db.prepare(
          `UPDATE workspaces
              SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(workspaceId);
      }, "collab:flush");

      let hasMoreDirty = false;
      for (const item of persistedBlobs) {
        item.fileDoc.flushedRevision = Math.max(
          item.fileDoc.flushedRevision,
          item.targetRevision,
        );
        if (item.fileDoc.dirtyRevision > item.fileDoc.flushedRevision) {
          hasMoreDirty = true;
        }
      }
      if (hasMoreDirty && session.participants.size > 0) {
        this.scheduleFlush(session);
      }
    })();

    this.flushInFlight.set(workspaceId, run);
    try {
      await run;
    } finally {
      if (this.flushInFlight.get(workspaceId) === run) {
        this.flushInFlight.delete(workspaceId);
      }
    }
  }

  /**
   * Graceful shutdown drain: flushes all dirty collaborative files across all
   * active workspaces and clears pending timers. Throws at the end if some could not be saved.
   */
  async drainAll(): Promise<void> {
    const workspaceIds = [...this.sessions.keys()];
    const unsavedIds: number[] = [];
    const errors: unknown[] = [];
    for (const wsId of workspaceIds) {
      const session = this.sessions.get(wsId);
      if (session !== undefined && session.flushTimer !== null) {
        clearTimeout(session.flushTimer);
        session.flushTimer = null;
      }
      try {
        await this.flushWorkspace(wsId);
      } catch (err: unknown) {
        unsavedIds.push(wsId);
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Shared editing changes were not saved for workspaces ${unsavedIds.join(", ")}.`,
      );
    }
  }
}
