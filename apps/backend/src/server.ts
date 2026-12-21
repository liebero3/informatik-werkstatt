import { pathToFileURL } from "node:url";
import { loadConfigFromEnv } from "./config.js";
import { createApp } from "./app.js";
import { resolveBackupDir, startMaintenance } from "./lifecycle/maintenance.js";

export async function startServer(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const backend = createApp(config);
  const maintenance = startMaintenance({
    dbManager: backend.dbManager,
    casStore: backend.casStore,
    backupDir: resolveBackupDir(config.dataDir, config.backupDir),
    log: backend.app.log,
  });

  const handleSignal = (signal: NodeJS.Signals) => {
    backend.app.log.info({ signal }, "Received shutdown signal; draining...");
    void maintenance.stop().then(() => backend.close()).then(
      () => {
        process.exit(0);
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
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void startServer().catch((err: unknown) => {
    console.error("[backend] Fatal startup error:", err);
    process.exit(1);
  });
}
