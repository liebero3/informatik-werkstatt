import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { DatabaseManager } from "../db/database-manager.js";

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

function escapeSqliteStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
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

/**
 * Creates a standalone, `PRAGMA quick_check`-verified SQLite backup via
 * `VACUUM INTO`, `fsync`s and atomically renames it (`OIDE_BACKUP_KEEP=1`
 * semantics), and checkpoints the live WAL.
 */
export async function runVacuumBackup(
  options: VacuumBackupOptions,
): Promise<VacuumBackupResult> {
  const filename = options.filename ?? "onlineide.db";
  validateBackupFilename(filename);

  const startMs = performance.now();
  const backupDir = path.resolve(options.backupDir);
  await mkdir(backupDir, { recursive: true });

  const targetPath = path.join(backupDir, filename);
  const tmpPath = `${targetPath}.tmp`;

  // Remove any stale temporary file from an interrupted previous run.
  await rm(tmpPath, { force: true });

  try {
    const writeDb = options.dbManager.getWriteDb();
    writeDb.exec(`VACUUM INTO '${escapeSqliteStringLiteral(tmpPath)}'`);

    // Verify the standalone backup read-only before replacing the live backup.
    const verifyDb = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const rows = verifyDb.prepare("PRAGMA quick_check").all() as Array<{
        quick_check: string;
      }>;
      if (
        rows.length !== 1 ||
        rows[0]?.quick_check?.toLowerCase() !== "ok"
      ) {
        throw new Error(
          `Backup PRAGMA quick_check failed: ${JSON.stringify(rows)}`,
        );
      }
    } finally {
      verifyDb.close();
    }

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

function msUntilNextDailyRun(now: Date): number {
  const next = new Date(now);
  next.setUTCHours(DAILY_RUN_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

/**
 * Runs `task` once per day at 03:00 UTC. `task` handles its own errors; a rejection never
 * stops the schedule.
 */
export function scheduleDaily(task: () => Promise<void>): DailyScheduleHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (): void => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void task()
        .catch(() => {})
        .finally(scheduleNext);
    }, msUntilNextDailyRun(new Date()));
    timer.unref?.();
  };

  scheduleNext();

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
