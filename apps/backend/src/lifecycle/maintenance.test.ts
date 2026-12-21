import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import { CasBlobStore } from "../storage/cas-blob-store.js";
import { purgeExpiredAuth, runMaintenance, startMaintenance } from "./maintenance.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("nightly maintenance", () => {
  let dataDir: string;
  let backupDir: string;
  let dbManager: DatabaseManager;
  let casStore: CasBlobStore;
  const log = { info: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-maintenance-"));
    backupDir = path.join(dataDir, "backup");
    dbManager = new DatabaseManager({ dbPath: path.join(dataDir, "onlineide.db") });
    dbManager.migrate();
    casStore = new CasBlobStore({ dataDir, dbManager });
    log.info.mockClear();
    log.error.mockClear();
    dbManager.writeTx((db) => {
      db.exec("INSERT INTO schools (id, slug, name) VALUES (1, 'gym', 'Gymnasium')");
      db.exec(
        "INSERT INTO users (id, school_id, username, display_name, school_role) VALUES (1, 1, 'ada', 'Ada', 'student')",
      );
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    dbManager.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function addSession(id: string, expiresAt: Date): void {
    dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO sessions (id, user_id, csrf_token, auth_method, expires_at) VALUES (?, 1, 'csrf', 'oidc', ?)",
      ).run(id, expiresAt.toISOString());
    });
  }

  function addToken(key: string, purpose: string, expiresAt: Date): void {
    dbManager.writeTx((db) => {
      db.prepare(
        "INSERT INTO ephemeral_tokens (token_key, purpose, expires_at) VALUES (?, ?, ?)",
      ).run(key, purpose, expiresAt.toISOString());
    });
  }

  function column(sql: string): unknown[] {
    return dbManager.read((db) =>
      db.prepare(sql).all().map((row) => Object.values(row)[0]),
    );
  }

  it("runs at 03:00 UTC, writes a readable backup, and repeats the next day", async () => {
    vi.useFakeTimers({
      now: new Date("2026-12-21T02:59:00Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const maintenance = startMaintenance({ dbManager, casStore, backupDir, log });
    const backupPath = path.join(backupDir, "onlineide.db");

    vi.advanceTimersByTime(30_000);
    expect(existsSync(backupPath)).toBe(false);

    const backups = () =>
      log.info.mock.calls.filter(([details]) => details.step === "backup").length;
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(3));
    expect(backups()).toBe(1);

    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(copy.prepare("SELECT username FROM users").get()).toEqual({ username: "ada" });
    } finally {
      copy.close();
    }

    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    vi.advanceTimersByTime(DAY_MS);
    await vi.waitFor(() => expect(backups()).toBe(2));

    await maintenance.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("purges long-expired sessions and auth tokens but keeps everything else", () => {
    const now = new Date();
    const old = new Date(now.getTime() - 8 * DAY_MS);
    addSession("s-active", new Date(now.getTime() + DAY_MS));
    addSession("s-recently-expired", new Date(now.getTime() - DAY_MS));
    addSession("s-old", old);
    addToken("nonce-old", "lti_nonce", old);
    addToken("nonce-valid", "lti_nonce", new Date(now.getTime() + DAY_MS));
    addToken("trash-old", "git_trash", old);

    expect(purgeExpiredAuth(dbManager, now)).toEqual({ sessions: 1, tokens: 1 });
    expect(column("SELECT id FROM sessions ORDER BY id")).toEqual([
      "s-active",
      "s-recently-expired",
    ]);
    expect(column("SELECT token_key FROM ephemeral_tokens ORDER BY token_key")).toEqual([
      "nonce-valid",
      "trash-old",
    ]);
  });

  it("only sweeps unreferenced blobs after the grace period", async () => {
    const blob = await casStore.put(Buffer.from("orphan"), { mimeType: "text/plain" });
    await runMaintenance({ dbManager, casStore, backupDir, log });
    expect(casStore.has(blob.sha256)).toBe(true);

    dbManager.writeTx((db) => {
      db.prepare("UPDATE blobs SET gc_eligible_at = ?").run(new Date(0).toISOString());
    });
    await runMaintenance({ dbManager, casStore, backupDir, log });
    expect(casStore.has(blob.sha256)).toBe(false);
  });

  it("logs a failed backup and deletes nothing that night", async () => {
    addSession("s-old", new Date(0));
    writeFileSync(backupDir, "not a directory");

    await runMaintenance({ dbManager, casStore, backupDir, log });

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ step: "backup" });
    expect(column("SELECT id FROM sessions")).toEqual(["s-old"]);
  });
});
