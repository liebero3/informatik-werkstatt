import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import { CasBlobStore } from "../storage/cas-blob-store.js";
import { GitObjectStore } from "../storage/git-object-store.js";
import {
  purgeExpiredAuth,
  runMaintenance,
  startMaintenance,
  type MaintenanceHandle,
} from "./maintenance.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A run does real file work, which takes a while on a busy machine. */
const RUN_TIMEOUT = { timeout: 10_000 };

describe("nightly maintenance", { timeout: 30_000 }, () => {
  let dataDir: string;
  let backupDir: string;
  let dbManager: DatabaseManager;
  let casStore: CasBlobStore;
  let gitStore: GitObjectStore;
  let maintenance: MaintenanceHandle | undefined;
  const log = { info: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-maintenance-"));
    backupDir = path.join(dataDir, "backup");
    dbManager = new DatabaseManager({ dbPath: path.join(dataDir, "onlineide.db") });
    dbManager.migrate();
    casStore = new CasBlobStore({ dataDir, dbManager });
    gitStore = new GitObjectStore({ dataDir, pseudonymSecret: "test" });
    log.info.mockClear();
    log.error.mockClear();
    dbManager.writeTx((db) => {
      db.exec("INSERT INTO schools (id, slug, name) VALUES (1, 'gym', 'Gymnasium')");
      db.exec(
        "INSERT INTO users (id, school_id, username, display_name, school_role) VALUES (1, 1, 'ada', 'Ada', 'student')",
      );
    });
  });

  afterEach(async () => {
    await maintenance?.stop();
    maintenance = undefined;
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
    maintenance = startMaintenance({ dbManager, casStore, gitStore, backupDir, log });
    const backupPath = path.join(backupDir, "onlineide.db");

    vi.advanceTimersByTime(30_000);
    expect(existsSync(backupPath)).toBe(false);

    const backups = () =>
      log.info.mock.calls.filter(([details]) => details.step === "backup").length;
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(4), RUN_TIMEOUT);
    expect(backups()).toBe(1);

    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(copy.prepare("SELECT username FROM users").get()).toEqual({ username: "ada" });
    } finally {
      copy.close();
    }

    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), RUN_TIMEOUT);
    vi.advanceTimersByTime(DAY_MS);
    await vi.waitFor(() => expect(backups()).toBe(2), RUN_TIMEOUT);

    await maintenance.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    { hours: "05:00 to 18:00", startHour: 5 },
    { hours: "02:00 to 18:00", startHour: 2 },
  ])("backs up once on every day when the server only runs from $hours UTC", async ({ startHour }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const backupPath = path.join(backupDir, "onlineide.db");
    const backups = () =>
      log.info.mock.calls.filter(([details]) => details.step === "backup").length;

    for (let day = 1; day <= 4; day += 1) {
      vi.setSystemTime(Date.UTC(2026, 11, day, startHour));
      maintenance = startMaintenance({ dbManager, casStore, gitStore, backupDir, log });
      for (let minutes = startHour * 60; minutes < 18 * 60; minutes += 10) {
        vi.advanceTimersByTime(10 * 60 * 1000);
        if (vi.getTimerCount() === 0) {
          // A run is in progress: its file work needs real time.
          await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), RUN_TIMEOUT);
          utimesSync(backupPath, new Date(), new Date());
        }
      }
      await maintenance.stop();
      // With the first start at 02:00 there is no backup yet, so one run precedes the nightly one.
      expect(backups()).toBe(day + (startHour < 3 ? 1 : 0));
    }
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    { access: "readable", mode: 0o600 },
    { access: "unreadable", mode: 0o000 },
  ])("never replaces a backup ($access) with the content of another database", async ({ mode }) => {
    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });
    expect(log.error).not.toHaveBeenCalled();
    const backupPath = path.join(backupDir, "onlineide.db");
    chmodSync(backupPath, mode);

    // The data directory is gone and the server has started with an empty one.
    const emptyDir = path.join(dataDir, "empty");
    const emptyDb = new DatabaseManager({ dbPath: path.join(emptyDir, "onlineide.db") });
    try {
      emptyDb.migrate();
      await runMaintenance({
        dbManager: emptyDb,
        casStore: new CasBlobStore({ dataDir: emptyDir, dbManager: emptyDb }),
        gitStore: new GitObjectStore({ dataDir: emptyDir, pseudonymSecret: "test" }),
        backupDir,
        log,
      });
    } finally {
      emptyDb.close();
    }
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ step: "backup" });
    expect(String(log.error.mock.calls[0]?.[0].err)).toMatch(/was not replaced/);
    chmodSync(backupPath, 0o600);
    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(copy.prepare("SELECT username FROM users").get()).toEqual({ username: "ada" });
    } finally {
      copy.close();
    }
  });

  it.each([
    { damage: "overwritten", content: "damaged" },
    { damage: "empty", content: "" },
  ])("replaces a backup that is $damage", async ({ content }) => {
    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });
    writeFileSync(path.join(backupDir, "onlineide.db"), content);
    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });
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
    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });
    expect(casStore.has(blob.sha256)).toBe(true);

    dbManager.writeTx((db) => {
      db.prepare("UPDATE blobs SET gc_eligible_at = ?").run(new Date(0).toISOString());
    });
    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });
    expect(casStore.has(blob.sha256)).toBe(false);
  });

  function saveSnapshot(ref: "refs/oide/baseline" | "refs/oide/auto", source: string) {
    return gitStore.commitSnapshot({
      workspaceId: 1,
      ref,
      files: { "src/Main.java": source },
      message: "snapshot",
      author: { kind: "student", userId: 1 },
    });
  }

  it("restores database, blobs and Git snapshots from the backup alone", async () => {
    const maintenance = { dbManager, casStore, gitStore, backupDir, log };
    const small = await casStore.put(Buffer.from("small"), { mimeType: "text/plain" });
    await saveSnapshot("refs/oide/baseline", "class Main {}");
    await runMaintenance(maintenance);

    // The second night must pick up what changed since the first one.
    const large = await casStore.put(Buffer.alloc(20_000, "x"), { mimeType: "text/plain" });
    const latest = await saveSnapshot("refs/oide/auto", "class Main { int a; }");
    await runMaintenance(maintenance);
    expect(log.error).not.toHaveBeenCalled();

    const restoredDir = path.join(dataDir, "restored");
    cpSync(backupDir, restoredDir, { recursive: true });
    const restoredDb = new DatabaseManager({ dbPath: path.join(restoredDir, "onlineide.db") });
    try {
      const restoredCas = new CasBlobStore({ dataDir: restoredDir, dbManager: restoredDb });
      expect((await restoredCas.get(small.sha256)).data.toString()).toBe("small");
      expect((await restoredCas.get(large.sha256)).data.byteLength).toBe(20_000);

      const restoredGit = new GitObjectStore({ dataDir: restoredDir, pseudonymSecret: "test" });
      const oid = await restoredGit.readRef(1, "refs/oide/auto");
      expect(oid).toBe(latest.oid);
      expect(await restoredGit.readCommitFiles(1, latest.oid)).toEqual(
        await gitStore.readCommitFiles(1, latest.oid),
      );
      const baseline = await restoredGit.readRef(1, "refs/oide/baseline");
      expect(baseline).not.toBeNull();
      expect(await restoredGit.readCommitFiles(1, baseline!)).toBeDefined();
    } finally {
      restoredDb.close();
    }
  });

  it("removes a swept blob from the backup one night later", async () => {
    const maintenance = { dbManager, casStore, gitStore, backupDir, log };
    const blob = await casStore.put(Buffer.from("orphan"), { mimeType: "text/plain" });
    const inBackup = path.join(backupDir, path.relative(dataDir, casStore.getBlobPath(blob.sha256)));
    dbManager.writeTx((db) => {
      db.prepare("UPDATE blobs SET gc_eligible_at = ?").run(new Date(0).toISOString());
    });

    await runMaintenance(maintenance);
    expect(existsSync(casStore.getBlobPath(blob.sha256))).toBe(false);
    expect(existsSync(inBackup), "still listed in this night's database copy").toBe(true);

    await runMaintenance(maintenance);
    expect(existsSync(inBackup)).toBe(false);
  });

  it("reports a corrupted live blob and keeps the good backup copy", async () => {
    const maintenance = { dbManager, casStore, gitStore, backupDir, log };
    const blob = await casStore.put(Buffer.from("precious"), { mimeType: "text/plain" });
    const inBackup = path.join(backupDir, path.relative(dataDir, casStore.getBlobPath(blob.sha256)));
    writeFileSync(casStore.getBlobPath(blob.sha256), "broken!!");
    await runMaintenance(maintenance);
    expect(existsSync(inBackup)).toBe(false);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ count: 1, examples: [blob.sha256] });

    writeFileSync(casStore.getBlobPath(blob.sha256), "precious");
    await runMaintenance(maintenance);
    writeFileSync(casStore.getBlobPath(blob.sha256), "x");
    await runMaintenance(maintenance);
    expect(readFileSync(inBackup, "utf8")).toBe("precious");
  });

  it("keeps the previous complete backup when a run is interrupted", async () => {
    const maintenance = { dbManager, casStore, gitStore, backupDir, log };
    await casStore.put(Buffer.from("first night"), { mimeType: "text/plain" });
    await runMaintenance(maintenance);

    addSession("s-old", new Date(0));
    await casStore.put(Buffer.from("second night"), { mimeType: "text/plain" });
    await runMaintenance(maintenance, AbortSignal.abort());

    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ step: "backup" });
    expect(column("SELECT id FROM sessions")).toEqual(["s-old"]);
    const copy = new DatabaseSync(path.join(backupDir, "onlineide.db"), { readOnly: true });
    try {
      const listed = copy.prepare("SELECT sha256 FROM blobs").all() as { sha256: string }[];
      expect(listed).toHaveLength(1);
      for (const { sha256 } of listed) {
        const file = path.join(backupDir, path.relative(dataDir, casStore.getBlobPath(sha256)));
        expect(existsSync(file)).toBe(true);
      }
    } finally {
      copy.close();
    }
    expect(existsSync(path.join(backupDir, "onlineide.db.tmp"))).toBe(false);
  });

  it("logs a failed backup and deletes nothing that night", async () => {
    addSession("s-old", new Date(0));
    writeFileSync(backupDir, "not a directory");

    await runMaintenance({ dbManager, casStore, gitStore, backupDir, log });

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ step: "backup" });
    expect(column("SELECT id FROM sessions")).toEqual(["s-old"]);
  });
});
