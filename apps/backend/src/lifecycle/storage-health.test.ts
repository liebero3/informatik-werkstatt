import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { runMaintenance, startMaintenance } from "./maintenance.js";

const disk = vi.hoisted(() => ({ freeBytes: 0 }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  statfsSync: () => ({ bavail: disk.freeBytes / 4096, bsize: 4096 }),
}));

const HOUR_MS = 60 * 60 * 1000;
let dataDir: string;
let config: BackendConfig;
let backend: BackendApp;

beforeEach(() => {
  disk.freeBytes = 1024 ** 3;
  dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-health-"));
  config = loadConfigFromEnv({ OIDE_DATA_DIR: dataDir, OIDE_LOG_LEVEL: "silent" });
  backend = createApp(config);
});

afterEach(async () => {
  await backend.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function health(name: "ready" | "live") {
  const res = await backend.app.inject({ url: `/health/${name}`, headers: { host: "localhost" } });
  return { code: res.statusCode, body: res.json() };
}

it("reports a missing or old backup without calling the server unavailable", async () => {
  const outdated = { code: 200, body: { status: "ready", warnings: ["backup_outdated"] } };
  expect(await health("ready")).toEqual(outdated);

  const backup = path.join(dataDir, "backup", "onlineide.db");
  mkdirSync(path.dirname(backup));
  writeFileSync(backup, "");
  expect(await health("ready")).toEqual(outdated);

  writeFileSync(backup, "backup");
  expect(await health("ready")).toEqual({ code: 200, body: { status: "ready", warnings: [] } });

  const old = new Date(Date.now() - 37 * HOUR_MS);
  utimesSync(backup, old, old);
  expect(await health("ready")).toEqual(outdated);
});

it("is not ready on a full disk but stays alive, so that the container is not restarted", async () => {
  disk.freeBytes = 200 * 1024;
  expect(await health("ready")).toEqual({ code: 503, body: { status: "storage_full" } });
  expect((await health("live")).code).toBe(200);
});

it("logs an error about a full disk at the start and on every nightly run", async () => {
  const log = { info: vi.fn(), error: vi.fn() };
  const options = { ...backend, backupDir: config.backupDir, log };
  await runMaintenance(options);
  expect(log.error).not.toHaveBeenCalled();

  disk.freeBytes = 200 * 1024;
  await runMaintenance(options);
  expect(log.error).toHaveBeenCalledTimes(1);
  await startMaintenance(options).stop();
  expect(log.error).toHaveBeenCalledTimes(2);
  expect(log.error.mock.calls[1]?.[1]).toMatch(/disk is almost full/);
});
