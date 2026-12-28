import { statSync } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { DatabaseManager } from "../db/database-manager.js";
import { writeVerifiedCopy } from "../db/verified-copy.js";

const DATABASE_FILENAME = "onlineide.db";

// Primary result codes, https://www.sqlite.org/rescode.html
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export interface VacuumBackupOptions {
  readonly dbManager: DatabaseManager;
  readonly backupDir: string;
  readonly filename?: string;
  /**
   * Runs with the path of the verified copy before it replaces the previous backup. If it
   * throws, the previous backup stays in place.
   */
  readonly beforePublish?: (verifiedCopyPath: string) => Promise<void>;
}

export interface VacuumBackupResult {
  readonly backupPath: string;
  readonly sizeBytes: number;
  readonly durationMs: number;
  readonly verified: true;
}

export interface DailyScheduleHandle {
  stop(): void;
}

function validateBackupFilename(filename: string): void {
  if (
    filename.length === 0 ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename === "." ||
    filename === ".." ||
    filename.includes("\0")
  ) {
    throw new Error(`Invalid backup filename: '${filename}'`);
  }
}

/** The time of the first migration. It is unique per database and stays the same in every copy. */
function readCreatedAt(db: DatabaseSync): string | undefined {
  const row = db
    .prepare("SELECT applied_at FROM schema_migrations ORDER BY version LIMIT 1")
    .get() as { applied_at: string } | undefined;
  return row?.applied_at;
}

/** Whether SQLite reports the file itself as broken, rather than, say, missing permissions. */
function isDamagedDatabaseError(err: unknown): boolean {
  const { errcode } = err as { errcode?: number };
  const primaryCode = (errcode ?? 0) & 0xff;
  return primaryCode === SQLITE_CORRUPT || primaryCode === SQLITE_NOTADB;
}

/**
 * After a disk failure the server may start with an empty data directory. Its database must not
 * replace the backup that is needed for the restore. A backup that cannot be checked is kept too.
 */
function assertSameDatabase(dbManager: DatabaseManager, backupPath: string): void {
  const size = statSync(backupPath, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0) {
    return; // There is no backup yet.
  }
  let backupCreatedAt: string | undefined;
  try {
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      backupCreatedAt = readCreatedAt(backup);
    } finally {
      backup.close();
    }
  } catch (err: unknown) {
    if (isDamagedDatabaseError(err)) {
      return;
    }
    throw new Error(`${backupPath} could not be checked and was not replaced.`, { cause: err });
  }
  if (backupCreatedAt !== dbManager.read(readCreatedAt)) {
    throw new Error(
      `${backupPath} is the backup of another database and was not replaced. ` +
        "Restore it, or move it away if it is no longer needed.",
    );
  }
}

/** When the last complete backup was made, or `null` if there is none that can be read. */
export function readLastBackupAt(backupDir: string): Date | null {
  try {
    const file = statSync(path.join(backupDir, DATABASE_FILENAME));
    return file.isFile() && file.size > 0 ? file.mtime : null;
  } catch {
    return null;
  }
}

/**
 * Creates a standalone, `PRAGMA quick_check`-verified SQLite backup via
 * `VACUUM INTO`, `fsync`s and atomically renames it (`OIDE_BACKUP_KEEP=1`
 * semantics), and checkpoints the live WAL.
 */
export async function runVacuumBackup(
  options: VacuumBackupOptions,
): Promise<VacuumBackupResult> {
  const filename = options.filename ?? DATABASE_FILENAME;
  validateBackupFilename(filename);

  const startMs = performance.now();
  const backupDir = path.resolve(options.backupDir);
  await mkdir(backupDir, { recursive: true });

  const targetPath = path.join(backupDir, filename);
  const tmpPath = `${targetPath}.tmp`;
  assertSameDatabase(options.dbManager, targetPath);

  // Remove any stale temporary file from an interrupted previous run.
  await rm(tmpPath, { force: true });

  try {
    writeVerifiedCopy(options.dbManager.getWriteDb(), tmpPath);

    // Flush the verified backup file to stable storage before atomic rename.
    const fh = await open(tmpPath, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }

    await options.beforePublish?.(tmpPath);
    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  options.dbManager.checkpointTruncate();

  const fileStat = await stat(targetPath);
  const durationMs = performance.now() - startMs;

  return {
    backupPath: targetPath,
    sizeBytes: fileStat.size,
    durationMs,
    verified: true,
  };
}

const DAILY_RUN_HOUR_UTC = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Leaves a starting server some time before it catches up on a missed run. */
const CATCH_UP_DELAY_MS = 5 * 60 * 1000;

function msUntilNextDailyRun(now: Date): number {
  const next = new Date(now);
  next.setUTCHours(DAILY_RUN_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

/**
 * Runs `task` once per day at 03:00 UTC, and soon after the start if the latest of these runs
 * was missed. `task` handles its own errors; a rejection never stops the schedule.
 */
export function scheduleDaily(
  task: () => Promise<void>,
  lastRunAt: Date | null,
): DailyScheduleHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (delayMs: number): void => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void task()
        .catch(() => {})
        .finally(() => {
          schedule(msUntilNextDailyRun(new Date()));
        });
    }, delayMs);
    timer.unref?.();
  };

  const now = new Date();
  const untilNextRun = msUntilNextDailyRun(now);
  const previousRunAt = now.getTime() + untilNextRun - DAY_MS;
  const missed = lastRunAt === null || lastRunAt.getTime() < previousRunAt;
  schedule(missed ? Math.min(untilNextRun, CATCH_UP_DELAY_MS) : untilNextRun);

  return {
    stop(): void {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
