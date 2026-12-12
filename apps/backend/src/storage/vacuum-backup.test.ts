import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import { runVacuumBackup, scheduleDailyBackup } from "./vacuum-backup.js";

describe("VacuumBackup", () => {
  const tempDirs: string[] = [];
  const managers: DatabaseManager[] = [];

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("creates a quick_check-verified standalone SQLite backup even with active WAL data", async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-backup-test-"));
    tempDirs.push(dataDir);
    const backupDir = path.join(dataDir, "backup");

    const dbManager = new DatabaseManager({
      dbPath: path.join(dataDir, "onlineide.db"),
    });
    managers.push(dbManager);
    dbManager.migrate();

    // Populate data in WAL mode.
    dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO schools (slug, name) VALUES ('gym-1', 'Gymnasium Eins')",
      ).run();
    });

    // Leave a stale .tmp file to verify cleanup.
    const staleTmp = path.join(backupDir, "onlineide.db.tmp");
    const dbBackupResult = await runVacuumBackup({
      dbManager,
      backupDir,
    });

    expect(dbBackupResult.verified).toBe(true);
    expect(dbBackupResult.sizeBytes).toBeGreaterThan(0);
    expect(existsSync(dbBackupResult.backupPath)).toBe(true);
    expect(existsSync(staleTmp)).toBe(false);

    // Open the standalone backup independently and verify data is present.
    const standalone = new DatabaseSync(dbBackupResult.backupPath, {
      readOnly: true,
    });
    try {
      const row = standalone
        .prepare("SELECT slug, name FROM schools WHERE slug = 'gym-1'")
        .get() as { slug: string; name: string } | undefined;
      expect(row).toEqual({ slug: "gym-1", name: "Gymnasium Eins" });
    } finally {
      standalone.close();
    }

    // Re-running overwrites atomically (OIDE_BACKUP_KEEP=1) and cleans stale .tmp.
    writeFileSync(staleTmp, "stale");
    const second = await runVacuumBackup({ dbManager, backupDir });
    expect(second.verified).toBe(true);
    expect(existsSync(staleTmp)).toBe(false);

    // Scheduler starts and stops cleanly without leaking handles.
    const scheduler = scheduleDailyBackup({ dbManager, backupDir });
    scheduler.stop();
  });
});
