import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const ENCRYPTED_PREFIX = "enc:v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveKey(masterKey: string): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, "", "oide:dock-platform-secret:v1", 32));
}

/** Ties the value to its row. The id is used because every other column can be edited. */
function associatedData(platformId: number): Buffer {
  return Buffer.from(`dock_platforms:${platformId}`, "utf8");
}

/** False for values that were stored in plain text before encryption existed. */
export function isEncryptedDockSecret(stored: string): boolean {
  return stored.startsWith(ENCRYPTED_PREFIX);
}

/**
 * Encrypts a value for `dock_platforms.secret_enc` (AES-256-GCM). The key is derived from
 * `BackendConfig.agentTokenMasterKey`, so a copy of the database alone does not reveal it.
 */
export function encryptDockSecret(secret: string, masterKey: string, platformId: number): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(masterKey), iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(associatedData(platformId));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `${ENCRYPTED_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
}

/**
 * Reads a value of `dock_platforms.secret_enc`; plain-text values are returned as they are.
 * Throws if the master key has changed or the value belongs to another row.
 */
export function decryptDockSecret(stored: string, masterKey: string, platformId: number): string {
  if (!isEncryptedDockSecret(stored)) {
    return stored;
  }
  const raw = Buffer.from(stored.slice(ENCRYPTED_PREFIX.length), "base64url");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    deriveKey(masterKey),
    raw.subarray(0, IV_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(associatedData(platformId));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}
