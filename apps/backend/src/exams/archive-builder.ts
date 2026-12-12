import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { DatabaseManager } from "../db/database-manager.js";

const SECRET_NAME_EXAM_ED25519 = "exam_archive_ed25519_keypair";

// Fixed DOS date/time (2025-01-01 00:00:00) for deterministic ZIP generation.
const DETERMINISTIC_DOS_TIME = 0x0000;
const DETERMINISTIC_DOS_DATE = 0x5a21;
const ZIP_UTF8_FLAG = 0x0800;

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MiB zip-bomb hard cap

/**
 * Validates that a ZIP entry path is strictly relative, normalized, and free
 * of Zip-Slip traversal (`..`, leading `/`, backslashes, NUL bytes, empty segments).
 */
export function assertSafeZipEntryPath(entryPath: string): void {
  if (
    entryPath.length === 0 ||
    entryPath.startsWith("/") ||
    entryPath.endsWith("/") ||
    entryPath.includes("\\") ||
    entryPath.includes("\0") ||
    /^[A-Za-z]:/.test(entryPath)
  ) {
    throw new Error(`Unsafe ZIP entry path: '${entryPath}'`);
  }
  const segments = entryPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`Unsafe ZIP entry path segment '${seg}' in '${entryPath}'`);
    }
  }
}

// Precomputed IEEE 802.3 CRC-32 lookup table.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(record[k])}`,
  );
  return `{${pairs.join(",")}}`;
}

export interface ZipInputEntry {
  readonly name: string;
  readonly data: Buffer;
}

/**
 * Pure Node 26 deterministic standard ZIP builder (STORE / DEFLATE via node:zlib).
 * Zero external dependencies.
 */
export function buildDeterministicZip(entries: readonly ZipInputEntry[]): Buffer {
  const seenNames = new Set<string>();
  for (const entry of entries) {
    assertSafeZipEntryPath(entry.name);
    if (seenNames.has(entry.name)) {
      throw new Error(`Duplicate ZIP entry name: '${entry.name}'`);
    }
    seenNames.add(entry.name);
  }

  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")),
  );

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const uncompressed = entry.data;
    const crc = computeCrc32(uncompressed);

    let method = 0; // STORE
    let compressed: Buffer = uncompressed;
    if (uncompressed.byteLength > 0) {
      const deflated = deflateRawSync(uncompressed, { level: 6 });
      if (deflated.byteLength < uncompressed.byteLength) {
        method = 8; // DEFLATE
        compressed = deflated;
      }
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 10);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.byteLength, 18);
    localHeader.writeUInt32LE(uncompressed.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 12);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.byteLength, 20);
    centralHeader.writeUInt32LE(uncompressed.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + compressed.byteLength;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDirBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Pure Node 26 ZIP reader validating Central Directory, Local Headers, and CRC-32.
 */
export function readZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  if (zipBuffer.byteLength < 22) {
    throw new Error("ZIP buffer is too small");
  }

  // Locate End of Central Directory (EOCD) scanning backwards from the end.
  const minEocdOffset = Math.max(0, zipBuffer.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.byteLength - 22; i >= minEocdOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP: missing End of Central Directory signature");
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error("Invalid ZIP: central directory exceeds buffer bounds");
  }

  const entries = new Map<string, Buffer>();
  let cdPos = centralDirOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (cdPos + 46 > centralDirOffset + centralDirSize) {
      throw new Error("Invalid ZIP: truncated central directory entry");
    }
    if (zipBuffer.readUInt32LE(cdPos) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error("Invalid ZIP: bad central directory header signature");
    }

    const method = zipBuffer.readUInt16LE(cdPos + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cdPos + 16);
    const compressedSize = zipBuffer.readUInt32LE(cdPos + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cdPos + 24);
    const nameLen = zipBuffer.readUInt16LE(cdPos + 28);
    const extraLen = zipBuffer.readUInt16LE(cdPos + 30);
    const commentLen = zipBuffer.readUInt16LE(cdPos + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdPos + 42);

    const name = zipBuffer.subarray(cdPos + 46, cdPos + 46 + nameLen).toString("utf8");
    cdPos += 46 + nameLen + extraLen + commentLen;

    assertSafeZipEntryPath(name);
    if (entries.has(name)) {
      throw new Error(`Invalid ZIP: duplicate entry name '${name}'`);
    }

    if (localHeaderOffset + 30 > zipBuffer.byteLength) {
      throw new Error(`Invalid ZIP: local header out of bounds for '${name}'`);
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP: bad local file header signature for '${name}'`);
    }

    const localMethod = zipBuffer.readUInt16LE(localHeaderOffset + 8);
    const localCrc = zipBuffer.readUInt32LE(localHeaderOffset + 14);
    const localCompressedSize = zipBuffer.readUInt32LE(localHeaderOffset + 18);
    const localUncompressedSize = zipBuffer.readUInt32LE(localHeaderOffset + 22);
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);

    const localNameStart = localHeaderOffset + 30;
    const localNameEnd = localNameStart + localNameLen;
    if (localNameEnd > zipBuffer.byteLength) {
      throw new Error(`Invalid ZIP: local filename out of bounds for '${name}'`);
    }
    const localName = zipBuffer.subarray(localNameStart, localNameEnd).toString("utf8");
    if (localName !== name) {
      throw new Error(
        `Invalid ZIP: local header filename '${localName}' does not match central directory '${name}'`,
      );
    }
    if (
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new Error(
        `Invalid ZIP: local header metadata mismatch for '${name}'`,
      );
    }

    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(
        `Invalid ZIP: entry '${name}' exceeds maximum allowed uncompressed size (${MAX_ZIP_ENTRY_BYTES} bytes)`,
      );
    }

    const dataStart = localNameEnd + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.byteLength) {
      throw new Error(`Invalid ZIP: compressed data out of bounds for '${name}'`);
    }

    const compressedData = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressedData);
    } else if (method === 8) {
      data = Buffer.from(
        inflateRawSync(compressedData, {
          maxOutputLength: Math.min(uncompressedSize, MAX_ZIP_ENTRY_BYTES),
        }),
      );
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${name}'`);
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(`ZIP size mismatch for '${name}'`);
    }
    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for '${name}'`);
    }

    entries.set(name, data);
  }

  return entries;
}

export interface Ed25519Keypair {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

/**
 * Loads or generates the server-persisted Ed25519 signing keypair from `server_secrets`.
 */
export function ensureExamSigningKeypair(
  dbManager: DatabaseManager,
): Ed25519Keypair {
  const existing = dbManager.read((db) => {
    return db
      .prepare("SELECT value_enc FROM server_secrets WHERE name = ?")
      .get(SECRET_NAME_EXAM_ED25519) as { value_enc: string } | undefined;
  });

  if (existing !== undefined) {
    const parsed = JSON.parse(existing.value_enc) as Partial<Ed25519Keypair>;
    if (
      typeof parsed.publicKeyPem === "string" &&
      typeof parsed.privateKeyPem === "string"
    ) {
      return {
        publicKeyPem: parsed.publicKeyPem,
        privateKeyPem: parsed.privateKeyPem,
      };
    }
  }

  const generated = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const keypair: Ed25519Keypair = {
    publicKeyPem: generated.publicKey,
    privateKeyPem: generated.privateKey,
  };

  return dbManager.writeTx((db) => {
    const raced = db
      .prepare("SELECT value_enc FROM server_secrets WHERE name = ?")
      .get(SECRET_NAME_EXAM_ED25519) as { value_enc: string } | undefined;
    if (raced !== undefined) {
      const parsed = JSON.parse(raced.value_enc) as Ed25519Keypair;
      return parsed;
    }
    db.prepare(
      `INSERT INTO server_secrets (name, value_enc) VALUES (?, ?)`,
    ).run(SECRET_NAME_EXAM_ED25519, JSON.stringify(keypair));
    return keypair;
  }, "exams:ensure-ed25519-keypair");
}

export interface ExamArchiveAttemptInput {
  readonly attemptId: number;
  readonly userId: number;
  readonly username: string;
  readonly displayName: string;
  readonly state: string;
  readonly variant: string;
  readonly allowanceMinutes: number;
  readonly startedAt: string | null;
  readonly deadlineAt: string | null;
  readonly submittedAt: string | null;
  readonly frozenAt: string | null;
  readonly frozenCommitOid: string | null;
  readonly receiptSha256: string | null;
  readonly files: ReadonlyMap<string, Buffer>;
}

export interface ExamArchiveBuildInput {
  readonly examId: number;
  readonly courseId: number;
  readonly courseSlug: string;
  readonly title: string;
  readonly kind: string;
  readonly examMode: "test" | "klausur";
  readonly state: string;
  readonly durationMinutes: number;
  readonly exportedAt: string;
  readonly attempts: readonly ExamArchiveAttemptInput[];
  readonly keypair: Ed25519Keypair;
}

export interface ExamArchiveManifestFile {
  readonly zipPath: string;
  readonly workspacePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ExamArchiveManifestAttempt {
  readonly attemptId: number;
  readonly userId: number;
  readonly username: string;
  readonly displayName: string;
  readonly state: string;
  readonly variant: string;
  readonly allowanceMinutes: number;
  readonly startedAt: string | null;
  readonly deadlineAt: string | null;
  readonly submittedAt: string | null;
  readonly frozenAt: string | null;
  readonly frozenCommitOid: string | null;
  readonly receiptSha256: string | null;
  readonly files: readonly ExamArchiveManifestFile[];
}

export interface ExamArchiveManifest {
  readonly schemaVersion: 1;
  readonly examId: number;
  readonly courseId: number;
  readonly courseSlug: string;
  readonly title: string;
  readonly kind: string;
  readonly examMode: "test" | "klausur";
  readonly state: string;
  readonly durationMinutes: number;
  readonly exportedAt: string;
  readonly akteSha256: string;
  readonly attempts: readonly ExamArchiveManifestAttempt[];
}

export interface BuiltExamArchive {
  readonly zipBuffer: Buffer;
  readonly manifest: ExamArchiveManifest;
  readonly manifestJson: string;
  readonly manifestSha256: string;
  readonly signatureEd25519: string;
  readonly publicKeyPem: string;
  readonly attemptCount: number;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "user";
}

/**
 * Builds a deterministic, Ed25519-signed Klausur ZIP archive containing every
 * attempt's frozen files, `AKTE.txt`, canonical `MANIFEST.json`, `MANIFEST.sig`,
 * and `PUBLIC_KEY.pem`.
 */
export function buildExamArchive(input: ExamArchiveBuildInput): BuiltExamArchive {
  const sortedAttempts = [...input.attempts].sort(
    (a, b) => a.attemptId - b.attemptId,
  );

  const zipEntries: ZipInputEntry[] = [];
  const manifestAttempts: ExamArchiveManifestAttempt[] = [];
  const akteLines: string[] = [
    "OIDE KLAUSUR ARCHIVE RECORD (AKTE)",
    "==================================",
    `Exam ID:          ${input.examId}`,
    `Course:           ${input.courseSlug} (ID ${input.courseId})`,
    `Title:            ${input.title}`,
    `Module Kind:      ${input.kind}`,
    `Exam Mode:        ${input.examMode}`,
    `Exam State:       ${input.state}`,
    `Duration (min):   ${input.durationMinutes}`,
    `Exported At:      ${input.exportedAt}`,
    `Attempt Count:    ${sortedAttempts.length}`,
    "",
    "ATTEMPTS",
    "--------",
  ];

  for (const attempt of sortedAttempts) {
    const attemptDir = `attempts/attempt-${attempt.attemptId}-${sanitizeSegment(attempt.username)}`;
    const sortedPaths = [...attempt.files.keys()].sort((a, b) =>
      Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
    );

    const manifestFiles: ExamArchiveManifestFile[] = [];
    for (const relPath of sortedPaths) {
      assertSafeZipEntryPath(relPath);
      const fileBuf = attempt.files.get(relPath)!;
      const zipPath = `${attemptDir}/${relPath}`;
      assertSafeZipEntryPath(zipPath);
      const fileSha256 = sha256Hex(fileBuf);

      zipEntries.push({ name: zipPath, data: fileBuf });
      manifestFiles.push({
        zipPath,
        workspacePath: relPath,
        sha256: fileSha256,
        sizeBytes: fileBuf.byteLength,
      });
    }

    manifestAttempts.push({
      attemptId: attempt.attemptId,
      userId: attempt.userId,
      username: attempt.username,
      displayName: attempt.displayName,
      state: attempt.state,
      variant: attempt.variant,
      allowanceMinutes: attempt.allowanceMinutes,
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      submittedAt: attempt.submittedAt,
      frozenAt: attempt.frozenAt,
      frozenCommitOid: attempt.frozenCommitOid,
      receiptSha256: attempt.receiptSha256,
      files: manifestFiles,
    });

    akteLines.push(
      `Attempt #${attempt.attemptId} | user=${attempt.username} (${attempt.displayName}) | state=${attempt.state} | variant=${attempt.variant}`,
      `  Allowance:        +${attempt.allowanceMinutes} min`,
      `  Started At:       ${attempt.startedAt ?? "-"}`,
      `  Submitted At:     ${attempt.submittedAt ?? "-"}`,
      `  Frozen At:        ${attempt.frozenAt ?? "-"}`,
      `  Frozen Commit:    ${attempt.frozenCommitOid ?? "-"}`,
      `  Receipt SHA-256:  ${attempt.receiptSha256 ?? "-"}`,
      `  Files (${manifestFiles.length}):`,
      ...manifestFiles.map(
        (f) => `    - ${f.workspacePath} (${f.sizeBytes} B, sha256=${f.sha256})`,
      ),
      "",
    );
  }

  const akteBuf = Buffer.from(`${akteLines.join("\n")}\n`, "utf8");
  const akteSha256 = sha256Hex(akteBuf);
  zipEntries.push({ name: "AKTE.txt", data: akteBuf });

  const manifest: ExamArchiveManifest = {
    schemaVersion: 1,
    examId: input.examId,
    courseId: input.courseId,
    courseSlug: input.courseSlug,
    title: input.title,
    kind: input.kind,
    examMode: input.examMode,
    state: input.state,
    durationMinutes: input.durationMinutes,
    exportedAt: input.exportedAt,
    akteSha256,
    attempts: manifestAttempts,
  };

  const manifestJson = `${canonicalJsonStringify(manifest)}\n`;
  const manifestBuf = Buffer.from(manifestJson, "utf8");
  const manifestSha256 = sha256Hex(manifestBuf);

  const signatureBuf = cryptoSign(null, manifestBuf, input.keypair.privateKeyPem);
  const signatureEd25519 = signatureBuf.toString("base64");

  zipEntries.push(
    { name: "MANIFEST.json", data: manifestBuf },
    { name: "MANIFEST.sig", data: Buffer.from(`${signatureEd25519}\n`, "utf8") },
    { name: "PUBLIC_KEY.pem", data: Buffer.from(input.keypair.publicKeyPem, "utf8") },
  );

  const zipBuffer = buildDeterministicZip(zipEntries);

  return {
    zipBuffer,
    manifest,
    manifestJson,
    manifestSha256,
    signatureEd25519,
    publicKeyPem: input.keypair.publicKeyPem,
    attemptCount: sortedAttempts.length,
  };
}

export interface VerifyExamArchiveResult {
  readonly valid: boolean;
  readonly reason?: string;
  readonly manifest?: ExamArchiveManifest;
  readonly manifestSha256?: string;
  readonly signatureEd25519?: string;
}

/**
 * Pure verification helper for an Ed25519-signed Klausur ZIP archive.
 * Verifies ZIP integrity (CRC-32), Ed25519 signature over `MANIFEST.json`,
 * `AKTE.txt` hash, and every listed attempt file's SHA-256 and byte length.
 */
export function verifyExamArchive(
  zipBuffer: Buffer,
  publicKeyPem?: string,
): VerifyExamArchiveResult {
  let entries: Map<string, Buffer>;
  try {
    entries = readZipEntries(zipBuffer);
  } catch (err: unknown) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Failed to parse ZIP archive",
    };
  }

  const manifestBuf = entries.get("MANIFEST.json");
  const sigBuf = entries.get("MANIFEST.sig");
  const embeddedPubKeyBuf = entries.get("PUBLIC_KEY.pem");
  const akteBuf = entries.get("AKTE.txt");

  if (manifestBuf === undefined) {
    return { valid: false, reason: "Missing MANIFEST.json in archive" };
  }
  if (sigBuf === undefined) {
    return { valid: false, reason: "Missing MANIFEST.sig in archive" };
  }
  if (akteBuf === undefined) {
    return { valid: false, reason: "Missing AKTE.txt in archive" };
  }

  const effectivePublicKey =
    publicKeyPem ?? embeddedPubKeyBuf?.toString("utf8");
  if (effectivePublicKey === undefined || effectivePublicKey.trim().length === 0) {
    return { valid: false, reason: "Missing PUBLIC_KEY.pem for signature verification" };
  }

  const signatureBase64 = sigBuf.toString("utf8").trim();
  let signatureOk = false;
  try {
    signatureOk = cryptoVerify(
      null,
      manifestBuf,
      effectivePublicKey,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return { valid: false, reason: "Malformed Ed25519 public key or signature" };
  }

  if (!signatureOk) {
    return { valid: false, reason: "Invalid Ed25519 signature over MANIFEST.json" };
  }

  let manifest: ExamArchiveManifest;
  try {
    manifest = JSON.parse(manifestBuf.toString("utf8")) as ExamArchiveManifest;
  } catch {
    return { valid: false, reason: "MANIFEST.json is not valid JSON" };
  }

  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.attempts)) {
    return { valid: false, reason: "Unsupported or invalid MANIFEST.json structure" };
  }

  if (sha256Hex(akteBuf) !== manifest.akteSha256) {
    return { valid: false, reason: "AKTE.txt SHA-256 does not match MANIFEST.json" };
  }

  const expectedZipPaths = new Set<string>([
    "MANIFEST.json",
    "MANIFEST.sig",
    "PUBLIC_KEY.pem",
    "AKTE.txt",
  ]);

  for (const attempt of manifest.attempts) {
    for (const file of attempt.files) {
      try {
        assertSafeZipEntryPath(file.zipPath);
      } catch (err: unknown) {
        return {
          valid: false,
          reason:
            err instanceof Error ? err.message : `Unsafe manifest path '${file.zipPath}'`,
        };
      }
      if (expectedZipPaths.has(file.zipPath)) {
        return {
          valid: false,
          reason: `Duplicate or reserved zipPath '${file.zipPath}' in MANIFEST.json`,
        };
      }
      expectedZipPaths.add(file.zipPath);

      const actualBuf = entries.get(file.zipPath);
      if (actualBuf === undefined) {
        return {
          valid: false,
          reason: `Missing archive file '${file.zipPath}' referenced in MANIFEST.json`,
        };
      }
      if (actualBuf.byteLength !== file.sizeBytes) {
        return {
          valid: false,
          reason: `Byte size mismatch for '${file.zipPath}'`,
        };
      }
      if (sha256Hex(actualBuf) !== file.sha256) {
        return {
          valid: false,
          reason: `SHA-256 mismatch for '${file.zipPath}'`,
        };
      }
    }
  }

  // Exact entry-set verification: reject any extra/unlisted files in the archive!
  for (const actualPath of entries.keys()) {
    if (!expectedZipPaths.has(actualPath)) {
      return {
        valid: false,
        reason: `Unexpected unlisted entry '${actualPath}' in archive`,
      };
    }
  }
  if (entries.size !== expectedZipPaths.size) {
    return {
      valid: false,
      reason: "Archive entry count does not match MANIFEST.json",
    };
  }

  return {
    valid: true,
    manifest,
    manifestSha256: sha256Hex(manifestBuf),
    signatureEd25519: signatureBase64,
  };
}
