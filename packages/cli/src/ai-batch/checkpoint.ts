import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** What a run belongs to. Submission IDs only hold for one key and one assignment. */
export interface CheckpointScope {
  readonly apiUrl: string;
  readonly keyId: string;
  readonly assignmentId: string;
}

/** A submission whose hints are stored in the Werkstatt. */
export interface FinishedSubmission {
  readonly contentRevision: string;
  readonly taskRevision: string;
  /** Labels of its mistakes. */
  readonly mistakes: readonly string[];
}

interface CheckpointData {
  readonly version: 1;
  readonly scope: CheckpointScope;
  finished: Record<string, FinishedSubmission>;
  /** What the stored plenum draft is based on. */
  plenumBasis: string | null;
  /** Submissions whose question has failed since they were last finished; the latest one is last. */
  failed: readonly string[];
  /** Hash of address and model that have given a usable answer. */
  workingSetup: string | null;
}

export class CheckpointError extends Error {
  override readonly name = "CheckpointError";
}

function isNodeError(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException).code === code;
}

/** For errors of the file system: names the file and the way out. */
function toAccessError(file: string, err: unknown): CheckpointError {
  if (isNodeError(err, "EISDIR")) {
    return new CheckpointError(
      `${file} ist ein Ordner und keine Datei. Mit --state kannst du eine andere Fortschrittsdatei angeben.`,
    );
  }
  const { code, message } = err as NodeJS.ErrnoException;
  return new CheckpointError(
    `${file} lässt sich nicht lesen oder schreiben (${code ?? message}). Mit --state kannst du eine andere Fortschrittsdatei angeben.`,
  );
}

/**
 * Progress of a run in a file only its owner can read. It has submission IDs, revisions and labels
 * of mistakes, but neither code nor the text of hints. Every change is written at once and
 * replaces the file as a whole, so that it is intact whenever the process ends.
 */
export class Checkpoint {
  readonly #file: string;
  readonly #data: CheckpointData;
  /** What is done is hidden, but stays in the file until `noteUsableAnswer`. */
  #isAboutToRestart: boolean;

  private constructor(file: string, data: CheckpointData, restart: boolean) {
    this.#file = file;
    this.#data = data;
    this.#isAboutToRestart = restart;
  }

  /** `restart` forgets what is done as soon as there is something new to replace it. */
  static open(file: string, scope: CheckpointScope, restart: boolean): Checkpoint {
    const fresh: CheckpointData = {
      version: 1,
      scope,
      finished: {},
      plenumBasis: null,
      failed: [],
      workingSetup: null,
    };
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err: unknown) {
      if (isNodeError(err, "ENOENT")) {
        return new Checkpoint(file, fresh, restart);
      }
      throw toAccessError(file, err);
    }
    let stored: Partial<CheckpointData> | null = null;
    try {
      stored = JSON.parse(text) as Partial<CheckpointData> | null;
    } catch {
      // Reported below: `--state` may name some other file by mistake.
    }
    if (stored?.version !== 1 || stored.scope === undefined || stored.finished === undefined) {
      throw new CheckpointError(`${file} ist keine Fortschrittsdatei von „oide ai-batch“`);
    }
    const { apiUrl, keyId, assignmentId } = stored.scope;
    if (
      apiUrl !== scope.apiUrl ||
      keyId !== scope.keyId ||
      assignmentId !== scope.assignmentId
    ) {
      throw new CheckpointError(
        `${file} gehört zu einer anderen Aufgabe, einem anderen Schlüssel oder einer anderen Werkstatt`,
      );
    }
    return new Checkpoint(file, { ...fresh, ...stored }, restart);
  }

  /** Whether the file still has what was done before the restart. */
  get isAboutToRestart(): boolean {
    return this.#isAboutToRestart;
  }

  /** `undefined` if the submission or the task has changed since. */
  find(
    submissionId: string,
    contentRevision: string,
    taskRevision: string,
  ): FinishedSubmission | undefined {
    const entry = this.#isAboutToRestart ? undefined : this.#data.finished[submissionId];
    return entry?.contentRevision === contentRevision && entry.taskRevision === taskRevision
      ? entry
      : undefined;
  }

  finish(submissionId: string, entry: FinishedSubmission): void {
    this.#data.finished[submissionId] = entry;
    this.#data.failed = this.#data.failed.filter((id) => id !== submissionId);
    this.#save();
  }

  /** -1 if the submission has not failed; the longer ago it has, the lower. */
  failureRank(submissionId: string): number {
    return this.#data.failed.indexOf(submissionId);
  }

  noteFailure(submissionIds: readonly string[]): void {
    this.#data.failed = [
      ...this.#data.failed.filter((id) => !submissionIds.includes(id)),
      ...submissionIds,
    ];
    this.#save();
  }

  get workingSetup(): string | null {
    return this.#data.workingSetup;
  }

  /** `setup` works. A restart takes effect now: whatever fails before this costs no progress. */
  noteUsableAnswer(setup: string): void {
    if (this.#isAboutToRestart || this.#data.workingSetup !== setup) {
      if (this.#isAboutToRestart) {
        this.#data.finished = {};
        this.#data.plenumBasis = null;
        this.#isAboutToRestart = false;
      }
      this.#data.workingSetup = setup;
      this.#save();
    }
  }

  /** Drops all other submissions; always writes the file. */
  retainOnly(submissionIds: ReadonlySet<string>): void {
    for (const submissionId of Object.keys(this.#data.finished)) {
      if (!submissionIds.has(submissionId)) {
        delete this.#data.finished[submissionId];
      }
    }
    this.#data.failed = this.#data.failed.filter((id) => submissionIds.has(id));
    this.#save();
  }

  get plenumBasis(): string | null {
    return this.#isAboutToRestart ? null : this.#data.plenumBasis;
  }

  finishPlenum(basis: string): void {
    this.#data.plenumBasis = basis;
    this.#save();
  }

  #save(): void {
    try {
      this.#write();
    } catch (err: unknown) {
      throw toAccessError(this.#file, err);
    }
  }

  #write(): void {
    const temporary = `${this.#file}.tmp`;
    // The mode only applies to new files.
    rmSync(temporary, { force: true });
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify(this.#data));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, this.#file);
  }
}

interface LockOwner {
  readonly pid: number;
  /** Tells the process from a later one with the same number; `null` if the system does not say. */
  readonly processStart: string | null;
  readonly lockedAt: number;
}

/** Locks of this process. */
const heldLocks = new Set<string>();
/** Between creating and writing a lock file. */
const LOCK_WRITE_MS = 300;

/**
 * Keeps a second run from using the same file: each would forget what the other one has done.
 * Returns a function that releases the lock.
 */
export async function lockCheckpoint(file: string): Promise<() => void> {
  const lockFile = `${path.resolve(file)}.lock`;
  try {
    mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  } catch (err: unknown) {
    throw toAccessError(file, err);
  }
  const own: LockOwner = {
    pid: process.pid,
    processStart: readProcessStart(process.pid),
    lockedAt: Date.now(),
  };
  for (;;) {
    try {
      writeFileSync(lockFile, JSON.stringify(own), { flag: "wx", mode: 0o600 });
      heldLocks.add(lockFile);
      return () => {
        heldLocks.delete(lockFile);
        rmSync(lockFile, { force: true });
      };
    } catch (err: unknown) {
      if (!isNodeError(err, "EEXIST")) {
        throw toAccessError(file, err);
      }
    }
    let owner = readLockOwner(lockFile);
    if (owner === null) {
      await delay(LOCK_WRITE_MS);
      owner = readLockOwner(lockFile);
    }
    if (owner !== null && isAtWork(owner, lockFile)) {
      throw new CheckpointError(
        `Für diese Aufgabe arbeitet schon ein anderer Lauf (Prozess ${owner.pid}). Wenn das nicht stimmt, lösche ${lockFile}`,
      );
    }
    // Left behind by a run that was killed, or by a power cut: then the file may even be empty.
    try {
      rmSync(lockFile, { force: true });
    } catch (err: unknown) {
      throw toAccessError(lockFile, err);
    }
  }
}

/** `null` if the file does not name an owner, or is gone. */
function readLockOwner(lockFile: string): LockOwner | null {
  try {
    const owner = JSON.parse(readFileSync(lockFile, "utf8")) as Partial<LockOwner> | null;
    return Number.isSafeInteger(owner?.pid) && owner!.pid! > 0 ? (owner as LockOwner) : null;
  } catch (err: unknown) {
    if (err instanceof SyntaxError || isNodeError(err, "ENOENT")) {
      return null;
    }
    throw toAccessError(lockFile, err);
  }
}

function isAtWork({ pid, processStart, lockedAt }: LockOwner, lockFile: string): boolean {
  if (pid === process.pid) {
    // In a container every run may have the same number.
    return heldLocks.has(lockFile);
  }
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (isNodeError(err, "ESRCH")) {
      return false;
    }
  }
  const currentStart = readProcessStart(pid);
  if (processStart !== null && currentStart !== null) {
    return processStart === currentStart;
  }
  // Without the start of the process at least a restart of the computer shows, give or take a minute.
  return lockedAt > Date.now() - os.uptime() * 1000 - 60_000;
}

/** Only Linux tells: boot ID, and clock ticks from booting to the start of the process. */
function readProcessStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The second field is the name in brackets and may contain anything; this is the 22nd.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${bootId} ${startTicks}`;
  } catch {
    return null;
  }
}
