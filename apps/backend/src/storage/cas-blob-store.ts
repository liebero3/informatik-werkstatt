import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import * as zlib from "node:zlib";
import type { DatabaseManager } from "../db/database-manager.js";

export type CasCompression = "none" | "gzip" | "zstd";

export interface CasBlobRecord {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly uncompressedBytes: number;
  readonly mimeType: string;
  readonly compression: CasCompression;
  readonly createdAt: string;
  readonly lastVerifiedAt: string | null;
  readonly gcEligibleAt: string | null;
}

export interface CasPutOptions {
  readonly mimeType: string;
  readonly compression?: CasCompression;
}

export interface CasGetResult {
  readonly data: Buffer;
  readonly metadata: CasBlobRecord;
}

export interface CasMarkOptions {
  readonly now?: Date;
  readonly graceDays?: number;
}

export interface CasMarkResult {
  readonly markedCount: number;
  readonly unmarkedCount: number;
}

export interface CasSweepOptions {
  readonly now?: Date;
  readonly limit?: number;
}

export interface CasSweepResult {
  readonly sweptCount: number;
  readonly sweptSha256s: readonly string[];
}

export class CasIntegrityError extends Error {
  readonly sha256: string;

  constructor(sha256: string, message: string) {
    super(message);
    this.name = "CasIntegrityError";
    this.sha256 = sha256;
  }
}

export class CasBlobNotFoundError extends Error {
  readonly sha256: string;

  constructor(sha256: string, message?: string) {
    super(message ?? `CAS blob not found: ${sha256}`);
    this.name = "CasBlobNotFoundError";
    this.sha256 = sha256;
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMPRESSION_MIN_BYTES = 4096;
const DEFAULT_GC_GRACE_DAYS = 7;

const ALREADY_COMPRESSED_MIME_PREFIXES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "audio/mpeg",
  "audio/ogg",
  "audio/mp4",
  "video/",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/zstd",
  "application/wasm",
  "application/pdf",
  "font/woff",
  "font/woff2",
] as const;

const REFERENCED_BLOB_SUBQUERY = `
  SELECT bundle_blob_sha256 AS sha256 FROM template_revisions
  UNION
  SELECT blob_sha256 AS sha256 FROM workspace_artifacts
  UNION
  SELECT blob_sha256 AS sha256 FROM exam_exports
  UNION
  SELECT output_blob_sha256 AS sha256 FROM verification_runs WHERE output_blob_sha256 IS NOT NULL
  UNION
  SELECT bundle_blob_sha256 AS sha256 FROM bug_reports
  UNION
  SELECT minimized_blob_sha256 AS sha256 FROM bug_clusters WHERE minimized_blob_sha256 IS NOT NULL
`;

interface BlobRow {
  sha256: string;
  size_bytes: number;
  uncompressed_bytes: number;
  mime_type: string;
  compression: CasCompression;
  created_at: string;
  last_verified_at: string | null;
  gc_eligible_at: string | null;
}

function mapBlobRow(row: BlobRow): CasBlobRecord {
  return {
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    uncompressedBytes: row.uncompressed_bytes,
    mimeType: row.mime_type,
    compression: row.compression,
    createdAt: row.created_at,
    lastVerifiedAt: row.last_verified_at,
    gcEligibleAt: row.gc_eligible_at,
  };
}

function hasZstdSupport(): boolean {
  return (
    typeof zlib.zstdCompressSync === "function" &&
    typeof zlib.zstdDecompressSync === "function"
  );
}

function isCompressibleMime(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return !ALREADY_COMPRESSED_MIME_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

function resolveAutoCompression(
  uncompressedBytes: number,
  mimeType: string,
): CasCompression {
  if (
    uncompressedBytes <= COMPRESSION_MIN_BYTES ||
    !isCompressibleMime(mimeType)
  ) {
    return "none";
  }
  return hasZstdSupport() ? "zstd" : "gzip";
}

function compressPayload(
  payload: Buffer,
  compression: CasCompression,
): { readonly encoded: Buffer; readonly actualCompression: CasCompression } {
  if (compression === "none") {
    return { encoded: payload, actualCompression: "none" };
  }
  if (compression === "zstd") {
    if (hasZstdSupport()) {
      return {
        encoded: Buffer.from(zlib.zstdCompressSync(payload)),
        actualCompression: "zstd",
      };
    }
    return {
      encoded: Buffer.from(zlib.gzipSync(payload)),
      actualCompression: "gzip",
    };
  }
  return {
    encoded: Buffer.from(zlib.gzipSync(payload)),
    actualCompression: "gzip",
  };
}

function decompressPayload(
  encoded: Buffer,
  compression: CasCompression,
  sha256: string,
): Buffer {
  try {
    if (compression === "none") {
      return encoded;
    }
    if (compression === "zstd") {
      if (!hasZstdSupport()) {
        throw new Error("Node runtime lacks zstdDecompressSync");
      }
      return Buffer.from(zlib.zstdDecompressSync(encoded));
    }
    return Buffer.from(zlib.gunzipSync(encoded));
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CasIntegrityError(
      sha256,
      `Failed to decompress CAS blob ${sha256} (${compression}): ${detail}`,
    );
  }
}

function computeSha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function assertValidSha256(sha256: string): void {
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`Invalid SHA-256 digest: '${sha256}'`);
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Content-Addressed BLOB Store backed by `<dataDir>/blobs/sha256/<aa>/<bb>/<sha256>`
 * and indexed in SQLite's `blobs` table.
 *
 * All disk I/O and hashing occur outside `DatabaseManager.writeTx()`.
 */
export class CasBlobStore {
  readonly blobsRootDir: string;
  private readonly dbManager: DatabaseManager;
  private readonly blobLocks = new Map<string, Promise<void>>();

  constructor(options: {
    readonly dataDir: string;
    readonly dbManager: DatabaseManager;
  }) {
    this.blobsRootDir = path.join(path.resolve(options.dataDir), "blobs", "sha256");
    this.dbManager = options.dbManager;
  }

  private async withBlobLock<T>(
    sha256: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.blobLocks.get(sha256) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.blobLocks.set(sha256, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.blobLocks.get(sha256) === tail) {
        this.blobLocks.delete(sha256);
      }
    }
  }

  getBlobPath(sha256: string): string {
    assertValidSha256(sha256);
    const aa = sha256.slice(0, 2);
    const bb = sha256.slice(2, 4);
    return path.join(this.blobsRootDir, aa, bb, sha256);
  }

  /**
   * Stores a canonical uncompressed payload in the CAS store and registers its
   * metadata in `blobs`. Skips rewriting if an intact copy already exists.
   */
  async put(
    payload: Uint8Array | Buffer,
    options: CasPutOptions,
  ): Promise<CasBlobRecord> {
    const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const sha256 = computeSha256(buffer);
    const uncompressedBytes = buffer.byteLength;
    const targetPath = this.getBlobPath(sha256);

    return this.withBlobLock(sha256, async () => {
      const existingRow = this.dbManager.read((db) => {
        return db
          .prepare("SELECT * FROM blobs WHERE sha256 = ?")
          .get(sha256) as unknown as BlobRow | undefined;
      });

      const requestedCompression =
        options.compression ??
        resolveAutoCompression(uncompressedBytes, options.mimeType);

      let needsDiskWrite = true;
      let finalCompression: CasCompression = requestedCompression;
      let finalSizeBytes = uncompressedBytes;

      // Check if an intact blob already exists on disk.
      const existingCompression: CasCompression =
        existingRow?.compression ?? requestedCompression;
      try {
        const diskBytes = await readFile(targetPath);
        const decoded = decompressPayload(diskBytes, existingCompression, sha256);
        if (computeSha256(decoded) === sha256) {
          needsDiskWrite = false;
          finalCompression = existingCompression;
          finalSizeBytes = diskBytes.byteLength;
        }
      } catch {
        // Missing or corrupted file -> rewrite atomically below.
        needsDiskWrite = true;
      }

      if (needsDiskWrite) {
        const { encoded, actualCompression } = compressPayload(
          buffer,
          existingRow?.compression ?? requestedCompression,
        );
        finalCompression = actualCompression;
        finalSizeBytes = encoded.byteLength;

        const parentDir = path.dirname(targetPath);
        await mkdir(parentDir, { recursive: true });

        const tmpPath = `${targetPath}.tmp.${randomBytes(8).toString("hex")}`;
        try {
          const fh = await open(tmpPath, "wx", 0o600);
          try {
            await fh.writeFile(encoded);
            await fh.sync();
          } finally {
            await fh.close();
          }
          await rename(tmpPath, targetPath);
        } catch (err: unknown) {
          await rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
      }

      // Register metadata inside writeTx (zero disk I/O inside transaction).
      const nowIso = new Date().toISOString();
      const storedRow = this.dbManager.writeTx((db) => {
        db.prepare(
          `INSERT OR IGNORE INTO blobs (
             sha256, size_bytes, uncompressed_bytes, mime_type, compression, last_verified_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          sha256,
          finalSizeBytes,
          uncompressedBytes,
          options.mimeType,
          finalCompression,
          nowIso,
        );

        // Cancel pending GC eligibility if the blob is being stored again.
        db.prepare(
          `UPDATE blobs
              SET gc_eligible_at = NULL,
                  last_verified_at = ?
            WHERE sha256 = ? AND gc_eligible_at IS NOT NULL`,
        ).run(nowIso, sha256);

        return db
          .prepare("SELECT * FROM blobs WHERE sha256 = ?")
          .get(sha256) as unknown as BlobRow;
      }, "cas:put");

      return mapBlobRow(storedRow);
    });
  }

  /**
   * Reads, decompresses, and SHA-256 verifies a blob from the CAS store.
   * Throws `CasBlobNotFoundError` if missing or `CasIntegrityError` on corruption.
   */
  async get(sha256: string): Promise<CasGetResult> {
    assertValidSha256(sha256);

    const row = this.dbManager.read((db) => {
      return db
        .prepare("SELECT * FROM blobs WHERE sha256 = ?")
        .get(sha256) as unknown as BlobRow | undefined;
    });

    if (row === undefined) {
      throw new CasBlobNotFoundError(sha256);
    }

    const targetPath = this.getBlobPath(sha256);
    let encoded: Buffer;
    try {
      encoded = await readFile(targetPath);
    } catch (err: unknown) {
      if (isEnoent(err)) {
        throw new CasBlobNotFoundError(
          sha256,
          `CAS blob file missing on disk for ${sha256}`,
        );
      }
      throw err;
    }

    const data = decompressPayload(encoded, row.compression, sha256);
    const actualSha256 = computeSha256(data);
    if (actualSha256 !== sha256) {
      throw new CasIntegrityError(
        sha256,
        `CAS blob integrity mismatch for ${sha256}: actual SHA-256 is ${actualSha256}`,
      );
    }

    return {
      data,
      metadata: mapBlobRow(row),
    };
  }

  /**
   * Checks whether a blob metadata row exists in `blobs`.
   */
  has(sha256: string): boolean {
    if (!SHA256_RE.test(sha256)) {
      return false;
    }
    const row = this.dbManager.read((db) => {
      return db
        .prepare("SELECT 1 AS found FROM blobs WHERE sha256 = ?")
        .get(sha256) as { found: number } | undefined;
    });
    return row !== undefined;
  }

  /**
   * Phase 1 of 2-phase Mark-and-Sweep GC:
   * - Clears `gc_eligible_at` on any blob that is currently referenced by any
   *   of the 6 canonical reference columns.
   * - Sets `gc_eligible_at = now + graceDays` on any unreferenced blob that is
   *   not yet marked.
   */
  markUnreferencedBlobs(options?: CasMarkOptions): CasMarkResult {
    const now = options?.now ?? new Date();
    const graceDays = options?.graceDays ?? DEFAULT_GC_GRACE_DAYS;
    if (graceDays < 0) {
      throw new Error(`graceDays must be >= 0, got ${graceDays}`);
    }

    const eligibleAtIso = new Date(
      now.getTime() + graceDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    return this.dbManager.writeTx((db) => {
      const unmarkResult = db
        .prepare(
          `UPDATE blobs
              SET gc_eligible_at = NULL
            WHERE gc_eligible_at IS NOT NULL
              AND sha256 IN (${REFERENCED_BLOB_SUBQUERY})`,
        )
        .run();

      const markResult = db
        .prepare(
          `UPDATE blobs
              SET gc_eligible_at = ?
            WHERE gc_eligible_at IS NULL
              AND sha256 NOT IN (${REFERENCED_BLOB_SUBQUERY})`,
        )
        .run(eligibleAtIso);

      return {
        markedCount: Number(markResult.changes),
        unmarkedCount: Number(unmarkResult.changes),
      };
    }, "cas:gc:mark");
  }

  /**
   * Phase 2 of 2-phase Mark-and-Sweep GC:
   * Re-verifies inside `writeTx` that each candidate with `gc_eligible_at <= now`
   * is STILL unreferenced across all 6 reference columns, deletes the DB rows,
   * and then unlinks the files on disk outside the transaction.
   */
  async sweepEligibleBlobs(options?: CasSweepOptions): Promise<CasSweepResult> {
    const nowIso = (options?.now ?? new Date()).toISOString();
    const limit = options?.limit ?? 1000;
    if (limit <= 0) {
      return { sweptCount: 0, sweptSha256s: [] };
    }

    const candidates = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT sha256
             FROM blobs
            WHERE gc_eligible_at IS NOT NULL
              AND gc_eligible_at <= ?
              AND sha256 NOT IN (${REFERENCED_BLOB_SUBQUERY})
            ORDER BY gc_eligible_at ASC
            LIMIT ?`,
        )
        .all(nowIso, limit) as Array<{ sha256: string }>;
    });

    const sweptSha256s: string[] = [];

    for (const row of candidates) {
      const sha256 = row.sha256;
      await this.withBlobLock(sha256, async () => {
        // Re-verify inside writeTx that the blob is STILL eligible and unreferenced.
        const deleted = this.dbManager.writeTx((db) => {
          const res = db
            .prepare(
              `DELETE FROM blobs
                WHERE sha256 = ?
                  AND gc_eligible_at IS NOT NULL
                  AND gc_eligible_at <= ?
                  AND sha256 NOT IN (${REFERENCED_BLOB_SUBQUERY})`,
            )
            .run(sha256, nowIso);
          return Number(res.changes) > 0;
        }, "cas:gc:sweep");

        if (deleted) {
          // Unlink file outside writeTx while still holding the per-sha256 lock.
          await rm(this.getBlobPath(sha256), { force: true });
          sweptSha256s.push(sha256);
        }
      });
    }

    return {
      sweptCount: sweptSha256s.length,
      sweptSha256s,
    };
  }
}
