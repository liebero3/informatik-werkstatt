import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import {
  ShutdownCoordinator,
  type ShutdownPhase,
} from "./shutdown-coordinator.js";

describe("ShutdownCoordinator", () => {
  const tempDirs: string[] = [];
  const managers: DatabaseManager[] = [];

  function createDb(): DatabaseManager {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-shutdown-test-"));
    tempDirs.push(dir);
    const dbManager = new DatabaseManager({
      dbPath: path.join(dir, "onlineide.db"),
    });
    dbManager.migrate();
    managers.push(dbManager);
    return dbManager;
  }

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

  it("executes all 5 phases in order and is idempotent on concurrent calls", async () => {
    const dbManager = createDb();
    const order: string[] = [];

    const coordinator = new ShutdownCoordinator({
      dbManager,
      onDrainStreams: async () => {
        order.push("sse_drain");
      },
      onDrainRequests: async () => {
        order.push("requests_and_jobs");
      },
      onFlushDirtyWorkspaces: async () => {
        order.push("flush_dirty_workspaces");
        expect(dbManager.isClosed()).toBe(false);
      },
    });

    expect(coordinator.isDraining()).toBe(false);

    const p1 = coordinator.shutdown();
    // Phase 1 flips isDraining() synchronously.
    expect(coordinator.isDraining()).toBe(true);
    const p2 = coordinator.shutdown();

    // Concurrent calls share the exact same promise.
    expect(p1).toBe(p2);

    const report = await p1;
    expect(order).toEqual([
      "sse_drain",
      "requests_and_jobs",
      "flush_dirty_workspaces",
    ]);
    expect(report.phases.map((p) => p.phase)).toEqual([
      "intake_freeze",
      "sse_drain",
      "requests_and_jobs",
      "flush_dirty_workspaces",
      "db_checkpoint_and_close",
    ]);
    expect(report.phases.every((p) => p.status === "ok")).toBe(true);
    expect(dbManager.isClosed()).toBe(true);
  });

  it("still executes Phase 5 DB checkpoint and close when earlier phases throw or time out", async () => {
    const dbManager = createDb();
    const recordedErrors: ShutdownPhase[] = [];

    const coordinator = new ShutdownCoordinator({
      dbManager,
      phaseTimeouts: {
        flushDirtyWorkspacesMs: 30,
      },
      onDrainStreams: () => {
        throw new Error("SSE drain failed");
      },
      onDrainRequests: async () => {
        // succeeds
      },
      onFlushDirtyWorkspaces: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
      onPhaseError: (phase) => {
        recordedErrors.push(phase);
      },
    });

    const report = await coordinator.shutdown();

    expect(recordedErrors).toEqual(["sse_drain", "flush_dirty_workspaces"]);
    expect(report.phases.find((p) => p.phase === "sse_drain")?.status).toBe(
      "error",
    );
    expect(
      report.phases.find((p) => p.phase === "requests_and_jobs")?.status,
    ).toBe("ok");
    expect(
      report.phases.find((p) => p.phase === "flush_dirty_workspaces")?.status,
    ).toBe("timeout");
    expect(
      report.phases.find((p) => p.phase === "db_checkpoint_and_close")?.status,
    ).toBe("ok");
    expect(dbManager.isClosed()).toBe(true);
  });
});
