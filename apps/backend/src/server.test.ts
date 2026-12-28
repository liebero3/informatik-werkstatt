import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfigFromEnv } from "./config.js";
import { startServer } from "./server.js";

describe("production server startup", () => {
  let dataDir: string;
  const signals = ["SIGTERM", "SIGINT"] as const;
  let listenersBefore: Map<string, Set<unknown>>;

  beforeEach(() => {
    listenersBefore = new Map(signals.map((s) => [s, new Set(process.listeners(s))]));
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-server-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (listenersBefore.get(signal)?.has(listener) !== true) {
          process.removeListener(signal, listener);
        }
      }
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("refuses to start when the backup would overwrite the live data directory", async () => {
    const link = `${dataDir}-link`;
    symlinkSync(dataDir, link);
    try {
      for (const backupDir of [dataDir, `${dataDir}/`, link]) {
        const config = loadConfigFromEnv({
          OIDE_DATA_DIR: dataDir,
          OIDE_BACKUP_DIR: backupDir,
          OIDE_LOG_LEVEL: "silent",
        });
        await expect(startServer({ ...config, port: 0 }), backupDir).rejects.toThrow(
          /OIDE_BACKUP_DIR/,
        );
      }
      expect(existsSync(path.join(dataDir, "onlineide.db"))).toBe(false);
    } finally {
      rmSync(link);
    }
  });

  it.each([
    { name: "the data directory by default", env: {}, expected: "backup" },
    { name: "OIDE_BACKUP_DIR when set", env: { OIDE_BACKUP_DIR: "elsewhere" }, expected: "elsewhere" },
  ])("writes the nightly backup to $name", async ({ env, expected }) => {
    vi.useFakeTimers({
      now: new Date("2026-12-21T02:59:30Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const config = loadConfigFromEnv({
      OIDE_DATA_DIR: dataDir,
      OIDE_LOG_LEVEL: "silent",
      ...Object.fromEntries(
        Object.entries(env).map(([key, dir]) => [key, path.join(dataDir, dir)]),
      ),
    });
    const close = await startServer({ ...config, port: 0 });
    try {
      const backup = path.join(dataDir, expected, "onlineide.db");
      expect(existsSync(backup)).toBe(false);
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => expect(existsSync(backup)).toBe(true));
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it("logs failed shutdown phases, saves the other sessions and exits with code 1", async () => {
    const program = `
      const [server, config, authority, dataDir] = process.argv.slice(1);
      const { CollabAuthority } = await import(authority);
      const flushed = [];
      CollabAuthority.prototype.flushWorkspace = async (id) => {
        flushed.push(id);
        if (id !== 2) throw new Error("ENOSPC: no space left on device");
      };
      const drainAll = CollabAuthority.prototype.drainAll;
      CollabAuthority.prototype.drainAll = function () {
        for (const id of [1, 2, 3]) this.sessions.set(id, { flushTimer: null });
        return drainAll.call(this).finally(() => console.log("flushed " + flushed));
      };
      const { startServer } = await import(server);
      const { loadConfigFromEnv } = await import(config);
      await startServer({ ...loadConfigFromEnv({ OIDE_DATA_DIR: dataDir, OIDE_LOG_LEVEL: "error" }), port: 0 });
      process.kill(process.pid, "SIGTERM");
    `;
    const dist = (file: string) => new URL(`../dist/${file}`, import.meta.url).href;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", program, dist("server.js"), dist("config.js"), dist("realtime/collab-authority.js"), dataDir],
      { stdio: ["ignore", "pipe", "inherit"], timeout: 25_000, killSignal: "SIGKILL" },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    expect(await once(child, "close")).toEqual([1, null]);
    expect(output).toContain("flushed 1,2,3");
    expect(output).toMatch(/"level":50.*flush_dirty_workspaces.*1, 3/);
  }, 30_000);
});
