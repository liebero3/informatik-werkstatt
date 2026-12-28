import {
  generateClientSessionUuid,
  type DirtyJournal,
  type SharedFile,
  type SharedFiles,
} from "@oide/client-core";
import {
  COLLAB_MAX_UPDATES_PER_PUSH,
  OIDE_API_PREFIX,
  type CollabFileStateResponse,
  type CollabPushUpdatesResponse,
  type CollabSerializedUpdate,
  type WorkspaceFile,
} from "@oide/contracts";
import { SharedDocument } from "@oide/ui";
import { isTemporaryStatus } from "./collab-session.js";

export type ApiFetchLike = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Text may stay unconfirmed this long before anybody hears about it. Without it, the status (an
 * `aria-live` region) would change on every key.
 */
export const UNCONFIRMED_GRACE_MS = 500;
/** An unanswered request is given up after this time. */
export const PUSH_TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 15_000;

/**
 * - `synced`: the server has everything
 * - `pending`: something is on its way for longer than usual
 * - `retrying`: sending failed and will be tried again
 * - `refused`: the server does not accept the text; the next edit or a manual save tries again
 */
export type SharedFilesState = "synced" | "pending" | "retrying" | "refused";

/** A file as it is open when the session begins. */
export interface HeldFile {
  readonly fileId: string;
  /** The last text the server has confirmed, and the text on the screen. */
  readonly savedContent: string;
  readonly content: string;
  readonly version: number;
  /** Saving it was still due, so the journal contains this text. */
  readonly isInJournal?: boolean;
}

export interface SharedFileSetOptions {
  readonly workspaceId: string;
  readonly apiFetch: ApiFetchLike;
  /** Joins again if the server has ended our participation; resolves to `false` if it cannot. */
  readonly rejoin: () => Promise<boolean>;
  readonly heldFiles?: readonly HeldFile[];
  /** Keeps unsent text for the next visit in case this page is closed. */
  readonly journal?: Pick<DirtyJournal, "put" | "delete">;
  /** Shortest time until another attempt; doubles with every failure. */
  readonly retryDelayMs?: number;
  /** The text of a file that is not connected with an editor has changed. */
  readonly onTextChange?: (fileId: string, content: string) => void;
  readonly onStateChange?: () => void;
  /** A file was locked or is gone; unsent text of it can only be kept as another file. */
  readonly onFilesChanged?: () => void;
}

interface Entry {
  readonly fileId: string;
  held: HeldFile;
  /** `null` until the session has begun; until then `held` collects what is typed. */
  document: SharedDocument | null;
  failure: "retrying" | "refused" | null;
  attempts: number;
  sending: Promise<void> | null;
  catchingUp: Promise<boolean> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** The grace time is over, so unsent text is reported and kept in the journal. */
  isOverdue: boolean;
  /** The journal contains text of this file that has to go once the server has everything. */
  isInJournal: boolean;
}

/**
 * All files of a pair session. Sends what is typed, one request per file at a time, and brings in
 * the updates of the others. Unsent text is only dropped when the server has confirmed it.
 */
export class SharedFileSet implements SharedFiles {
  readonly workspaceId: string;

  private readonly options: SharedFileSetOptions;
  private readonly sessionId = generateClientSessionUuid();
  private readonly entries = new Map<string, Entry>();
  private readonly started = Promise.withResolvers<void>();
  private documentCount = 0;
  /** Something arrived before `start()`; the files read at that time may be older. */
  private hasMissedUpdates = false;
  private closed = false;

  constructor(options: SharedFileSetOptions) {
    this.options = options;
    this.workspaceId = options.workspaceId;
    for (const file of options.heldFiles ?? []) {
      this.addEntry(file);
    }
  }

  /**
   * Begins with the current files of the server. Text typed since the last save is merged with
   * them. `openFileId` is the file in the editor, which still shows the old text.
   */
  start(serverFiles: readonly WorkspaceFile[], openFileId: string | null): void {
    for (const file of serverFiles.filter(isShareable)) {
      this.openDocument(
        this.entries.get(file.id) ?? this.addEntry(toHeldFile(file)),
        file,
        file.id === openFileId,
      );
    }
    this.started.resolve();
    if (this.hasMissedUpdates) {
      void this.catchUpAll();
    }
    this.options.onStateChange?.();
  }

  /** Whether `update()` would add this file. */
  isMissing(file: WorkspaceFile): boolean {
    return isShareable(file) && !this.entries.has(file.id);
  }

  /**
   * Shares files that were added in the meantime and catches up on newer versions. `heldFiles` are
   * the added files as they are open here.
   */
  update(
    serverFiles: readonly WorkspaceFile[],
    heldFiles: readonly HeldFile[],
    openFileId: string | null,
  ): void {
    for (const file of serverFiles) {
      const entry = this.entries.get(file.id);
      if (entry === undefined && isShareable(file)) {
        const held = heldFiles.find(({ fileId }) => fileId === file.id) ?? toHeldFile(file);
        this.openDocument(this.addEntry(held), file, file.id === openFileId);
      } else if (
        entry?.document != null &&
        isShareable(file) &&
        file.version > entry.document.version
      ) {
        void this.catchUp(entry);
      }
    }
  }

  private addEntry(held: HeldFile): Entry {
    const entry: Entry = {
      fileId: held.fileId,
      held,
      document: null,
      failure: null,
      attempts: 0,
      sending: null,
      catchingUp: null,
      retryTimer: null,
      graceTimer: null,
      isOverdue: false,
      isInJournal: held.isInJournal === true,
    };
    this.entries.set(held.fileId, entry);
    return entry;
  }

  private openDocument(entry: Entry, file: WorkspaceFile, awaitsEditor: boolean): void {
    this.documentCount += 1;
    const { savedContent, content: text, version } = entry.held;
    // `file` may have been read before our own last save.
    const server = version > file.version ? { version, content: savedContent } : file;
    const document = new SharedDocument({
      clientId: `${this.sessionId}-${this.documentCount}`,
      version: server.version,
      content: server.content,
      local: { base: savedContent, text, awaitsEditor },
      onLocalEdit: () => this.handleLocalEdit(entry),
      onTextChange: (text) => {
        // The editor is disconnected a little later than the file leaves the session.
        if (this.entries.get(entry.fileId) === entry) {
          this.options.onTextChange?.(entry.fileId, text);
        }
      },
    });
    entry.document = document;
    if (document.text !== entry.held.content) {
      this.options.onTextChange?.(entry.fileId, document.text);
    }
    if (document.hasUnsentText) {
      this.handleLocalEdit(entry);
    } else {
      this.settle(entry);
    }
  }

  getDocument(fileId: string): SharedDocument | null {
    return this.entries.get(fileId)?.document ?? null;
  }

  /** Call this when another file is opened. */
  showFile(openFileId: string): void {
    for (const { fileId, document } of this.entries.values()) {
      if (fileId !== openFileId) {
        document?.stopAwaitingEditor();
      }
    }
  }

  list(): readonly SharedFile[] {
    return [...this.entries.values()].map(describeEntry);
  }

  get(fileId: string): SharedFile | undefined {
    const entry = this.entries.get(fileId);
    return entry === undefined ? undefined : describeEntry(entry);
  }

  setText(fileId: string, content: string): void {
    const entry = this.entries.get(fileId);
    if (entry === undefined) {
      return;
    }
    if (entry.document === null) {
      entry.held = { ...entry.held, content };
    } else {
      entry.document.setText(content);
    }
  }

  /** Applies updates from the event stream. Returns `false` if this file is not known here. */
  receive(event: {
    readonly fileId: string;
    readonly version: number;
    readonly updates: readonly CollabSerializedUpdate[];
  }): boolean {
    const entry = this.entries.get(event.fileId);
    if (entry === undefined) {
      return false;
    }
    if (entry.document === null) {
      this.hasMissedUpdates = true;
    } else if (tryReceive(entry.document, event.version, event.updates)) {
      this.settleIfConfirmed(entry);
    } else {
      void this.catchUp(entry);
    }
    return true;
  }

  /** After a break of the connection: asks for what was missed and sends what is waiting. */
  async catchUpAll(): Promise<void> {
    this.hasMissedUpdates = true;
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        if (entry.document !== null && (await this.catchUp(entry))) {
          this.send(entry);
        }
      }),
    );
  }

  async flush(): Promise<void> {
    for (const entry of this.entries.values()) {
      this.keepInJournal(entry);
    }
    await this.started.promise;
    await Promise.all([...this.entries.values()].map((entry) => this.send(entry)));
  }

  get state(): SharedFilesState {
    const entries = [...this.entries.values()];
    return (
      (["refused", "retrying"] as const).find((state) =>
        entries.some((entry) => entry.failure === state),
      ) ?? (entries.some((entry) => entry.isOverdue) ? "pending" : "synced")
    );
  }

  remove(fileId: string): void {
    const entry = this.entries.get(fileId);
    if (entry !== undefined) {
      this.entries.delete(fileId);
      this.settle(entry);
    }
  }

  /** Stops sending. The files with their unsent text can still be read. */
  close(): void {
    this.closed = true;
    this.started.resolve();
    for (const entry of this.entries.values()) {
      if (entry.document?.hasUnsentText === false) {
        this.settle(entry);
      } else {
        this.clearTimers(entry);
      }
    }
  }

  private handleLocalEdit(entry: Entry): void {
    entry.graceTimer ??= setTimeout(() => {
      entry.isOverdue = true;
      this.keepInJournal(entry);
      this.options.onStateChange?.();
    }, UNCONFIRMED_GRACE_MS);
    if (entry.isOverdue) {
      this.keepInJournal(entry);
    }
    // While a retry is planned, every key would only cause another failure.
    if (entry.retryTimer === null) {
      void this.send(entry);
    }
  }

  private send(entry: Entry): Promise<void> {
    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.sending ??= this.sendUpdates(entry).finally(() => {
      entry.sending = null;
      this.options.onStateChange?.();
    });
    return entry.sending;
  }

  private isActive(entry: Entry): boolean {
    return !this.closed && this.entries.get(entry.fileId) === entry;
  }

  private async sendUpdates(entry: Entry): Promise<void> {
    const { document } = entry;
    while (document !== null && this.isActive(entry)) {
      if (!document.hasUnsentText) {
        this.settle(entry);
        return;
      }
      const { version } = document;
      const updates = document.nextUpdates(COLLAB_MAX_UPDATES_PER_PUSH);
      let response: Response;
      let body: unknown;
      try {
        response = await this.request(entry, "/updates", {
          method: "POST",
          body: JSON.stringify({ version, updates }),
        });
        body = await readAnswer(response);
      } catch {
        this.planRetry(entry);
        return;
      }
      if (!this.isActive(entry)) {
        return;
      }

      if (response.ok) {
        document.receive((body as CollabPushUpdatesResponse).version, updates);
        entry.failure = null;
        entry.attempts = 0;
        continue;
      }
      if (response.status === 409) {
        const details = readConflict(body);
        const isUpToDate =
          details?.missedUpdates !== undefined &&
          tryReceive(document, details.serverVersion, details.missedUpdates);
        if (isUpToDate || (await this.catchUp(entry))) {
          continue;
        }
        this.planRetry(entry);
        return;
      }
      const code = (body as { code?: unknown } | null)?.code;
      if (isNoLongerShared(code)) {
        entry.failure = "refused";
        this.keepInJournal(entry);
        this.options.onFilesChanged?.();
        return;
      }
      if (code === "collab_not_joined" && (await this.options.rejoin())) {
        continue;
      }
      if (code === "collab_not_joined" || isTemporaryStatus(response.status)) {
        this.planRetry(entry);
        return;
      }
      // Perhaps only a part is refused that was undone since, e.g. a pasted text that is too long.
      if (
        (await this.catchUp(entry)) &&
        (!document.hasUnsentText || document.combineUnsentUpdates())
      ) {
        continue;
      }
      entry.failure = "refused";
      this.keepInJournal(entry);
      return;
    }
  }

  private planRetry(entry: Entry): void {
    if (!this.isActive(entry) || this.settleIfConfirmed(entry)) {
      return;
    }
    entry.failure = "retrying";
    this.keepInJournal(entry);
    const limitMs = Math.min(
      RETRY_MAX_DELAY_MS,
      (this.options.retryDelayMs ?? RETRY_DELAY_MS) * 2 ** entry.attempts,
    );
    entry.attempts += 1;
    // The random part keeps a whole class from sending at the same moment after an outage.
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      void this.send(entry);
    }, limitMs * (0.5 + Math.random() / 2));
  }

  /** Fetches what the server has and we do not know yet. */
  private catchUp(entry: Entry): Promise<boolean> {
    entry.catchingUp ??= this.fetchMissed(entry)
      .catch(() => false)
      .finally(() => {
        entry.catchingUp = null;
      });
    return entry.catchingUp;
  }

  private async fetchMissed(entry: Entry): Promise<boolean> {
    const { document } = entry;
    if (document === null) {
      return false;
    }
    const since = document.version;
    const response = await this.request(entry, `/state?since=${since}`);
    const answer = await readAnswer(response);
    if (!response.ok || !this.isActive(entry)) {
      if (this.isActive(entry) && isNoLongerShared((answer as { code?: unknown } | null)?.code)) {
        this.options.onFilesChanged?.();
      }
      return false;
    }
    const { version, updates, content } = answer as CollabFileStateResponse;
    const isReceived = updates !== undefined && tryReceive(document, version, updates);
    if (!isReceived && (version > document.version || version < since)) {
      // The second case: the server had to go back to an older state, e.g. a backup.
      document.receiveText(version, content);
    }
    this.settleIfConfirmed(entry);
    return true;
  }

  private request(entry: Entry, suffix: string, init?: RequestInit): Promise<Response> {
    const path = `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(this.workspaceId)}/collab/files/${encodeURIComponent(entry.fileId)}${suffix}`;
    return this.options.apiFetch(path, { ...init, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
  }

  private keepInJournal(entry: Entry): void {
    const file = describeEntry(entry);
    if (!file.unsent) {
      return;
    }
    entry.isOverdue = true;
    entry.isInJournal = true;
    void this.options.journal
      ?.put({
        workspaceId: this.workspaceId,
        fileId: file.fileId,
        content: file.content,
        savedContent: file.savedContent,
        expectedVersion: file.version,
        clientSessionId: this.sessionId,
        clientSeq: 0,
        updatedAt: Date.now(),
      })
      .catch(() => {});
  }

  /** The server may have our text although the answer to our request was lost. */
  private settleIfConfirmed(entry: Entry): boolean {
    if (entry.document?.hasUnsentText !== false) {
      return false;
    }
    const wasReported = entry.isOverdue || entry.failure !== null;
    this.settle(entry);
    if (wasReported) {
      this.options.onStateChange?.();
    }
    return true;
  }

  /** Nothing is waiting any more. */
  private settle(entry: Entry): void {
    this.clearTimers(entry);
    if (entry.isInJournal) {
      void this.options.journal?.delete(this.workspaceId, entry.fileId).catch(() => {});
    }
    entry.isInJournal = false;
    entry.isOverdue = false;
    entry.failure = null;
    entry.attempts = 0;
  }

  private clearTimers(entry: Entry): void {
    for (const timer of [entry.graceTimer, entry.retryTimer]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    entry.graceTimer = null;
    entry.retryTimer = null;
  }
}

function toHeldFile({ id: fileId, content, version }: WorkspaceFile): HeldFile {
  return { fileId, savedContent: content, content, version };
}

/** The authority keeps read-only files and hidden tests out of a session. */
function isShareable(file: WorkspaceFile): boolean {
  return file.readOnly !== true && file.hiddenFromStudents !== true;
}

function describeEntry({ fileId, held, document, failure, isInJournal }: Entry): SharedFile {
  return document === null
    ? {
        fileId,
        content: held.content,
        savedContent: held.savedContent,
        version: held.version,
        unsent: isInJournal || held.content !== held.savedContent,
        failed: false,
      }
    : {
        fileId,
        content: document.text,
        savedContent: document.confirmedText,
        version: document.version,
        unsent: document.hasUnsentText,
        failed: failure !== null,
      };
}

/** `false` if updates are missing or do not fit; then the text of the server has to help. */
function tryReceive(
  document: SharedDocument,
  endVersion: number,
  updates: readonly CollabSerializedUpdate[],
): boolean {
  try {
    return document.receive(endVersion, updates) !== "gap";
  } catch {
    return false;
  }
}

function isNoLongerShared(code: unknown): boolean {
  return code === "file_locked" || code === "file_not_found";
}

/** Throws if something else answered for the server, e.g. the login page of a school network. */
async function readAnswer(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && !Number.isInteger((body as { version?: unknown } | null)?.version)) {
    throw new Error("Unexpected answer of the server");
  }
  return body;
}

function readConflict(body: unknown):
  | { readonly serverVersion: number; readonly missedUpdates?: readonly CollabSerializedUpdate[] }
  | undefined {
  return (body as { details?: { serverVersion: number } } | null)?.details;
}
