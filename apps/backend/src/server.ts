import { pathToFileURL } from "node:url";
import { loadConfigFromEnv, type BackendConfig } from "./config.js";
import { createApp } from "./app.js";
import { assertSeparateBackupDir, startMaintenance } from "./lifecycle/maintenance.js";
import type { ShutdownReport } from "./lifecycle/shutdown-coordinator.js";

/** Starts the production server; the returned function shuts it down gracefully. */
export async function startServer(config: BackendConfig): Promise<() => Promise<void>> {
  assertSeparateBackupDir(config);
  const backend = createApp(config);
  const maintenance = startMaintenance({
    dbManager: backend.dbManager,
    casStore: backend.casStore,
    gitStore: backend.gitStore,
    backupDir: config.backupDir,
    log: backend.app.log,
  });

  const shutdown = async (): Promise<ShutdownReport> => {
    await maintenance.stop();
    return backend.shutdownCoordinator.shutdown();
  };

  const handleSignal = (signal: NodeJS.Signals) => {
    backend.app.log.info({ signal }, "Received shutdown signal; draining...");
    void shutdown().then(
      (report) => {
        process.exit(report.phases.every((phase) => phase.status === "ok") ? 0 : 1);
      },
      (err: unknown) => {
        backend.app.log.error({ err }, "Error during graceful shutdown");
        process.exit(1);
      },
    );
  };

  process.once("SIGTERM", handleSignal);
  process.once("SIGINT", handleSignal);

  await backend.app.listen({
    host: config.host,
    port: config.port,
  });
  backend.gradeOutboxWorker.scheduleImmediateDrain();
  return async () => {
    await shutdown();
  };
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await startServer(loadConfigFromEnv(process.env));
  } catch (err: unknown) {
    console.error("[backend] Fatal startup error:", err);
    process.exit(1);
  }
}
