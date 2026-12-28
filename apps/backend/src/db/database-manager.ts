import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { writeVerifiedCopy } from "./verified-copy.js";

export interface SlowTxInfo {
  readonly label: string;
  readonly durationMs: number;
}

export interface DatabaseManagerOptions {
  readonly dbPath: string;
  readonly migrationsDir?: string;
  readonly slowTxThresholdMs?: number;
  readonly onSlowTx?: (info: SlowTxInfo) => void;
}

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

const DEFAULT_SLOW_TX_THRESHOLD_MS = 50;

function getDefaultMigrationsDir(): string {
  return fileURLToPath(new URL("./migrations", import.meta.url));
}

/**
 * Dual-handle SQLite manager backed by Node 26 `node:sqlite`.
 *
 * - `writeDb` owns WAL writes (`BEGIN IMMEDIATE`) and schema migrations.
 * - `readDb` is opened `readOnly: true` with `PRAGMA query_only = ON`.
 * - Calls to `read()` made inside an active `writeTx()` automatically route to
 *   `writeDb` to guarantee read-your-own-writes consistency.
 */
export class DatabaseManager {
  readonly dbPath: string;
  private readonly migrationsDir: string;
  private readonly slowTxThresholdMs: number;
  private readonly onSlowTx: ((info: SlowTxInfo) => void) | undefined;

  private readonly writeDb: DatabaseSync;
  private readonly readDb: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  constructor(options: DatabaseManagerOptions) {
    if (options.dbPath === ":memory:" || options.dbPath.trim().length === 0) {
      throw new Error(
        "DatabaseManager requires a file-backed SQLite path for dual-handle WAL mode.",
      );
    }

    this.dbPath = path.resolve(options.dbPath);
    this.migrationsDir = options.migrationsDir ?? getDefaultMigrationsDir();
    this.slowTxThresholdMs =
      options.slowTxThresholdMs ?? DEFAULT_SLOW_TX_THRESHOLD_MS;
    this.onSlowTx = options.onSlowTx;

    mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.writeDb = new DatabaseSync(this.dbPath);
    this.configureWriteHandle(this.writeDb);

    this.readDb = new DatabaseSync(this.dbPath, { readOnly: true });
    this.configureReadHandle(this.readDb);
  }

  private configureWriteHandle(db: DatabaseSync): void {
    // busy_timeout comes first: switching to WAL already needs a lock that another process may hold.
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -32000;
      PRAGMA mmap_size = 134217728;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA trusted_schema = OFF;
    `);
  }

  private configureReadHandle(db: DatabaseSync): void {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA query_only = ON;
      PRAGMA trusted_schema = OFF;
    `);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("DatabaseManager is closed.");
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  isInWriteTx(): boolean {
    return this.txDepth > 0;
  }

  getWriteDb(): DatabaseSync {
    this.assertOpen();
    return this.writeDb;
  }

  getReadDb(): DatabaseSync {
    this.assertOpen();
    return this.readDb;
  }

  /**
   * Idempotently applies all pending `.sql` migrations from `migrationsDir` in
   * lexicographical order and verifies `PRAGMA foreign_key_check` is clean.
   *
   * All pending migrations share one transaction, so an update happens completely or not at all.
   * An existing database is copied to `<dbPath>.before-update` first.
   */
  migrate(): MigrationResult {
    this.assertOpen();

    this.writeDb.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) WITHOUT ROWID, STRICT;
    `);

    const appliedRows = this.writeDb
      .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
      .all() as Array<{ version: string }>;
    const appliedSet = new Set(appliedRows.map((row) => row.version));

    const files = readdirSync(this.migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));

    const applied: string[] = [];
    const alreadyApplied: string[] = [];

    const insertMigration = this.writeDb.prepare(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
    );

    for (const file of files) {
      (appliedSet.has(file) ? alreadyApplied : applied).push(file);
    }

    if (applied.length === 0) {
      this.assertForeignKeysIntact();
      return { applied, alreadyApplied };
    }

    if (alreadyApplied.length > 0) {
      this.saveCopyBeforeUpdate();
    }

    // Rebuilding a table drops the old one. With foreign keys on, that would delete all dependent
    // rows, and the setting cannot be changed inside a transaction.
    this.writeDb.exec("PRAGMA foreign_keys = OFF");
    try {
      this.writeTx((db) => {
        for (const file of applied) {
          db.exec(readFileSync(path.join(this.migrationsDir, file), "utf8"));
          insertMigration.run(file);
        }
        this.assertForeignKeysIntact();
      }, "migrate");
    } finally {
      this.writeDb.exec("PRAGMA foreign_keys = ON");
    }

    return { applied, alreadyApplied };
  }

  private assertForeignKeysIntact(): void {
    const fkViolations = this.writeDb.prepare("PRAGMA foreign_key_check").all();
    if (fkViolations.length > 0) {
      throw new Error(
        `PRAGMA foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations)}`,
      );
    }
  }

  private saveCopyBeforeUpdate(): void {
    const copyPath = `${this.dbPath}.before-update`;
    const tmpPath = `${copyPath}.tmp`;
    try {
      rmSync(tmpPath, { force: true });
      writeVerifiedCopy(this.writeDb, tmpPath);
      const fd = openSync(tmpPath, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, copyPath);
    } catch (err: unknown) {
      rmSync(tmpPath, { force: true });
      throw new Error(
        `Could not save a copy of the database before the update to ${copyPath}. The database was not changed.`,
        { cause: err },
      );
    }
  }

  /**
   * Makes new workspaces start above `highestUsedId`. Git folders are named after workspace ids,
   * so after a restored backup a reused id would attach a new workspace to someone else's work.
   */
  reserveWorkspaceIds(highestUsedId: number): void {
    this.writeTx((db) => {
      const { seq } = db
        .prepare("SELECT MAX(seq) AS seq FROM sqlite_sequence WHERE name = 'workspaces'")
        .get() as { seq: number | null };
      if (highestUsedId > (seq ?? 0)) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'workspaces'").run();
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('workspaces', ?)").run(
          highestUsedId,
        );
      }
    }, "reserve-workspace-ids");
  }

  /**
   * Executes a synchronous write transaction using `BEGIN IMMEDIATE` (or a
   * `SAVEPOINT` when nested inside an outer `writeTx`). Rolls back on throw.
   */
  writeTx<T>(fn: (db: DatabaseSync) => T, label = "anonymous"): T {
    this.assertOpen();

    const isOuter = this.txDepth === 0;
    const savepointName = `sp_tx_${this.txDepth}`;
    const startMs = isOuter ? performance.now() : 0;

    if (isOuter) {
      this.writeDb.exec("BEGIN IMMEDIATE");
    } else {
      this.writeDb.exec(`SAVEPOINT ${savepointName}`);
    }

    this.txDepth += 1;
    try {
      const result = fn(this.writeDb);
      if (isOuter) {
        this.writeDb.exec("COMMIT");
      } else {
        this.writeDb.exec(`RELEASE SAVEPOINT ${savepointName}`);
      }
      return result;
    } catch (err: unknown) {
      try {
        if (isOuter) {
          this.writeDb.exec("ROLLBACK");
        } else {
          this.writeDb.exec(
            `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`,
          );
        }
      } catch {
        // Ignore rollback failure if SQLite already rolled back the statement/transaction.
      }
      throw err;
    } finally {
      this.txDepth -= 1;
      if (isOuter) {
        const durationMs = performance.now() - startMs;
        if (durationMs > this.slowTxThresholdMs && this.onSlowTx !== undefined) {
          try {
            this.onSlowTx({ label, durationMs });
          } catch {
            // Never let slow-transaction logging fail a committed transaction.
          }
        }
      }
    }
  }

  /**
   * Executes a read callback against `readDb`, or against `writeDb` when
   * invoked inside an active `writeTx()` for read-your-own-writes consistency.
   */
  read<T>(fn: (db: DatabaseSync) => T): T {
    this.assertOpen();
    const handle = this.txDepth > 0 ? this.writeDb : this.readDb;
    return fn(handle);
  }

  /**
   * Runs `PRAGMA optimize` and `PRAGMA wal_checkpoint(TRUNCATE)` on `writeDb`.
   */
  checkpointTruncate(): void {
    this.assertOpen();
    this.writeDb.exec("PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);");
  }

  /**
   * Safely and idempotently closes `readDb` and `writeDb`.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    let firstError: unknown;
    try {
      this.readDb.close();
    } catch (err: unknown) {
      firstError = err;
    }
    try {
      this.writeDb.close();
    } catch (err: unknown) {
      if (firstError === undefined) {
        firstError = err;
      }
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  }
}
