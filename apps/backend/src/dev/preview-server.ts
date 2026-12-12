import { existsSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { BackendConfig } from "../config.js";
import { createApp, type BackendApp } from "../app.js";
import {
  DEV_PREVIEW_ACCOUNTS,
  seedDevPreviewDatabase,
  type DevSeedSummary,
} from "./seed-demo.js";

const DEFAULT_PREVIEW_HOST = "127.0.0.1";
const DEFAULT_PREVIEW_PORT = 5580;

const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

type PreviewHtmlFile = "ide.html" | "control.html" | "embed.html" | "sandbox.html";

export interface DevPreviewBuildResult {
  readonly config: BackendConfig;
  readonly publicOrigin: string;
  readonly staticWebDir: string;
}

export interface DevPreviewServerInstance {
  readonly backend: BackendApp;
  readonly seedSummary: DevSeedSummary;
  readonly publicOrigin: string;
  readonly staticWebDir: string;
}

/**
 * Hard fail-closed production safety guard for the Dev-Preview server.
 * Refuses to run when `NODE_ENV === "production"` OR `OIDE_DEV_AUTH !== "1"`.
 */
export function assertDevPreviewAllowed(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (env["NODE_ENV"] === "production") {
    throw new Error(
      "SECURITY_GUARD: Dev-Preview server refuses to start when NODE_ENV === 'production'.",
    );
  }
  if (env["OIDE_DEV_AUTH"] !== "1") {
    throw new Error(
      "SECURITY_GUARD: Dev-Preview server requires OIDE_DEV_AUTH=1 (fail-closed).",
    );
  }
}

function parsePreviewPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_PREVIEW_PORT;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid OIDE_PREVIEW_PORT value: '${raw}'`);
  }
  return parsed;
}

function defaultStaticWebDir(): string {
  return path.resolve(fileURLToPath(new URL("../../../web/dist", import.meta.url)));
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function contentTypeForAsset(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function isSafeRelativeAssetPath(rawRel: string): boolean {
  if (rawRel.length === 0 || rawRel.includes("\0") || rawRel.includes("\\")) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRel);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return false;
  }
  if (decoded.toLowerCase().endsWith(".map")) {
    return false;
  }
  for (const segment of decoded.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Builds a single-host Dev-Preview `BackendConfig` that works seamlessly on
 * `127.0.0.1` or a Tailscale IP (via `OIDE_PUBLIC_ORIGIN`).
 *
 * Notice that `embedHost` and `sandboxHost` are kept distinct from `ideHost`
 * so `ZoneFirewall`'s hostname check never hijacks `ideHost` into `"embed"`.
 * Instead, single-host preview static routes are registered via
 * `registerPreviewStaticRoutes` on `overrides.registerExtraRoutes`.
 */
export function buildDevPreviewConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DevPreviewBuildResult {
  assertDevPreviewAllowed(env);

  const host = env["OIDE_PREVIEW_HOST"]?.trim() || DEFAULT_PREVIEW_HOST;
  const port = parsePreviewPort(env["OIDE_PREVIEW_PORT"]);
  const dataDir = path.resolve(
    env["OIDE_PREVIEW_DATA_DIR"]?.trim() ||
      path.join(os.tmpdir(), "oide-dev-preview"),
  );
  const staticWebDir = path.resolve(
    env["OIDE_STATIC_WEB_DIR"]?.trim() || defaultStaticWebDir(),
  );

  const rawPublicOrigin = env["OIDE_PUBLIC_ORIGIN"]?.trim();
  let publicOrigin: string;
  let ideHost: string;

  if (rawPublicOrigin !== undefined && rawPublicOrigin.length > 0) {
    const parsed = new URL(rawPublicOrigin);
    publicOrigin = parsed.origin;
    ideHost = normalizeHostname(parsed.hostname);
  } else {
    const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const hostForUrl = displayHost.includes(":") ? `[${displayHost}]` : displayHost;
    publicOrigin = `http://${hostForUrl}:${port}`;
    ideHost = normalizeHostname(displayHost);
  }

  const aliasHostSet = new Set<string>([
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    ideHost,
  ]);
  if (host !== "0.0.0.0" && host !== "::") {
    aliasHostSet.add(normalizeHostname(host));
  }
  aliasHostSet.delete(ideHost);

  const config: BackendConfig = {
    dataDir,
    port,
    host,
    ideHost,
    embedHost: "embed.preview.invalid",
    sandboxHost: "sandbox.preview.invalid",
    ideOrigin: publicOrigin,
    embedOrigin: publicOrigin,
    lmsOrigins: [publicOrigin],
    embedAncestors: ["'self'", publicOrigin],
    enabledDocks: ["standalone", "lti13", "lti11", "embed", "agent"],
    legacyAliasHosts: [...aliasHostSet],
    appBuildSha: env["OIDE_APP_BUILD_SHA"]?.trim() || "dev-preview",
    pseudonymSecret: "dev-preview-only-pseudonym-secret",
    agentTokenMasterKey: "dev-preview-only-agent-token-master-key",
    devAuthEnabled: true,
    sseHeartbeatIntervalMs: 15_000,
    logLevel:
      env["OIDE_LOG_LEVEL"] === "silent"
        ? "silent"
        : env["OIDE_LOG_LEVEL"] === "debug"
          ? "debug"
          : "info",
  };

  return { config, publicOrigin, staticWebDir };
}

/**
 * Registers single-host Dev-Preview static routes for all 4 zones
 * (`/`, `/app`, `/cockpit`, `/beamer`, `/e/*`, `/loader.js`, `/sandbox`, `/sandbox.html`, `/assets/*`)
 * so a single Tailscale host+port serves every workbench surface cleanly.
 */
export function registerPreviewStaticRoutes(
  app: FastifyInstance,
  staticWebDir: string,
): void {
  if (!existsSync(staticWebDir)) {
    return;
  }
  const rootDir = realpathSync(staticWebDir);
  const assetsDirCandidate = path.join(rootDir, "assets");
  const realAssetsRoot = existsSync(assetsDirCandidate)
    ? realpathSync(assetsDirCandidate)
    : assetsDirCandidate;

  const sendHtmlEntry = async (
    reply: FastifyReply,
    filename: PreviewHtmlFile,
  ): Promise<FastifyReply> => {
    const filePath = path.join(rootDir, filename);
    try {
      const content = await readFile(filePath, "utf8");
      return reply
        .code(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-cache")
        .send(content);
    } catch {
      return reply.code(404).send({
        code: "not_found",
        message: "Not found",
      });
    }
  };

  app.get(
    "/",
    {
      config: {
        policy: {
          zones: ["ide", "embed", "sandbox"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      if (request.zone === "embed") {
        return sendHtmlEntry(reply, "embed.html");
      }
      if (request.zone === "sandbox") {
        return sendHtmlEntry(reply, "sandbox.html");
      }
      return sendHtmlEntry(reply, "ide.html");
    },
  );

  for (const url of ["/app", "/app/*"] as const) {
    app.get(
      url,
      {
        config: {
          policy: {
            zones: ["ide"],
            auth: "public",
          },
        },
      },
      async (_request, reply) => sendHtmlEntry(reply, "ide.html"),
    );
  }

  for (const url of ["/cockpit", "/cockpit/*", "/beamer"] as const) {
    app.get(
      url,
      {
        config: {
          policy: {
            zones: ["control"],
            auth: "public",
          },
        },
      },
      async (_request, reply) => sendHtmlEntry(reply, "control.html"),
    );
  }

  for (const url of ["/e", "/e/*"] as const) {
    app.get(
      url,
      {
        config: {
          policy: {
            zones: ["ide", "embed"],
            auth: "public",
          },
        },
      },
      async (_request, reply) => sendHtmlEntry(reply, "embed.html"),
    );
  }

  app.get(
    "/loader.js",
    {
      config: {
        policy: {
          zones: ["ide", "embed"],
          auth: "public",
        },
      },
    },
    async (_request, reply) => {
      const filePath = path.join(rootDir, "loader.js");
      try {
        const body = await readFile(filePath);
        return reply
          .code(200)
          .header("Content-Type", "application/javascript; charset=utf-8")
          .header("Cache-Control", "public, max-age=300")
          .send(body);
      } catch {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }
    },
  );

  for (const url of ["/sandbox", "/sandbox.html"] as const) {
    app.get(
      url,
      {
        config: {
          policy: {
            zones: ["ide", "sandbox"],
            auth: "public",
          },
        },
      },
      async (_request, reply) => sendHtmlEntry(reply, "sandbox.html"),
    );
  }

  app.get(
    "/assets/*",
    {
      config: {
        policy: {
          zones: ["ide", "control", "embed", "sandbox"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { "*": string };
      const rawRel = params["*"] ?? "";
      if (!isSafeRelativeAssetPath(rawRel)) {
        return reply.code(404).send({ code: "not_found", message: "Not found" });
      }
      const decodedRel = decodeURIComponent(rawRel);
      const candidatePath = path.resolve(realAssetsRoot, decodedRel);
      if (!candidatePath.startsWith(`${realAssetsRoot}${path.sep}`)) {
        return reply.code(404).send({ code: "not_found", message: "Not found" });
      }
      try {
        const resolvedRealPath = await realpath(candidatePath);
        if (
          !resolvedRealPath.startsWith(`${realAssetsRoot}${path.sep}`) ||
          resolvedRealPath.toLowerCase().endsWith(".map")
        ) {
          return reply.code(404).send({ code: "not_found", message: "Not found" });
        }
        const fileStat = await stat(resolvedRealPath);
        if (!fileStat.isFile()) {
          return reply.code(404).send({ code: "not_found", message: "Not found" });
        }
        const body = await readFile(resolvedRealPath);
        return reply
          .code(200)
          .header("Content-Type", contentTypeForAsset(resolvedRealPath))
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(body);
      } catch {
        return reply.code(404).send({ code: "not_found", message: "Not found" });
      }
    },
  );
}

/**
 * Constructs a fully seeded Dev-Preview Fastify server without binding to a socket.
 */
export async function createDevPreviewServer(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DevPreviewServerInstance> {
  const { config, publicOrigin, staticWebDir } = buildDevPreviewConfig(env);

  const backend = createApp(config, {
    registerExtraRoutes: (app) => {
      registerPreviewStaticRoutes(app, staticWebDir);
    },
  });

  const seedSummary = await seedDevPreviewDatabase(
    backend.dbManager,
    backend.casStore,
    { allowDevSeed: true },
  );

  return {
    backend,
    seedSummary,
    publicOrigin,
    staticWebDir,
  };
}

function formatStartupBanner(instance: DevPreviewServerInstance): string {
  const { publicOrigin, backend, seedSummary, staticWebDir } = instance;
  const staticHint = existsSync(staticWebDir)
    ? staticWebDir
    : `${staticWebDir} (not built yet — run 'pnpm --filter @oide/web build')`;
  const accountsLines = DEV_PREVIEW_ACCOUNTS.map(
    (a) => `    - ${a.username} (${a.schoolRole}, "${a.displayName}")`,
  ).join("\n");

  return [
    "",
    "========================================================================",
    "  informatik-werkstatt — Local Dev-Preview Server (NOT FOR PRODUCTION)",
    "========================================================================",
    `  Data Dir   : ${backend.config.dataDir}`,
    `  Static Web : ${staticHint}`,
    `  Demo Exam  : "${seedSummary.exam.startCode}" (state: ${seedSummary.exam.state}, id: ${seedSummary.exam.id})`,
    "",
    "  Clickable Preview URLs:",
    `    IDE        : ${publicOrigin}/app`,
    `    Cockpit    : ${publicOrigin}/cockpit`,
    `    Beamer     : ${publicOrigin}/beamer`,
    `    SQL Embed  : ${publicOrigin}/e/sql`,
    `    Sandbox    : ${publicOrigin}/sandbox.html`,
    `    Health     : ${publicOrigin}/health/live`,
    "",
    "  Dev-Login Accounts (POST /api/v2/auth/dev-login):",
    accountsLines,
    "========================================================================",
    "",
  ].join("\n");
}

export async function startDevPreviewServer(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DevPreviewServerInstance> {
  const instance = await createDevPreviewServer(env);

  const handleSignal = (signal: NodeJS.Signals) => {
    instance.backend.app.log.info(
      { signal },
      "Received shutdown signal; closing dev-preview server...",
    );
    void instance.backend.close().then(
      () => {
        process.exit(0);
      },
      (err: unknown) => {
        instance.backend.app.log.error(
          { err },
          "Error during dev-preview graceful shutdown",
        );
        process.exit(1);
      },
    );
  };

  process.once("SIGTERM", handleSignal);
  process.once("SIGINT", handleSignal);

  await instance.backend.app.listen({
    host: instance.backend.config.host,
    port: instance.backend.config.port,
  });

  process.stdout.write(formatStartupBanner(instance));
  return instance;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void startDevPreviewServer(process.env).catch((err: unknown) => {
    console.error("[dev-preview] Startup refused or failed:", err);
    process.exit(1);
  });
}
