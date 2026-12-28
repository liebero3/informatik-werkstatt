import { statfsSync } from "node:fs";
import { readLastBackupAt } from "../storage/vacuum-backup.js";

/** Below this, saving fails at any moment: SQLite, Git and uploads all need room for new files. */
const MIN_FREE_BYTES = 50 * 1024 * 1024;

/** One missed night. A backup that is only caught up in the morning stays below this. */
const MAX_BACKUP_AGE_MS = 36 * 60 * 60 * 1000;

export function isStorageFull(dataDir: string): boolean {
  const { bavail, bsize } = statfsSync(dataDir);
  return bavail * bsize < MIN_FREE_BYTES;
}

export function isBackupOutdated(backupDir: string): boolean {
  const lastBackupAt = readLastBackupAt(backupDir);
  return lastBackupAt === null || Date.now() - lastBackupAt.getTime() > MAX_BACKUP_AGE_MS;
}
