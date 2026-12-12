import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const E2E_PORT = Number.parseInt(process.env["OIDE_E2E_PORT"] ?? "15580", 10);
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
const E2E_DATA_DIR =
  process.env["OIDE_PREVIEW_DATA_DIR"] ??
  path.join(os.tmpdir(), `oide-playwright-e2e-${E2E_PORT}`);

export default defineConfig({
  testDir: "./e2e",
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  workers: process.env["CI"] ? 2 : undefined,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(process.env["OIDE_CHROMIUM_EXECUTABLE_PATH"]
          ? {
              launchOptions: {
                executablePath: process.env["OIDE_CHROMIUM_EXECUTABLE_PATH"],
              },
            }
          : {}),
      },
    },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
    },
  ],
  webServer: {
    command: "node apps/backend/dist/dev/preview-server.js",
    url: `${BASE_URL}/health/live`,
    reuseExistingServer: !process.env["CI"],
    timeout: 30_000,
    env: {
      ...process.env,
      OIDE_DEV_AUTH: "1",
      OIDE_PREVIEW_HOST: "127.0.0.1",
      OIDE_PREVIEW_PORT: String(E2E_PORT),
      OIDE_PREVIEW_DATA_DIR: E2E_DATA_DIR,
      OIDE_STATIC_WEB_DIR: path.resolve("apps/web/dist"),
      OIDE_LOG_LEVEL: "silent",
    },
  },
});
