import type { DirtyJournal, SharedFile, SharedFiles, TrackedFileSnapshot } from "@oide/client-core";
import {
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
 * Everything has to be confirmed for this long before "synced" is reported. Without it, the status
 * (an `aria-live` region) would change on every key.
 */
export const QUIET_MS = 500;
/** Blocked browser storage must not keep text from being sent. */
export const JOURNAL_WAIT_MS = 1_000;
/** An unanswered request is given up after this time. */
export const PUSH_TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 15_000;

/**
 * - `synced`: the server has everything
 * - `pending`: something is on its way
 * - `retrying`: sending failed and will be tried again
 * - `refused`: the server does not accept the text; the next edit or a manual save tries again
 */
export type SharedFilesState = "synced" | "pending" | "retrying" | "refused";
const STATES_BY_URGENCY = ["refused", "retrying", "pending", "synced"] as const;

export interface SharedFileSetOptions {
  readonly workspaceId: string;
  /** The id under which this page also saves files alone. */
  readonly clientSessionId: string;
  readonly apiFetch: ApiFetchLike;
  /** Joins again if the server has ended our participation; resolves to `false` if it cannot. */
  readonly rejoin: () => Promise<boolean>;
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
  readonly document: SharedDocument;
  /** The server may know something that is missing here. */
  isBehind: boolean;
  /** Why the last exchange with the server has failed; only counts while one is needed. */
  problem: "retrying" | "refused" | null;
  attempts: number;
  syncing: Promise<void> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** Pages whose text is part of the unsent text here. */
  formerOrigins: SharedFile["formerOrigins"];
  /** The journal contains text of this file that has to go once the server has everything. */
  isInJournal: boolean;
  /** Resolves when the text as it is now has been written there. */
  journaled: Promise<void>;
}

/**
 * All files of a pair session. Sends what is typed, one request per file at a time, and brings in
 * the updates of the others. Unsent text is only dropped when the server has confirmed it, and
 * until then the journal has it as well.
 */
export class SharedFileSet implements SharedFiles {
  readonly workspaceId: string;

  private readonly options: SharedFileSetOptions;
  private readonly entries = new Map<string, Entry>();
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: SharedFileSetOptions) {
    this.options = options;
    this.workspaceId = options.workspaceId;
  }

  /**
   * Shares all files of the server that are not shared yet, and catches up on newer versions.
   * `readLocal` tells how a file is open here: text that is not saved yet is merged with the text
   * of the others. Files that cannot be shared stay as they are.
   */
  share(
    serverFiles: readonly WorkspaceFile[],
    readLocal: (fileId: string) => TrackedFileSnapshot | undefined,
  ): void {
    for (const file of serverFiles.filter(isShareable)) {
      const entry = this.entries.get(file.id) ?? this.addEntry(file, readLocal(file.id));
      if (file.version > entry.document.version) {
        void this.catchUp(entry);
      } else if (entry.document.hasUnsentText) {
        void this.sync(entry);
      }
    }
    this.reportState();
  }

  private addEntry(file: WorkspaceFile, local: TrackedFileSnapshot | undefined): Entry {
    const entry: Entry = {
      fileId: file.id,
      document: new SharedDocument({
        origin: {
          clientSessionId: this.options.clientSessionId,
          clientSeq: local?.clientSeq ?? 0,
        },
        formerOrigins: local?.formerOrigins ?? [],
        version: local?.expectedVersion ?? file.version,
        content: local?.savedContent ?? file.content,
        ...(local?.dirty === true ? { unsavedText: local.content } : {}),
        onLocalEdit: () => this.handleLocalEdit(entry),
        onTextChange: (text) => {
          // The editor is disconnected a little later than the file leaves the session.
          if (this.entries.get(entry.fileId) === entry) {
            this.options.onTextChange?.(entry.fileId, text);
          }
        },
      }),
      isBehind: false,
      problem: null,
      attempts: 0,
      syncing: null,
      retryTimer: null,
      formerOrigins: local?.formerOrigins ?? [],
      isInJournal: local?.dirty === true,
      journaled: Promise.resolve(),
    };
    this.entries.set(file.id, entry);
    return entry;
  }

  getDocument(fileId: string): SharedDocument | null {
    return this.entries.get(fileId)?.document ?? null;
  }

  list(): readonly SharedFile[] {
    return [...this.entries.values()].map(describeEntry);
  }

  get(fileId: string): SharedFile | undefined {
    const entry = this.entries.get(fileId);
    return entry === undefined ? undefined : describeEntry(entry);
  }

  setText(fileId: string, content: string): void {
    this.entries.get(fileId)?.document.setText(content);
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
    if (tryReceive(entry.document, event.version, event.updates)) {
      this.settleIfConfirmed(entry);
    } else {
      void this.catchUp(entry);
    }
    return true;
  }

  /** After a break of the connection: asks for what was missed and sends what is waiting. */
  async catchUpAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.catchUp(entry)));
  }

  private catchUp(entry: Entry): Promise<void> {
    entry.isBehind = true;
    return this.sync(entry);
  }

  async flush(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.sync(entry)));
  }

  get state(): SharedFilesState {
    const states = new Set([...this.entries.values()].map(readState));
    return STATES_BY_URGENCY.find((state) => states.has(state)) ?? "synced";
  }

  private reportState(): void {
    clearTimeout(this.quietTimer);
    if (this.state === "synced" && !this.closed) {
      this.quietTimer = setTimeout(() => this.options.onStateChange?.(), QUIET_MS);
    } else {
      this.options.onStateChange?.();
    }
  }

  remove(fileId: string): void {
    const entry = this.entries.get(fileId);
    if (entry !== undefined) {
      this.entries.delete(fileId);
      clearRetry(entry);
      this.settle(entry);
      this.reportState();
    }
  }

  /** Stops sending. The files with their unsent text can still be read. */
  close(): void {
    this.closed = true;
    clearTimeout(this.quietTimer);
    for (const entry of this.entries.values()) {
      clearRetry(entry);
    }
  }

  private handleLocalEdit(entry: Entry): void {
    this.keepInJournal(entry);
    this.reportState();
    // While a retry is planned, every key would only cause another failure.
    if (entry.retryTimer === null) {
      void this.sync(entry);
    }
  }

  /** Fetches and sends until both sides are the same, or until something fails. */
  private sync(entry: Entry): Promise<void> {
    if (entry.syncing === null) {
      clearRetry(entry);
      entry.syncing = Promise.resolve().then(() => this.exchange(entry));
    }
    return entry.syncing;
  }

  private isActive(entry: Entry): boolean {
    return !this.closed && this.entries.get(entry.fileId) === entry;
  }

  private async exchange(entry: Entry): Promise<void> {
    const { document } = entry;
    try {
      while (this.isActive(entry)) {
        if (entry.isBehind) {
          if (await this.fetchMissed(entry)) {
            continue;
          }
          return;
        }
        if (this.settleIfConfirmed(entry)) {
          return;
        }
        const { version, clientSeq } = document;
        const update = document.nextUpdate();
        // A page that reads the journal after a crash must know every edit the server may have.
        await waitAtMost(JOURNAL_WAIT_MS, entry.journaled);
        if (!this.isActive(entry)) {
          return;
        }
        let response: Response;
        let body: unknown;
        try {
          response = await this.request(entry, "/updates", {
            method: "POST",
            body: JSON.stringify({ version, updates: [update] }),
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
          document.receive((body as CollabPushUpdatesResponse).version, [update]);
          entry.problem = null;
          entry.attempts = 0;
          continue;
        }
        if (response.status === 409) {
          const details = readConflict(body);
          const isUpToDate =
            details?.missedUpdates !== undefined &&
            tryReceive(document, details.serverVersion, details.missedUpdates);
          entry.isBehind ||= !isUpToDate;
          continue;
        }
        const next = await this.handleRefusal(entry, response.status, body);
        // Perhaps the refused part was undone since, e.g. a pasted text that is too long.
        if (next === "wait" || (next === "refused" && document.clientSeq === clientSeq)) {
          return;
        }
      }
    } finally {
      // At once, so that nobody waits for an exchange that is already over.
      entry.syncing = null;
      this.reportState();
    }
  }

  private async handleRefusal(
    entry: Entry,
    status: number,
    body: unknown,
  ): Promise<"again" | "wait" | "refused"> {
    const code = (body as { code?: unknown } | null)?.code;
    if (code === "collab_not_joined" && (await this.options.rejoin())) {
      return "again";
    }
    const isGone = code === "file_locked" || code === "file_not_found";
    if (isGone) {
      this.options.onFilesChanged?.();
    }
    if (
      code === "collab_not_joined" ||
      isTemporaryStatus(status) ||
      // Nothing is in danger. The file leaves the session as soon as the list is loaded.
      (isGone && !entry.document.hasUnsentText)
    ) {
      this.planRetry(entry);
      return "wait";
    }
    entry.problem = "refused";
    return "refused";
  }

  private planRetry(entry: Entry): void {
    if (!this.isActive(entry) || (!entry.isBehind && this.settleIfConfirmed(entry))) {
      return;
    }
    entry.problem = "retrying";
    const limitMs = Math.min(
      RETRY_MAX_DELAY_MS,
      (this.options.retryDelayMs ?? RETRY_DELAY_MS) * 2 ** entry.attempts,
    );
    entry.attempts += 1;
    // The random part keeps a whole class from sending at the same moment after an outage.
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      void this.sync(entry);
    }, limitMs * (0.5 + Math.random() / 2));
  }

  /** Fetches what the server has and we do not know yet. `false` if that has failed. */
  private async fetchMissed(entry: Entry): Promise<boolean> {
    const { document } = entry;
    const since = document.version;
    // From here on there may be something newer than the answer.
    entry.isBehind = false;
    let response: Response;
    let answer: unknown;
    try {
      response = await this.request(entry, `/state?since=${since}`);
      answer = await readAnswer(response);
    } catch {
      entry.isBehind = true;
      this.planRetry(entry);
      return false;
    }
    if (!this.isActive(entry)) {
      return false;
    }
    if (!response.ok) {
      entry.isBehind = true;
      return (await this.handleRefusal(entry, response.status, answer)) === "again";
    }
    entry.problem = null;
    entry.attempts = 0;
    const { version, updates, start, content } = answer as CollabFileStateResponse;
    if (start !== undefined) {
      document.recognize(start);
    }
    const isReceived = updates !== undefined && tryReceive(document, version, updates);
    if (!isReceived && (version > document.version || version < since)) {
      // The second case: the server had to go back to an older state, e.g. a backup.
      document.receiveText(version, content);
    }
    return true;
  }

  private request(entry: Entry, suffix: string, init?: RequestInit): Promise<Response> {
    const path = `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(this.workspaceId)}/collab/files/${encodeURIComponent(entry.fileId)}${suffix}`;
    return this.options.apiFetch(path, { ...init, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
  }

  private keepInJournal(entry: Entry): void {
    const { journal } = this.options;
    const { document, formerOrigins } = entry;
    entry.isInJournal = true;
    if (journal === undefined) {
      return;
    }
    entry.journaled = journal
      .put({
        workspaceId: this.workspaceId,
        fileId: entry.fileId,
        content: document.text,
        savedContent: document.confirmedText,
        expectedVersion: document.version,
        clientSessionId: this.options.clientSessionId,
        clientSeq: document.clientSeq,
        ...(formerOrigins.length > 0 ? { formerOrigins } : {}),
        updatedAt: Date.now(),
      })
      .catch(() => {});
  }

  /** The server may have our text although the answer to our request was lost. */
  private settleIfConfirmed(entry: Entry): boolean {
    if (entry.document.hasUnsentText) {
      return false;
    }
    // Every edit has put the text into the journal.
    const wasUnsent = entry.isInJournal;
    this.settle(entry);
    if (wasUnsent) {
      this.reportState();
    }
    return true;
  }

  /** Nothing is waiting to be sent any more. */
  private settle(entry: Entry): void {
    if (entry.isInJournal) {
      void this.options.journal?.delete(this.workspaceId, entry.fileId).catch(() => {});
    }
    entry.isInJournal = false;
    entry.formerOrigins = [];
    if (!entry.isBehind) {
      clearRetry(entry);
      entry.problem = null;
      entry.attempts = 0;
    }
  }
}

async function waitAtMost(limitMs: number, promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs);
    }),
  ]);
  clearTimeout(timer);
}

function clearRetry(entry: Entry): void {
  if (entry.retryTimer !== null) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
}

/** Unsent text is never "synced", nor is a text that is known to be out of date. */
function readState({ document, isBehind, problem }: Entry): SharedFilesState {
  if (problem !== null && (document.hasUnsentText || isBehind)) {
    return problem;
  }
  return document.hasUnsentText ? "pending" : "synced";
}

/** The authority keeps read-only files and hidden tests out of a session. */
function isShareable(file: WorkspaceFile): boolean {
  return file.readOnly !== true && file.hiddenFromStudents !== true;
}

function describeEntry(entry: Entry): SharedFile {
  const { fileId, document, formerOrigins, problem } = entry;
  return {
    fileId,
    content: document.text,
    savedContent: document.confirmedText,
    version: document.version,
    clientSeq: document.clientSeq,
    formerOrigins,
    unsent: document.hasUnsentText,
    failed: document.hasUnsentText && problem !== null,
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
