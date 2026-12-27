import { existsSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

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
export type SupportedAssetEncoding = "br" | "gzip";

function contentTypeForAsset(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function isForbiddenAssetFilename(nameOrPath: string): boolean {
  const lower = nameOrPath.toLowerCase();
  return (
    lower.endsWith(".map") ||
    lower.includes(".map.") ||
    lower.endsWith(".br") ||
    lower.endsWith(".gz")
  );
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
  if (isForbiddenAssetFilename(decoded)) {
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

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeSpaSubpath(rawRel: string): boolean {
  if (rawRel.length === 0) {
    return true;
  }
  if (CONTROL_CHAR_RE.test(rawRel) || rawRel.includes("\\")) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRel);
  } catch {
    return false;
  }
  if (CONTROL_CHAR_RE.test(decoded) || decoded.includes("\\")) {
    return false;
  }
  if (isForbiddenAssetFilename(decoded)) {
    return false;
  }
  for (const segment of decoded.split("/")) {
    if (segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Parses an HTTP `Accept-Encoding` header according to RFC 9110 q-values and
 * returns the preferred supported encodings ordered by descending quality with
 * tie-break priority `br > gzip > identity`.
 *
 * Explicitly rejected encodings (`q=0`, e.g. `br;q=0, *`) are excluded even
 * when a wildcard `*` is present.
 */
export function parseAcceptEncoding(
  header: string | readonly string[] | undefined,
): readonly SupportedAssetEncoding[] {
  if (header === undefined) {
    return [];
  }
  const raw = typeof header === "string" ? header : header.join(",");
  if (raw.trim().length === 0) {
    return [];
  }

  const explicitQ = new Map<string, number>();
  let wildcardQ: number | undefined;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const tokens = trimmed.split(";");
    const rawCoding = (tokens[0] ?? "").trim().toLowerCase();
    if (rawCoding.length === 0) {
      continue;
    }
    const coding = rawCoding === "x-gzip" ? "gzip" : rawCoding;

    let q = 1;
    let valid = true;
    for (const param of tokens.slice(1)) {
      const trimmedParam = param.trim();
      if (trimmedParam.length === 0) {
        continue;
      }
      const eqIdx = trimmedParam.indexOf("=");
      if (eqIdx < 0) {
        continue;
      }
      const key = trimmedParam.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") {
        continue;
      }
      const valStr = trimmedParam.slice(eqIdx + 1).trim();
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(valStr)) {
        valid = false;
        break;
      }
      q = Number.parseFloat(valStr);
    }

    if (!valid || Number.isNaN(q) || q < 0 || q > 1) {
      continue;
    }

    if (coding === "*") {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    } else if (coding === "br" || coding === "gzip") {
      const prev = explicitQ.get(coding);
      if (prev === undefined) {
        explicitQ.set(coding, q);
      } else if (q === 0 || prev === 0) {
        explicitQ.set(coding, 0);
      } else {
        explicitQ.set(coding, Math.max(prev, q));
      }
    }
  }

  const brQ = explicitQ.has("br") ? (explicitQ.get("br") ?? 0) : (wildcardQ ?? 0);
  const gzipQ = explicitQ.has("gzip")
    ? (explicitQ.get("gzip") ?? 0)
    : (wildcardQ ?? 0);

  const candidates: Array<{
    readonly encoding: SupportedAssetEncoding;
    readonly q: number;
    readonly rank: number;
  }> = [];
  if (brQ > 0) {
    candidates.push({ encoding: "br", q: brQ, rank: 0 });
  }
  if (gzipQ > 0) {
    candidates.push({ encoding: "gzip", q: gzipQ, rank: 1 });
  }

  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.rank - b.rank));
  return candidates.map((c) => c.encoding);
}

export interface SendPrecompressedFileOptions {
  readonly resolvedRealPath: string;
  readonly realAllowedRoot: string;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly corsPublic: boolean;
}

/**
 * Serves a verified static file with RFC 9110 `Accept-Encoding` negotiation
 * against precompressed `.br` / `.gz` sibling files, preserving the original
 * `Content-Type`, emitting `Vary: Accept-Encoding`, and enforcing `realpath`
 * containment for both the source file and any precompressed variant.
 */
export async function sendPrecompressedFile(
  request: FastifyRequest,
  reply: FastifyReply,
  options: SendPrecompressedFileOptions,
): Promise<FastifyReply> {
  const {
    resolvedRealPath,
    realAllowedRoot,
    contentType,
    cacheControl,
    corsPublic,
  } = options;
  const allowedPrefix = `${realAllowedRoot}${path.sep}`;

  if (
    !resolvedRealPath.startsWith(allowedPrefix) ||
    isForbiddenAssetFilename(resolvedRealPath)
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

  const applyCommonHeaders = (r: FastifyReply): FastifyReply => {
    r.header("Content-Type", contentType);
    r.header("Cache-Control", cacheControl);
    r.header("Vary", "Accept-Encoding");
    if (corsPublic) {
      // Public immutable assets and loader.js must be loadable from opaque-origin
      // `<iframe sandbox="allow-scripts">` (`Origin: null`) without credentials.
      r.header("Access-Control-Allow-Origin", "*");
      r.header("Cross-Origin-Resource-Policy", "cross-origin");
    }
    return r;
  };

  const preferredEncodings = parseAcceptEncoding(
    request.headers["accept-encoding"],
  );
  for (const encoding of preferredEncodings) {
    const ext = encoding === "br" ? ".br" : ".gz";
    const compressedCandidate = `${resolvedRealPath}${ext}`;
    try {
      const realCompressed = await realpath(compressedCandidate);
      if (!realCompressed.startsWith(allowedPrefix)) {
        continue;
      }
      const compressedStat = await stat(realCompressed);
      if (!compressedStat.isFile()) {
        continue;
      }
      const body = await readFile(realCompressed);
      applyCommonHeaders(reply);
      return reply.code(200).header("Content-Encoding", encoding).send(body);
    } catch {
      // Variant not present or unreadable; fall through to next encoding or identity.
    }
  }

  const body = await readFile(resolvedRealPath);
  applyCommonHeaders(reply);
  return reply.code(200).send(body);
}

interface StaticZoneOrigins {
  readonly sandboxOrigin?: string | undefined;
  readonly ideOrigin?: string | undefined;
}

/**
 * Registers Zone-aware static HTML entry points and immutable `/assets/*` serving
 * with strict hidden-sourcemap (`*.map` -> 404), precompression (`.br`/`.gz`),
 * opaque-origin CORS/CORP for public assets, and path-traversal protection.
 *
 * `sandboxOrigin` is written into `ide.html` as `<meta name="oide-sandbox-origin">`, where the
 * web workspace reads it (`resolveSandboxUrl` in `@oide/edu-modules`).
 * `ideOrigin` is the target of embed links into the IDE; empty means "same origin"
 * (single-host Dev-Preview).
 */
export function registerStaticZoneRoutes(
  app: FastifyInstance,
  staticWebDir: string,
  { sandboxOrigin, ideOrigin = "" }: StaticZoneOrigins = {},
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
      let content = await readFile(filePath, "utf8");
      if (filename === "ide.html" && sandboxOrigin !== undefined) {
        content = content.replace(
          "</head>",
          `<meta name="oide-sandbox-origin" content="${sandboxOrigin}" /></head>`,
        );
      }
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

  // Zone 1 (IDE): /app and /app/* SPA fallback with strict subpath validation.
  app.get(
    "/app",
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

  app.get(
    "/app/*",
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "public",
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { "*": string };
      const rawSubpath = params["*"] ?? "";
      const rawPathname = (request.raw.url ?? request.url).split(/[?#]/, 1)[0] ?? "";
      const rawUrlSubpath = rawPathname.startsWith("/app/")
        ? rawPathname.slice("/app/".length)
        : "";
      if (!isSafeSpaSubpath(rawSubpath) || !isSafeSpaSubpath(rawUrlSubpath)) {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }
      return sendHtmlEntry(reply, "ide.html");
    },
  );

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

  // Zone 3 -> Zone 1: embeds live on their own origin and link into the IDE through this redirect.
  for (const url of ["/e/werkbank", "/e/werkbank/:moduleKind"] as const) {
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
      async (request, reply) => {
        const { moduleKind = "" } = request.params as { moduleKind?: string };
        const subpath = /^[a-z]+$/.test(moduleKind) ? `/werkstatt/${moduleKind}` : "";
        return reply.redirect(`${ideOrigin}/app${subpath}`, 302);
      },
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
    async (request, reply) => {
      const candidatePath = path.join(rootDir, "loader.js");
      try {
        const resolvedRealPath = await realpath(candidatePath);
        return await sendPrecompressedFile(request, reply, {
          resolvedRealPath,
          realAllowedRoot: rootDir,
          contentType: "application/javascript; charset=utf-8",
          cacheControl: "public, max-age=300",
          corsPublic: true,
        });
      } catch {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }
    },
  );

  // Zone 4 (Sandbox — 0 cookies): /sandbox and /sandbox.html
  for (const url of ["/sandbox", "/sandbox.html"] as const) {
    app.get(
      url,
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
  }

  // Shared hashed static assets across all 4 zones (NEVER serves *.map, *.br, *.gz directly!).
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
        return await sendPrecompressedFile(request, reply, {
          resolvedRealPath,
          realAllowedRoot: realAssetsRoot,
          contentType: contentTypeForAsset(resolvedRealPath),
          cacheControl: "public, max-age=31536000, immutable",
          corsPublic: true,
        });
      } catch {
        return reply.code(404).send({
          code: "not_found",
          message: "Not found",
        });
      }
    },
  );
}
