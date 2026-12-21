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
});
