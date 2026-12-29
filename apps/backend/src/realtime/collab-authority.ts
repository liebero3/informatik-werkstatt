/**
 * How several people edit one file
 * --------------------------------
 * 1. The row in `workspace_files` is the only state of a file. Its `version` grows with every
 *    change, whoever makes it: a normal save, shared typing, a restored snapshot, a teacher.
 * 2. Clients in a session send what was typed as small updates together with the version they
 *    know (`POST …/updates`). If that is the version of the row, the authority writes the new text
 *    to the row, answers with the new version and tells everybody (`collab.update`). Every update
 *    counts as one version. An answer therefore always means "saved".
 * 3. If the client is behind, nothing is written. The answer (409) contains the updates it has
 *    missed. The client moves its own unsent updates behind them and sends them again. It
 *    recognizes its own updates by their `clientId`, so a lost answer does no harm. This is the
 *    `clientSessionId` of the page and the number of the edit the update ends with.
 * 4. Every other way of writing calls `followWorkspace()` afterwards. It compares the row with the
 *    last known text and passes the difference on as an update. For a normal save the `clientId`
 *    consists of `clientSessionId` and `clientSeq`, so that its page recognizes it as well when it
 *    joins later; everything else counts as an update of the server.
 * 5. The updates kept in memory only save work. A client that is too far behind, or that asks
 *    after a restart, gets the whole text and works out the difference itself.
 * 6. `collab.update` may come without updates, because they are too large or not known. Then the
 *    client fetches what it has missed (`GET …/state?since=`).
 * 7. Locked files are not shared. Both requests refuse them, so that the client keeps its unsent
 *    text as a file of its own instead of mixing it with the new text.
 */
import { createHash } from "node:crypto";
import {
  COLLAB_DOC_MAX_BYTES,
  COLLAB_SESSION_NOTE_MAX_LENGTH,
  diffTextChanges,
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
  type RealtimeEvent,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import { broadcastBeamerOptOut, checkBeamerOptOut } from "./beamer-opt-out.js";
import type { RealtimeBroker } from "./broker.js";

export const MAX_STUDENT_COLLABORATORS = 4;
export const COLLAB_COLOR_SLOT_COUNT = 8;
const DEFAULT_PRESENCE_THROTTLE_MS = 250;
/**
 * Whoever is not connected for this long has left, e.g. because of a crash. Long enough for a look
 * at another app; clients join again by themselves.
 */
export const DISCONNECTED_GRACE_MS = 120_000;
/** Enough for somebody who was offline while the others typed for some minutes. */
const MAX_KNOWN_UPDATES_PER_FILE = 2_000;
/** Length of these updates as JSON; a few large pasted texts must not fill the memory. */
const MAX_KNOWN_UPDATES_LENGTH = 1_000_000;
/** The broker keeps every event for a while, so larger updates are fetched by the clients. */
const MAX_BROADCAST_UPDATES_LENGTH = 16_000;
/** Other ways of writing raise the version by one; more than this means that the row was replaced. */
const MAX_FOLLOWED_VERSIONS = 100;
const SERVER_CLIENT_ID = "server";
const MAX_CHANGESET_OPS = 512;
const MAX_PRESENCE_FILE_PATH_LENGTH = 120;
const MAX_PRESENCE_LINE = 1_000_000;
const MAX_PRESENCE_COLUMN = 100_000;
const FILE_COLUMNS = `id, path, mime_type, content_text, content_sha256, last_save_session_id,
  last_save_client_seq, last_save_hash, version, is_locked, is_hidden_test`;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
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
 * Enforces strict op-count and document-size bounds, forbids raw `\n`/`\r` inside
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

    if (!Array.isArray(item) || item.length === 0) {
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
      parts.push(insertedLines.join("\n"));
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
  if (Buffer.byteLength(nextDoc, "utf8") > COLLAB_DOC_MAX_BYTES) {
    throw new CollabError(
      "collab_doc_too_large",
      413,
      `Collaborative document exceeds maximum size of ${COLLAB_DOC_MAX_BYTES} bytes`,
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
  /** Ends the participation unless a stream is open by then. */
  leaveTimer?: ReturnType<typeof setTimeout>;
}

interface KnownUpdate {
  readonly update: CollabSerializedUpdate;
  readonly jsonLength: number;
}

/** What is known about a file apart from its row: the updates that led to the current version. */
interface SharedFileLog {
  readonly mimeType: string;
  text: string;
  version: number;
  /** The state before the first of `updates`, and who saved it; `null` if updates were dropped. */
  start: CollabFileStateResponse["start"] | null;
  /** The last one led to `version`, the one before to `version - 1` and so on. */
  updates: KnownUpdate[];
  knownLength: number;
  /** The text was typed together and is not in the blob store yet. */
  blobMissing: boolean;
  readonly pendingContributors: Set<number>;
}

interface PresenceThrottle {
  sentAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** The latest position, sent when the timer ends. */
  next: RealtimeEvent | null;
}

interface PendingHandover {
  readonly requesterUserId: number;
  readonly requesterDisplayName: string;
  readonly requestedAtMs: number;
}

interface WorkspaceCollabSession {
  readonly workspaceId: number;
  readonly participants: Map<number, ActiveParticipant>;
  readonly files: Map<number, SharedFileLog>;
  readonly presenceByUser: Map<number, PresenceThrottle>;
  pendingHandover: PendingHandover | null;
  sessionNote: string;
}

interface WorkspaceFileRow {
  readonly id: number;
  readonly path: string;
  readonly mime_type: string;
  readonly content_text: string;
  readonly content_sha256: string;
  readonly last_save_session_id: string | null;
  readonly last_save_client_seq: number;
  readonly last_save_hash: string | null;
  readonly version: number;
  readonly is_locked: number;
  readonly is_hidden_test: number;
}

export interface CollabAuthorityOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly broker: RealtimeBroker;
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
 * Authority for pair-programming and live-help sessions: orders the updates of all clients, writes
 * them to `workspace_files` and passes them on via `fetch`-SSE 2.0. See the top of this file.
 */
export class CollabAuthority {
  private readonly dbManager: DatabaseManager;
  private readonly casStore: CasBlobStore;
  private readonly broker: RealtimeBroker;
  private readonly presenceThrottleMs: number;

  private readonly sessions = new Map<number, WorkspaceCollabSession>();
  /** Workspaces whose files must not change until the promise resolves. */
  private readonly heldWorkspaces = new Map<number, Promise<void>>();

  constructor(options: CollabAuthorityOptions) {
    this.dbManager = options.dbManager;
    this.casStore = options.casStore;
    this.broker = options.broker;
    this.presenceThrottleMs =
      options.presenceThrottleMs ?? DEFAULT_PRESENCE_THROTTLE_MS;
    this.broker.onStreamClosed((ownerKey, topics) => {
      for (const session of this.sessions.values()) {
        if (topics.has(`workspace:${session.workspaceId}`)) {
          for (const participant of session.participants.values()) {
            if (ownerKey === `user:${participant.userId}`) {
              this.leaveUnlessConnected(session.workspaceId, participant);
            }
          }
        }
      }
    });
  }

  /** Must be called whenever somebody may be present without an open stream. */
  private leaveUnlessConnected(workspaceId: number, participant: ActiveParticipant): void {
    const { userId } = participant;
    clearTimeout(participant.leaveTimer);
    participant.leaveTimer = setTimeout(() => {
      if (!this.broker.hasSubscribers(`workspace:${workspaceId}`, `user:${userId}`)) {
        void this.leave(workspaceId, userId).catch(() => {});
      }
    }, DISCONNECTED_GRACE_MS).unref();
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
    const session = this.createSession(workspaceId);
    for (const p of dbParticipants) {
      session.participants.set(p.userId, p);
      this.leaveUnlessConnected(workspaceId, p);
    }
    return session;
  }

  private createSession(workspaceId: number): WorkspaceCollabSession {
    const session: WorkspaceCollabSession = {
      workspaceId,
      participants: new Map<number, ActiveParticipant>(),
      files: new Map<number, SharedFileLog>(),
      presenceByUser: new Map<number, PresenceThrottle>(),
      pendingHandover: null,
      sessionNote: "",
    };
    this.sessions.set(workspaceId, session);
    // From now on every change of these files can be passed on as an update.
    this.followWorkspace(workspaceId);
    return session;
  }

  private getOrCreateSession(workspaceId: number): WorkspaceCollabSession {
    return this.getExistingOrHydrateSession(workspaceId) ?? this.createSession(workspaceId);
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
          `SELECT ${FILE_COLUMNS}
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

  /** A client with unsent text must not mix it with the new text of a locked file. */
  private assertNotLocked(isLocked: number): void {
    if (isLocked === 1) {
      throw new CollabError("file_locked", 403, "This file is locked and cannot be edited");
    }
  }

  /** Reads the current row and passes on what was written to it by somebody else. */
  private openFile(
    session: WorkspaceCollabSession,
    fileId: number,
    isStaff: boolean,
  ): SharedFileLog {
    const row = this.readWorkspaceFileRow(session.workspaceId, fileId);
    if (row === undefined) {
      session.files.delete(fileId);
      throw new CollabError("file_not_found", 404, FILE_NOT_FOUND_MESSAGE);
    }
    this.assertNotHiddenTest(row.is_hidden_test === 1, isStaff);
    this.assertNotLocked(row.is_locked);
    return this.followRow(session, row);
  }

  private followRow(session: WorkspaceCollabSession, row: WorkspaceFileRow): SharedFileLog {
    const known = session.files.get(row.id);
    if (known?.version === row.version) {
      return known;
    }
    const text = normalizeLineEndings(row.content_text);
    const steps = row.version - (known?.version ?? 0);
    const clientId =
      row.last_save_session_id !== null && row.last_save_hash === row.content_sha256
        ? `${row.last_save_session_id}-${row.last_save_client_seq}`
        : SERVER_CLIENT_ID;
    if (known === undefined || steps < 0 || steps > MAX_FOLLOWED_VERSIONS) {
      const file: SharedFileLog = {
        mimeType: row.mime_type,
        text,
        version: row.version,
        start: { clientId, version: row.version, content: text },
        updates: [],
        knownLength: 0,
        blobMissing: false,
        pendingContributors: new Set<number>(),
      };
      session.files.set(row.id, file);
      if (known !== undefined) {
        this.broadcastUpdates(session, row.id, file.version, []);
      }
      return file;
    }
    // One update per version; the first one carries the whole difference.
    const unchanged = text.length > 0 ? [text.length] : [];
    this.recordUpdates(session, row.id, known, text, [
      {
        clientId: steps === 1 ? clientId : SERVER_CLIENT_ID,
        changes: diffTextChanges(known.text, text),
      },
      ...Array.from({ length: steps - 1 }, () => ({
        clientId: SERVER_CLIENT_ID,
        changes: unchanged,
      })),
    ]);
    return known;
  }

  /** Remembers updates that are already in the row and tells all clients. */
  private recordUpdates(
    session: WorkspaceCollabSession,
    fileId: number,
    file: SharedFileLog,
    text: string,
    updates: readonly CollabSerializedUpdate[],
  ): void {
    file.text = text;
    file.version += updates.length;
    const added = updates.map((update) => ({
      update,
      jsonLength: JSON.stringify(update).length,
    }));
    const addedLength = added.reduce((sum, { jsonLength }) => sum + jsonLength, 0);
    file.updates.push(...added);
    file.knownLength += addedLength;
    // Dropped in larger steps, because removing from the front moves all the others.
    if (
      file.updates.length > MAX_KNOWN_UPDATES_PER_FILE * 1.2 ||
      file.knownLength > MAX_KNOWN_UPDATES_LENGTH * 1.2
    ) {
      this.dropOldUpdates(file);
    }
    this.broadcastUpdates(
      session,
      fileId,
      file.version,
      addedLength > MAX_BROADCAST_UPDATES_LENGTH ? [] : updates,
    );
  }

  private dropOldUpdates(file: SharedFileLog): void {
    let first = file.updates.length;
    let length = 0;
    while (first > 0 && file.updates.length - first < MAX_KNOWN_UPDATES_PER_FILE) {
      const { jsonLength } = file.updates[first - 1]!;
      if (length + jsonLength > MAX_KNOWN_UPDATES_LENGTH) {
        break;
      }
      length += jsonLength;
      first -= 1;
    }
    file.updates = file.updates.slice(first);
    file.start = null;
    file.knownLength = length;
  }

  private broadcastUpdates(
    session: WorkspaceCollabSession,
    fileId: number,
    version: number,
    updates: readonly CollabSerializedUpdate[],
  ): void {
    this.broker.publish(`workspace:${session.workspaceId}`, {
      type: "collab.update",
      workspaceId: String(session.workspaceId),
      fileId: String(fileId),
      version,
      updates: [...updates],
    });
  }

  /** Everything after `version`, or `undefined` if not all of it is known any more. */
  private updatesSince(
    file: SharedFileLog,
    version: number,
  ): readonly CollabSerializedUpdate[] | undefined {
    const missed = file.version - version;
    return missed < 0 || missed > file.updates.length
      ? undefined
      : file.updates.slice(file.updates.length - missed).map(({ update }) => update);
  }

  /**
   * Must be called after files of a workspace were written in any other way than `pushUpdates()`.
   * `fileListChanged` also tells the clients that files were added, renamed, removed or locked.
   */
  followWorkspace(workspaceId: number, options?: { readonly fileListChanged: boolean }): void {
    const session = this.sessions.get(workspaceId);
    if (session !== undefined) {
      const rows = this.dbManager.read(
        (db) =>
          db
            .prepare(
              `SELECT ${FILE_COLUMNS}
                 FROM workspace_files
                WHERE workspace_id = ? AND is_folder = 0 AND is_locked = 0 AND is_hidden_test = 0`,
            )
            .all(workspaceId) as unknown as WorkspaceFileRow[],
      );
      const sharedIds = new Set(rows.map((row) => row.id));
      for (const fileId of session.files.keys()) {
        if (!sharedIds.has(fileId)) {
          session.files.delete(fileId);
        }
      }
      for (const row of rows) {
        this.followRow(session, row);
      }
    }
    if (options?.fileListChanged === true) {
      this.broker.publish(`workspace:${workspaceId}`, {
        type: "workspace.files_changed",
        workspaceId: String(workspaceId),
      });
    }
  }

  /** True while somebody is connected to the session of this workspace. */
  isSessionLive(workspaceId: number): boolean {
    return (
      this.broker.hasSubscribers(`workspace:${workspaceId}`) &&
      (this.getExistingOrHydrateSession(workspaceId)?.participants.size ?? 0) > 0
    );
  }

  /**
   * Lets shared typing wait until the returned hold is disposed, e.g. while a snapshot is restored.
   */
  holdUpdates(workspaceId: number): Disposable {
    const before = this.heldWorkspaces.get(workspaceId);
    const { promise, resolve } = Promise.withResolvers<void>();
    const held = Promise.all([before, promise]).then(() => {
      if (this.heldWorkspaces.get(workspaceId) === held) {
        this.heldWorkspaces.delete(workspaceId);
      }
    });
    this.heldWorkspaces.set(workspaceId, held);
    return { [Symbol.dispose]: resolve };
  }

  /** Resolves when no hold is left on this workspace. */
  async whenWritable(workspaceId: number): Promise<void> {
    while (this.heldWorkspaces.has(workspaceId)) {
      await this.heldWorkspaces.get(workspaceId);
    }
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
      this.leaveUnlessConnected(params.workspaceId, existing);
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
    this.leaveUnlessConnected(params.workspaceId, participant);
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
   * Stores the shared texts in the CAS when the last participant leaves.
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

    clearTimeout(session.participants.get(userId)?.leaveTimer);
    const existed = session.participants.delete(userId);
    clearTimeout(session.presenceByUser.get(userId)?.timer ?? undefined);
    session.presenceByUser.delete(userId);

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
   * for deterministic resync (e.g. after iPad 9s background teardown or disconnect), with the
   * updates after `since` if all of them are known.
   * Does NOT allocate persistent `sessions` Map entries when no session is active.
   */
  getFileState(
    workspaceId: number,
    fileId: number,
    options?: { readonly isStaff?: boolean; readonly since?: number },
  ): CollabFileStateResponse {
    const isStaff = options?.isStaff === true;
    const session = this.getExistingOrHydrateSession(workspaceId);
    const row = this.readWorkspaceFileRow(workspaceId, fileId);
    if (session !== null && row?.is_locked !== 1) {
      const file = this.openFile(session, fileId, isStaff);
      const { since } = options ?? {};
      const start =
        since !== undefined && file.start != null && since < file.start.version
          ? file.start
          : undefined;
      const updates =
        since !== undefined ? this.updatesSince(file, start?.version ?? since) : undefined;
      const pendingHandover = this.serializePendingHandover(session.pendingHandover);
      return {
        workspaceId: String(workspaceId),
        fileId: String(fileId),
        version: file.version,
        content: file.text,
        contentSha256: sha256TextHex(file.text),
        ...(updates !== undefined ? { updates: [...updates] } : {}),
        ...(start !== undefined ? { start } : {}),
        participants: this.serializeParticipants(session),
        ...(pendingHandover !== undefined ? { pendingHandover } : {}),
        ...(session.sessionNote.length > 0 ? { sessionNote: session.sessionNote } : {}),
      };
    }

    // No active collab session or a locked file: read directly from SQLite without leaking a Map entry.
    if (row === undefined) {
      throw new CollabError(
        "file_not_found",
        404,
        FILE_NOT_FOUND_MESSAGE,
      );
    }
    this.assertNotHiddenTest(row.is_hidden_test === 1, isStaff);
    if (options?.since !== undefined) {
      this.assertNotLocked(row.is_locked);
    }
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
   * Accepts a batch of CM6 operational-transform updates at `clientVersion` and saves the result.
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

    const file = this.openFile(session, params.fileId, params.isStaff);

    if (params.clientVersion !== file.version) {
      const missedUpdates = this.updatesSince(file, params.clientVersion);
      throw new CollabError(
        "collab_version_conflict",
        409,
        `Version mismatch: expected ${file.version}, got ${params.clientVersion}`,
        {
          serverVersion: file.version,
          ...(missedUpdates !== undefined ? { missedUpdates } : { resyncRequired: true }),
        },
      );
    }

    let text = file.text;
    for (const update of params.updates) {
      text = applyCm6ChangeSetJson(text, update.changes);
    }
    this.saveText(params.workspaceId, params.fileId, text, file.version + params.updates.length);
    file.blobMissing = true;
    file.pendingContributors.add(params.userId);
    this.recordUpdates(session, params.fileId, file, text, params.updates);

    return {
      workspaceId: String(params.workspaceId),
      fileId: String(params.fileId),
      version: file.version,
      acceptedCount: params.updates.length,
    };
  }

  /**
   * No tab may treat this version as its own last save: a tab that still works alone and has
   * missed the shared typing gets a conflict instead of overwriting it.
   */
  private saveText(workspaceId: number, fileId: number, text: string, version: number): void {
    const newlyOptedOut = this.dbManager.writeTx((db) => {
      db.prepare(
        `UPDATE workspace_files
            SET content_text = ?,
                content_sha256 = ?,
                size_bytes = ?,
                version = ?,
                last_save_session_id = NULL,
                last_save_client_seq = 0,
                last_save_hash = NULL,
                updated_at = ${NOW}
          WHERE id = ? AND workspace_id = ?`,
      ).run(
        text,
        sha256TextHex(text),
        Buffer.byteLength(text, "utf8"),
        version,
        fileId,
        workspaceId,
      );
      db.prepare(`UPDATE workspaces SET updated_at = ${NOW} WHERE id = ?`).run(workspaceId);
      return checkBeamerOptOut(text)
        ? (db
            .prepare(
              `UPDATE workspaces SET showcase_opt_out = 1
                WHERE id = ? AND showcase_opt_out = 0
                RETURNING course_id`,
            )
            .get(workspaceId) as { readonly course_id: number | null } | undefined)
        : undefined;
    }, "collab:save");
    if (newlyOptedOut !== undefined) {
      broadcastBeamerOptOut(this.broker, workspaceId, newlyOptedOut.course_id, true);
    }
  }

  /**
   * Broadcasts ephemeral cursor/selection/location presence over SSE, throttled to ~4 Hz
   * per user with zero SQLite writes and zero Map allocation for non-joined callers. The last
   * position is always sent, if necessary a moment later (`broadcast: false`).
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

    const event: RealtimeEvent = {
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
    };
    return { broadcast: this.sendThrottled(session, params.userId, event) };
  }

  private sendThrottled(
    session: WorkspaceCollabSession,
    userId: number,
    event: RealtimeEvent,
  ): boolean {
    const topic = `workspace:${session.workspaceId}`;
    const throttle = session.presenceByUser.get(userId) ?? {
      sentAtMs: 0,
      timer: null,
      next: null,
    };
    session.presenceByUser.set(userId, throttle);
    const waitMs = throttle.sentAtMs + this.presenceThrottleMs - Date.now();
    if (waitMs <= 0 && throttle.timer === null) {
      throttle.sentAtMs = Date.now();
      this.broker.publish(topic, event);
      return true;
    }
    throttle.next = event;
    throttle.timer ??= setTimeout(() => {
      throttle.timer = null;
      throttle.sentAtMs = Date.now();
      if (throttle.next !== null) {
        this.broker.publish(topic, throttle.next);
        throttle.next = null;
      }
    }, waitMs).unref();
    return false;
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
      for (const file of session.files.values()) {
        for (const userId of file.pendingContributors) {
          contributorIds.add(userId);
        }
        file.pendingContributors.clear();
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

  /** Stores texts that were typed together in the CAS. They are already in `workspace_files`. */
  async flushWorkspace(workspaceId: number): Promise<void> {
    for (const file of this.sessions.get(workspaceId)?.files.values() ?? []) {
      if (file.blobMissing) {
        file.blobMissing = false;
        try {
          await this.casStore.put(Buffer.from(file.text, "utf8"), { mimeType: file.mimeType });
        } catch (error: unknown) {
          file.blobMissing = true;
          throw error;
        }
      }
    }
  }

  /**
   * Graceful shutdown drain: flushes the files of all active workspaces. Throws at the end if some
   * could not be stored.
   */
  async drainAll(): Promise<void> {
    const failedIds: number[] = [];
    const errors: unknown[] = [];
    for (const wsId of [...this.sessions.keys()]) {
      try {
        await this.flushWorkspace(wsId);
      } catch (err: unknown) {
        failedIds.push(wsId);
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Shared editing changes were not stored for workspaces ${failedIds.join(", ")}.`,
      );
    }
  }
}
