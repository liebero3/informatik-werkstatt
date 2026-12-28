import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import { backupBlobs, backupGitRepos, pruneBackupBlobs } from "../storage/file-backup.js";
import type { GitObjectStore } from "../storage/git-object-store.js";
import { readLastBackupAt, runVacuumBackup, scheduleDaily } from "../storage/vacuum-backup.js";
import { isStorageFull } from "./storage-health.js";

/** Keeps expired auth rows for a while so support can still trace a recent login problem. */
const EXPIRED_AUTH_GRACE_DAYS = 7;

/**
 * Only short-lived auth/handoff purposes. `bug_undo`, `bug_fix_notify` and `git_trash`
 * may carry follow-up work and are deliberately left untouched.
 */
const PURGEABLE_TOKEN_PURPOSES = [
  "session_resume",
  "lti_launch",
  "lti_nonce",
  "native_bootstrap",
  "tab_handoff",
  "exam_hotswap",
  "qr_lesson_window",
  "beamer_pair",
] as const;

export interface MaintenanceLogger {
  info(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface MaintenanceOptions {
  readonly dbManager: DatabaseManager;
  readonly casStore: CasBlobStore;
  readonly gitStore: GitObjectStore;
  /** Receives `onlineide.db`, `blobs/` and `git/` in the same layout as the data directory. */
  readonly backupDir: string;
  readonly log: MaintenanceLogger;
}

export interface MaintenanceHandle {
  /** Cancels the next run and interrupts a file backup that is already in progress. */
  stop(): Promise<void>;
}

export interface PurgeExpiredAuthResult {
  readonly sessions: number;
  readonly tokens: number;
}

export function purgeExpiredAuth(
  dbManager: DatabaseManager,
  now = new Date(),
): PurgeExpiredAuthResult {
  const cutoffIso = new Date(
    now.getTime() - EXPIRED_AUTH_GRACE_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  return dbManager.writeTx((db) => {
    const placeholders = PURGEABLE_TOKEN_PURPOSES.map(() => "?").join(", ");
    const tokens = db
      .prepare(
        `DELETE FROM ephemeral_tokens
          WHERE purpose IN (${placeholders}) AND expires_at <= ?`,
      )
      .run(...PURGEABLE_TOKEN_PURPOSES, cutoffIso);
    const sessions = db
      .prepare("DELETE FROM sessions WHERE expires_at <= ?")
      .run(cutoffIso);
    return { sessions: Number(sessions.changes), tokens: Number(tokens.changes) };
  }, "maintenance:purge-expired-auth");
}

function logFullStorage({ dbManager, log }: MaintenanceOptions): void {
  const dataDir = path.dirname(dbManager.dbPath);
  if (isStorageFull(dataDir)) {
    log.error({ dataDir }, "The disk is almost full; saving and backups will fail");
  }
}

/**
 * One maintenance pass. Cleanup only runs after the backup succeeded, so nothing is
 * deleted on a night without a complete, fresh backup.
 */
export async function runMaintenance(
  options: MaintenanceOptions,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const { dbManager, casStore, gitStore, backupDir, log } = options;
  logFullStorage(options);

  const step = async (name: string, fn: () => Promise<object> | object): Promise<boolean> => {
    try {
      log.info({ step: name, ...(await fn()) }, "Maintenance step finished");
      return true;
    } catch (err: unknown) {
      log.error({ step: name, err }, "Maintenance step failed");
      return false;
    }
  };

  const backupOk = await step("backup", async () => {
    // Files are only added before the new database copy replaces the old one and only removed
    // afterwards, so an interrupted run always leaves a complete backup behind.
    let files = {};
    const database = await runVacuumBackup({
      dbManager,
      backupDir,
      beforePublish: async (databaseCopyPath) => {
        const { unreadableBlobs, ...blobs } = await backupBlobs({
          casStore,
          databaseCopyPath,
          backupDir,
          signal,
        });
        if (unreadableBlobs.length > 0) {
          log.error(
            { count: unreadableBlobs.length, examples: unreadableBlobs.slice(0, 20) },
            "Blobs are missing or corrupted in the live store and could not be backed up",
          );
        }
        files = { ...blobs, ...(await backupGitRepos({ gitStore, backupDir, signal })) };
      },
    });
    const pruned = await pruneBackupBlobs({
      databaseCopyPath: database.backupPath,
      backupDir,
      signal,
    });
    return { ...database, ...files, ...pruned };
  });
  if (!backupOk) {
    return;
  }
  await step("purge-expired-auth", () => purgeExpiredAuth(dbManager));
  await step("blob-gc", async () => {
    const marked = casStore.markUnreferencedBlobs();
    const swept = await casStore.sweepEligibleBlobs();
    return { marked: marked.markedCount, swept: swept.sweptCount };
  });
}

/**
 * Backing up into the data directory itself would replace the open database with its own copy,
 * so the server refuses to start with such a configuration, symlinks included.
 */
export function assertSeparateBackupDir(dirs: {
  readonly dataDir: string;
  readonly backupDir: string;
}): void {
  const resolve = (dir: string): string => (existsSync(dir) ? realpathSync(dir) : path.resolve(dir));
  if (resolve(dirs.backupDir) === resolve(dirs.dataDir)) {
    throw new Error("OIDE_BACKUP_DIR must not be the same directory as OIDE_DATA_DIR.");
  }
}

/** Schedules `runMaintenance` daily at 03:00 UTC and catches up on a missed run. */
export function startMaintenance(options: MaintenanceOptions): MaintenanceHandle {
  const { backupDir, log } = options;
  const lastBackupAt = readLastBackupAt(backupDir);
  log.info({ lastBackupAt: lastBackupAt?.toISOString() ?? null }, "Last backup");
  logFullStorage(options);

  const abort = new AbortController();
  let running: Promise<void> = Promise.resolve();
  const schedule = scheduleDaily(() => {
    running = runMaintenance(options, abort.signal);
    return running;
  }, lastBackupAt);
  return {
    stop: async () => {
      schedule.stop();
      abort.abort();
      await running;
    },
  };
}
