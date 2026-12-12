export const REDACTED_EMAIL = "[REDACTED_EMAIL]" as const;
export const REDACTED_TOKEN = "[REDACTED_TOKEN]" as const;
export const REDACTED_IP = "[REDACTED_IP]" as const;
export const REDACTED_NAME = "[REDACTED_NAME]" as const;

/**
 * Optional known user identifiers to strip deterministically from bug report payloads.
 */
export interface KnownPiiIdentifiers {
  readonly username?: string;
  readonly displayName?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly email?: string;
  readonly extra?: readonly string[];
}

// 1. OIDE session, beamer, and agent tokens (`oides_`, `oideb_`, `oidea2_`).
const OIDE_TOKEN_RE = /(?<![A-Za-z0-9])(?:oides|oideb|oidea2)_[A-Za-z0-9._-]{4,}\b/g;

// 2. HTTP Bearer tokens (keeps "Bearer " prefix for readability, redacts credential).
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// 3. Compact JWTs (`header.payload.signature` starting with base64url JSON `eyJ`).
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;

// 4. Linear-time bounded email regex (disjoint domain labels + negative lookbehind prevents quadratic ReDoS).
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63}\b/g;

// 5. IPv4 addresses (four 0..255 octets).
const IPV4_RE =
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;

// 6. IPv6 addresses (full 8-group, compressed `::` forms, and loopback `::1`).
const IPV6_RE =
  /(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|:(?::[0-9a-fA-F]{1,4}){1,7})(?![A-Za-z0-9:])/g;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectKnownNames(known: KnownPiiIdentifiers): string[] {
  const raw: string[] = [];
  if (known.displayName !== undefined) raw.push(known.displayName);
  if (known.username !== undefined) raw.push(known.username);
  if (known.firstName !== undefined) raw.push(known.firstName);
  if (known.lastName !== undefined) raw.push(known.lastName);
  if (known.extra !== undefined) {
    for (const item of known.extra) {
      raw.push(item);
    }
  }

  const unique = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length >= 2) {
      unique.add(trimmed);
    }
  }

  // Sort longest-first so full names are replaced before component substrings.
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

/**
 * Deterministically scrubs PII and secrets from arbitrary text:
 * - OIDE Bearer/beamer/agent tokens (`oides_`, `oideb_`, `oidea2_`), generic Bearer tokens, JWTs
 * - Email addresses
 * - IPv4 and IPv6 addresses
 * - Optional known user identifiers (`username`, `displayName`, `firstName`, `lastName`, `email`, `extra`)
 */
export function scrubPiiText(
  text: string,
  knownIdentifiers?: KnownPiiIdentifiers,
): string {
  if (text.length === 0) {
    return text;
  }

  let result = text;

  // Replace secrets/tokens first so dot-separated tokens don't collide with other rules.
  result = result.replace(OIDE_TOKEN_RE, REDACTED_TOKEN);
  result = result.replace(JWT_RE, REDACTED_TOKEN);
  result = result.replace(BEARER_TOKEN_RE, `Bearer ${REDACTED_TOKEN}`);

  // Replace email addresses (and any explicit known email).
  result = result.replace(EMAIL_RE, REDACTED_EMAIL);
  if (knownIdentifiers?.email !== undefined) {
    const trimmedEmail = knownIdentifiers.email.trim();
    if (trimmedEmail.length >= 3) {
      result = result.replace(
        new RegExp(escapeRegExp(trimmedEmail), "gi"),
        REDACTED_EMAIL,
      );
    }
  }

  // Replace IPv4 and IPv6 addresses.
  result = result.replace(IPV4_RE, REDACTED_IP);
  result = result.replace(IPV6_RE, REDACTED_IP);

  // Replace known user names / handles longest-first in a single pass,
  // using Unicode word boundaries (excluding member-access dot prefix like `Math.max`)
  // and skipping existing `[REDACTED_*]` placeholders.
  if (knownIdentifiers !== undefined) {
    const names = collectKnownNames(knownIdentifiers);
    if (names.length > 0) {
      const nameAlts = names.map(escapeRegExp).join("|");
      const combinedRe = new RegExp(
        `\\[REDACTED_(?:EMAIL|TOKEN|IP|NAME)\\]|(?<![\\p{L}\\p{N}_.])(?:${nameAlts})(?![\\p{L}\\p{N}_])`,
        "giu",
      );
      result = result.replace(combinedRe, (match) =>
        match.startsWith("[REDACTED_") ? match : REDACTED_NAME,
      );
    }
  }

  return result;
}

/**
 * Recursively scrubs strings inside JSON-like unknown values (e.g. VM trace tails or stage events).
 */
export function scrubPiiValue(
  value: unknown,
  knownIdentifiers?: KnownPiiIdentifiers,
): unknown {
  if (typeof value === "string") {
    return scrubPiiText(value, knownIdentifiers);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubPiiValue(item, knownIdentifiers));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubPiiValue(entry, knownIdentifiers);
    }
    return out;
  }
  return value;
}
