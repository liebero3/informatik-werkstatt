import { DatabaseSync } from "node:sqlite";

/** Writes a standalone copy of an open database to a new file and checks it. */
export function writeVerifiedCopy(db: DatabaseSync, targetPath: string): void {
  db.exec(`VACUUM INTO '${targetPath.replaceAll("'", "''")}'`);

  const copy = new DatabaseSync(targetPath, { readOnly: true });
  try {
    const rows = copy.prepare("PRAGMA quick_check").all() as Array<{
      quick_check: string;
    }>;
    if (rows.length !== 1 || rows[0]?.quick_check?.toLowerCase() !== "ok") {
      throw new Error(`Backup PRAGMA quick_check failed: ${JSON.stringify(rows)}`);
    }
  } finally {
    copy.close();
  }
}
