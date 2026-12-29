import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  timingSafeEqual,
} from "node:crypto";
import { SUBMISSION_ID_PREFIX } from "@oide/contracts";

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const PAYLOAD_LEN = 8;
const TOTAL_TOKEN_BYTES = IV_LEN + TAG_LEN + PAYLOAD_LEN;
const CANONICAL_B64URL_LEN = 48; // ceil(36 * 4 / 3) === 48, no padding

function deriveSubmissionSubkeys(
  masterKey: string,
  keySaltHex: string,
  keyPublicId: string,
  assignmentId: number | string,
): { readonly encKey: Buffer; readonly ivKey: Buffer } {
  const saltBytes = /^[0-9a-f]{64}$/i.test(keySaltHex)
    ? Buffer.from(keySaltHex, "hex")
    : Buffer.from(keySaltHex, "utf8");
  const ikm = Buffer.concat([Buffer.from(masterKey, "utf8"), saltBytes]);
  const hkdfSalt = Buffer.from(`oide-v2:${keyPublicId}`, "utf8");

  // Explicit HKDF domain separation with two distinct `info` labels.
  const encKey = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      hkdfSalt,
      Buffer.from(`submission-token:enc:a=${String(assignmentId)}`, "utf8"),
      KEY_LEN,
    ),
  );
  const ivKey = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      hkdfSalt,
      Buffer.from(`submission-token:iv:a=${String(assignmentId)}`, "utf8"),
      KEY_LEN,
    ),
  );

  return { encKey, ivKey };
}

function buildAad(keyPublicId: string, assignmentId: number | string): Buffer {
  return Buffer.from(`${keyPublicId}:${String(assignmentId)}`, "utf8");
}

function computeDeterministicIv(ivKey: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  return createHmac("sha256", ivKey)
    .update(aad)
    .update(plaintext)
    .digest()
    .subarray(0, IV_LEN);
}

/**
 * Encodes a numeric `workspaceId` into a deterministic, authenticated,
 * cryptographically uncorrelatable `sub_...` submission identifier.
 *
 * Properties:
 * - Deterministic within the same `(keyPublicId, assignmentId)` pair (supports diffs/ack).
 * - Cryptographically uncorrelatable across different keys or assignments.
 * - Authenticated with explicit 16-byte GCM tag, AAD bound to `(keyPublicId, assignmentId)`,
 *   and deterministic SIV IV verification.
 * - Requires ZERO mapping table in SQLite.
 */
export function encodeSubmissionId(
  masterKey: string,
  keySaltHex: string,
  keyPublicId: string,
  assignmentId: number | string,
  workspaceId: number,
): string {
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0) {
    throw new Error(`Invalid workspaceId: ${String(workspaceId)}`);
  }

  const { encKey, ivKey } = deriveSubmissionSubkeys(
    masterKey,
    keySaltHex,
    keyPublicId,
    assignmentId,
  );
  const aad = buildAad(keyPublicId, assignmentId);
  const plaintext = Buffer.alloc(PAYLOAD_LEN);
  plaintext.writeBigUInt64BE(BigInt(workspaceId), 0);

  const iv = computeDeterministicIv(ivKey, aad, plaintext);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv, {
    authTagLength: TAG_LEN,
  });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const packed = Buffer.concat([iv, tag, ciphertext]);
  return `${SUBMISSION_ID_PREFIX}${packed.toString("base64url")}`;
}

/**
 * Authenticates and decodes a `sub_...` submission identifier back to its
 * numeric `workspaceId`, returning `null` on any tampering, non-canonical
 * encoding, wrong key, or cross-assignment replay.
 */
export function decodeSubmissionId(
  masterKey: string,
  keySaltHex: string,
  keyPublicId: string,
  assignmentId: number | string,
  submissionId: string,
): number | null {
  if (!submissionId.startsWith(SUBMISSION_ID_PREFIX)) {
    return null;
  }
  const encoded = submissionId.slice(SUBMISSION_ID_PREFIX.length);
  if (
    encoded.length !== CANONICAL_B64URL_LEN ||
    !/^[A-Za-z0-9_-]+$/.test(encoded)
  ) {
    return null;
  }

  const packed = Buffer.from(encoded, "base64url");
  if (
    packed.byteLength !== TOTAL_TOKEN_BYTES ||
    packed.toString("base64url") !== encoded
  ) {
    return null;
  }

  const iv = packed.subarray(0, IV_LEN);
  const tag = packed.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = packed.subarray(IV_LEN + TAG_LEN);

  const { encKey, ivKey } = deriveSubmissionSubkeys(
    masterKey,
    keySaltHex,
    keyPublicId,
    assignmentId,
  );
  const aad = buildAad(keyPublicId, assignmentId);

  try {
    const decipher = createDecipheriv("aes-256-gcm", encKey, iv, {
      authTagLength: TAG_LEN,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    if (plaintext.byteLength !== PAYLOAD_LEN) {
      return null;
    }

    // Re-verify deterministic SIV nonce binding.
    const expectedIv = computeDeterministicIv(ivKey, aad, plaintext);
    if (!timingSafeEqual(iv, expectedIv)) {
      return null;
    }

    const rawBigInt = plaintext.readBigUInt64BE(0);
    if (rawBigInt <= 0n || rawBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      return null;
    }
    return Number(rawBigInt);
  } catch {
    return null;
  }
}

/**
 * Names the state of a submission for one key. Keyed, because a plain hash of the stored text
 * would confirm a guessed name; the hash of the redacted text would change with the course list.
 */
export function computeContentRevision(
  masterKey: string,
  keyPublicId: string,
  workspaceId: number,
  files: readonly { readonly path: string; readonly storedSha256: string }[],
): string {
  return createHmac("sha256", masterKey)
    .update(
      JSON.stringify([
        "content-revision",
        keyPublicId,
        workspaceId,
        files.map((file) => [file.path, file.storedSha256]),
      ]),
    )
    .digest("hex");
}

/**
 * Computes a daily-salted SHA-256 HMAC of a client IP address for `agent_audit_log`.
 * Never stores raw IP addresses.
 */
export function hashClientIp(
  masterKey: string,
  ip: string,
  dateIso?: string,
): string {
  const day = (dateIso ?? new Date().toISOString()).slice(0, 10);
  return createHmac("sha256", masterKey)
    .update(`agent-ip:${day}:${ip}`)
    .digest("hex");
}
