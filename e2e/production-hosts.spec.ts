import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type FrameLocator, type Page } from "@playwright/test";

/**
 * Runs the real production server (`dist/server.js`, dev auth off) with one hostname per zone as in
 * `deploy/env.example`. The dev-preview server serves all zones from one host and hides mistakes in
 * cross-zone addresses and CSP rules.
 */
let server: ChildProcess | undefined;
let dataDir: string | undefined;
let port = 0;

const originOf = (name: string): string => `http://${name}.localhost:${port}`;

/** Stands in for the LMS: `/<host>` embeds the web workshop of that IDE host. */
const lmsServer = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(
    `<!doctype html><iframe id="ide" width="1200" height="700" src="${originOf(
      (req.url ?? "").slice(1),
    )}/app/werkstatt/web"></iframe>`,
  );
});
let lmsOrigin = "";

async function listenOnFreePort(target: Server): Promise<number> {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  return (target.address() as AddressInfo).port;
}

function isServerLive(): Promise<boolean> {
  return new Promise((resolve) => {
    http
      .get(
        { host: "127.0.0.1", port, path: "/health/live", headers: { Host: "ide.localhost" } },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      )
      .on("error", () => resolve(false));
  });
}

async function expectRunningPreview(root: Page | FrameLocator): Promise<void> {
  await expect(root.getByText("Sandbox bereit")).toBeVisible();
  await expect(
    root
      .frameLocator('iframe[title^="Web-Vorschau"]')
      .frameLocator('iframe[title="Vorschau"]')
      .locator("h1")
      .first(),
  ).toBeVisible();
}

// One server for all tests of this file.
test.describe.configure({ mode: "default" });

test.describe("Web preview on the production server with separate hostnames", () => {
  test.beforeAll(async () => {
    lmsOrigin = `http://lms.localhost:${await listenOnFreePort(lmsServer)}`;
    const portProbe = createServer();
    port = await listenOnFreePort(portProbe);
    await new Promise((resolve) => portProbe.close(resolve));
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-e2e-production-"));
    server = spawn(process.execPath, ["apps/backend/dist/server.js"], {
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        PATH: process.env["PATH"],
        NODE_ENV: "production",
        OIDE_HOST: "127.0.0.1",
        OIDE_PORT: String(port),
        OIDE_DATA_DIR: dataDir,
        OIDE_STATIC_WEB_DIR: path.resolve("apps/web/dist"),
        OIDE_LOG_LEVEL: "silent",
        OIDE_PSEUDONYM_SECRET: "e2e-production-hosts-pseudonym-secret",
        OIDE_IDE_HOST: "ide.localhost",
        OIDE_EMBED_HOST: "embed.localhost",
        OIDE_SANDBOX_HOST: "sandbox.localhost",
        OIDE_IDE_ORIGIN: originOf("ide"),
        OIDE_EMBED_ORIGIN: originOf("embed"),
        OIDE_SANDBOX_ORIGIN: originOf("sandbox"),
        OIDE_LMS_ORIGINS: lmsOrigin,
        OIDE_LEGACY_ALIAS_HOSTS: "legacy-ide.localhost",
      },
    });
    await expect.poll(isServerLive, { timeout: 20_000 }).toBe(true);
  });

  test.afterAll(async () => {
    lmsServer.close();
    if (server !== undefined && server.exitCode === null) {
      const exited = new Promise((resolve) => server?.once("exit", resolve));
      server.kill();
      await exited;
    }
    if (dataDir !== undefined) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  for (const host of ["ide", "legacy-ide"]) {
    test(`shows the preview on ${host}`, async ({ page }) => {
      await page.goto(`${originOf(host)}/app/werkstatt/web`);
      await expectRunningPreview(page);
      await expect(page.locator('iframe[title^="Web-Vorschau"]')).toHaveAttribute(
        "src",
        new RegExp(`^${originOf("sandbox")}/sandbox\\.html\\?`),
      );
    });

    test(`shows the preview when an LMS embeds ${host}`, async ({ page }) => {
      await page.goto(`${lmsOrigin}/${host}`);
      await expectRunningPreview(page.frameLocator("#ide"));
    });
  }
});
