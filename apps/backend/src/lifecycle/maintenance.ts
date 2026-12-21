import path from "node:path";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import { runVacuumBackup, scheduleDaily } from "../storage/vacuum-backup.js";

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
  readonly backupDir: string;
  readonly log: MaintenanceLogger;
}

export interface MaintenanceHandle {
  /** Cancels the next run and waits for a run that is already in progress. */
  stop(): Promise<void>;
}

export interface PurgeExpiredAuthResult {
  readonly sessions: number;
  readonly tokens: number;
}

export function resolveBackupDir(dataDir: string, configured?: string): string {
  return configured ?? path.join(dataDir, "backup");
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

/**
 * One maintenance pass. The backup runs first so cleanup never precedes it, and each
 * step is isolated: a failing step is logged and does not prevent the others.
 */
export async function runMaintenance(options: MaintenanceOptions): Promise<void> {
  const { dbManager, casStore, backupDir, log } = options;

  const step = async (name: string, fn: () => Promise<object> | object): Promise<boolean> => {
    try {
      log.info({ step: name, ...(await fn()) }, "Maintenance step finished");
      return true;
    } catch (err: unknown) {
      log.error({ step: name, err }, "Maintenance step failed");
      return false;
    }
  };

  const backupOk = await step("backup", () => runVacuumBackup({ dbManager, backupDir }));
  if (!backupOk) {
    // Never delete anything on a night without a fresh, verified backup.
    return;
  }
  await step("purge-expired-auth", () => purgeExpiredAuth(dbManager));
  await step("blob-gc", async () => {
    const marked = casStore.markUnreferencedBlobs();
    const swept = await casStore.sweepEligibleBlobs();
    return { marked: marked.markedCount, swept: swept.sweptCount };
  });
}

/** Schedules `runMaintenance` daily at 03:00 UTC. */
export function startMaintenance(options: MaintenanceOptions): MaintenanceHandle {
  let running: Promise<void> = Promise.resolve();
  const schedule = scheduleDaily(() => {
    running = runMaintenance(options);
    return running;
  });
  return {
    stop: async () => {
      schedule.stop();
      await running;
    },
  };
}
