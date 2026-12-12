import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { DatabaseManager } from "../db/database-manager.js";

export interface VacuumBackupOptions {
  readonly dbManager: DatabaseManager;
  readonly backupDir: string;
  readonly filename?: string;
}

export interface VacuumBackupResult {
  readonly backupPath: string;
  readonly sizeBytes: number;
  readonly durationMs: number;
  readonly verified: true;
}

export interface DailyBackupSchedulerOptions extends VacuumBackupOptions {
  readonly hourUtc?: number;
  readonly minuteUtc?: number;
  readonly onBackup?: (result: VacuumBackupResult) => void;
  readonly onError?: (error: unknown) => void;
}

export interface DailyBackupSchedulerHandle {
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

function msUntilNextUtcTime(
  now: Date,
  hourUtc: number,
  minuteUtc: number,
): number {
  const next = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hourUtc,
      minuteUtc,
      0,
      0,
    ),
  );
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

/**
 * Lightweight daily `VACUUM INTO` scheduler (default 03:00 UTC) with clean
 * `stop()` for graceful shutdown.
 */
export function scheduleDailyBackup(
  options: DailyBackupSchedulerOptions,
): DailyBackupSchedulerHandle {
  const hourUtc = options.hourUtc ?? 3;
  const minuteUtc = options.minuteUtc ?? 0;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (): void => {
    if (stopped) {
      return;
    }
    const delayMs = msUntilNextUtcTime(new Date(), hourUtc, minuteUtc);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) {
        return;
      }
      void runVacuumBackup(options)
        .then((result) => {
          options.onBackup?.(result);
        })
        .catch((err: unknown) => {
          options.onError?.(err);
        })
        .finally(() => {
          scheduleNext();
        });
    }, delayMs);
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
