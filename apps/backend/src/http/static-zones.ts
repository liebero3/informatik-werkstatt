import { existsSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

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

type ZoneHtmlFile = "ide.html" | "control.html" | "embed.html" | "sandbox.html";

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
  const segments = decoded.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Registers Zone-aware static HTML entry points and immutable `/assets/*` serving
 * with strict hidden-sourcemap (`*.map` -> 404) and path-traversal protection.
 */
export function registerStaticZoneRoutes(
  app: FastifyInstance,
  staticWebDir: string,
): void {
  const rootDir = realpathSync(staticWebDir);
  const assetsDirCandidate = path.join(rootDir, "assets");
  const realAssetsRoot = existsSync(assetsDirCandidate)
    ? realpathSync(assetsDirCandidate)
    : assetsDirCandidate;

  const sendHtmlEntry = async (
    reply: FastifyReply,
    filename: ZoneHtmlFile,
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

  // Multi-zone root entry point: Zone 1 -> ide.html, Zone 3 -> embed.html, Zone 4 -> sandbox.html.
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

  // Zone 1 (IDE): /app and /app/*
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

  // Zone 2 (Control — frame-ancestors 'none'): /cockpit, /cockpit/*, /beamer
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

  // Zone 3 (Embed — 0 cookies): /e and /e/*
  for (const url of ["/e", "/e/*"] as const) {
    app.get(
      url,
      {
        config: {
          policy: {
            zones: ["embed"],
            auth: "public",
          },
        },
      },
      async (_request, reply) => sendHtmlEntry(reply, "embed.html"),
    );
  }

  // Zone 3 (Embed — 0 cookies): /loader.js (<oide-embed> Web Component)
  app.get(
    "/loader.js",
    {
      config: {
        policy: {
          zones: ["embed"],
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

  // Zone 4 (Sandbox — 0 cookies): /sandbox
  app.get(
    "/sandbox",
    {
      config: {
        policy: {
          zones: ["sandbox"],
          auth: "public",
        },
      },
    },
    async (_request, reply) => sendHtmlEntry(reply, "sandbox.html"),
  );

  // Shared hashed static assets across all 4 zones (NEVER serves *.map!).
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
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }

      const decodedRel = decodeURIComponent(rawRel);
      const candidatePath = path.resolve(realAssetsRoot, decodedRel);
      if (!candidatePath.startsWith(`${realAssetsRoot}${path.sep}`)) {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }

      try {
        const resolvedRealPath = await realpath(candidatePath);
        if (
          !resolvedRealPath.startsWith(`${realAssetsRoot}${path.sep}`) ||
          resolvedRealPath.toLowerCase().endsWith(".map")
        ) {
          return reply.code(404).send({
            code: "not_found",
            message: "Not found",
          });
        }

        const fileStat = await stat(resolvedRealPath);
        if (!fileStat.isFile()) {
          return reply.code(404).send({
            code: "not_found",
            message: "Not found",
          });
        }

        const body = await readFile(resolvedRealPath);
        return reply
          .code(200)
          .header("Content-Type", contentTypeForAsset(resolvedRealPath))
          .header("Cache-Control", "public, max-age=31536000, immutable")
          .send(body);
      } catch {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }
    },
  );
}
