import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  AGENT_KEY_PREFIX,
  ALL_AGENT_SCOPES,
  type AgentKeyProfile,
  type AgentScope,
  type SchoolRole,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import { sha256Hex } from "../auth/session-service.js";
import { hashClientIp } from "./submission-token.js";

const AGENT_TOKEN_RE = /^oidea2_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
const VALID_SCOPES_SET: ReadonlySet<string> = new Set<string>(ALL_AGENT_SCOPES);
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

export const MAX_AGENT_KEY_TTL_DAYS = 90;
export const DEFAULT_ROTATION_GRACE_HOURS = 24;

export const PROFILE_MAX_TTL_DAYS: Readonly<Record<AgentKeyProfile, number>> = {
  "interactive-mcp": 30,
  "gitops-ci": 30,
  "nightly-daemon": 90,
  "bug-triage": 90,
};

/**
 * Scopes for owners without a teaching account. Teachers from an LTI launch only hold a course
 * role; `users.school_role` stays "student". The routes behind these scopes check the course role
 * on every request, so such a key reaches nothing its owner cannot change in the cockpit.
 */
const COURSE_ROLE_SCOPES: ReadonlySet<string> = new Set<AgentScope>(["templates:sync"]);

/**
 * Whether somebody with this school role may hold such a key. Asked when a key is created, rotated
 * and on every use, so a key ends as soon as its owner could no longer create it.
 */
export function mayHoldAgentKey(
  schoolRole: SchoolRole,
  key: {
    readonly scopes: readonly AgentScope[];
    readonly allowedCourses?: readonly string[] | null | undefined;
  },
): boolean {
  return (
    schoolRole !== "student" ||
    (key.scopes.length > 0 &&
      key.scopes.every((scope) => COURSE_ROLE_SCOPES.has(scope)) &&
      (key.allowedCourses ?? []).length > 0)
  );
}

export interface AgentKeyContext {
  readonly id: number;
  readonly publicId: string;
  readonly ownerUserId: number;
  readonly ownerSchoolRole: SchoolRole;
  readonly schoolId: number;
  readonly name: string;
  readonly profile: AgentKeyProfile;
  readonly scopes: readonly AgentScope[];
  readonly allowedCourses: readonly string[] | null;
  readonly allowedNamespaces: readonly string[] | null;
  readonly keySaltHex: string;
  readonly expiresAt: string;
  readonly rotatedGraceUntil: string | null;
  readonly usedRotatedPrevious: boolean;
}

export interface CreateAgentKeyInput {
  readonly ownerUserId: number;
  readonly schoolId: number;
  readonly name: string;
  readonly profile: AgentKeyProfile;
  readonly scopes: readonly AgentScope[];
  readonly expiresInDays: number;
  readonly allowedCourses?: readonly string[] | null;
  readonly allowedNamespaces?: readonly string[] | null;
  readonly nowMs?: number;
}

export interface CreatedAgentKey {
  readonly id: number;
  readonly publicId: string;
  readonly token: string;
  readonly name: string;
  readonly profile: AgentKeyProfile;
  readonly scopes: readonly AgentScope[];
  readonly allowedCourses: readonly string[] | null;
  readonly allowedNamespaces: readonly string[] | null;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface RotatedAgentKey {
  readonly id: number;
  readonly publicId: string;
  readonly token: string;
  readonly rotatedGraceUntil: string;
  readonly expiresAt: string;
}

export interface AgentAuditEntry {
  readonly keyPublicId: string;
  readonly ownerUserId: number;
  readonly method: string;
  readonly routePattern: string;
  readonly scopeUsed?: string | null;
  readonly statusCode: number;
  readonly errorCode?: string | null;
  readonly itemCount?: number;
  readonly durationMs?: number;
  readonly clientIp: string;
  readonly nowIso?: string;
}

interface AgentKeyDbRow {
  id: number;
  public_id: string;
  owner_user_id: number;
  owner_school_role: SchoolRole;
  owner_is_locked: number;
  school_id: number;
  name: string;
  profile: AgentKeyProfile;
  scopes_json: string;
  allowed_courses_json: string | null;
  allowed_namespaces_json: string | null;
  secret_hash: string;
  prev_secret_hash: string | null;
  prev_grace_until: string | null;
  key_salt_hex: string;
  expires_at: string;
  revoked_at: string | null;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** `null` means "no restriction", so a broken value has to become an empty list instead. */
function parseJsonStringArray(raw: string | null): readonly string[] | null {
  if (raw === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed)
    ? parsed.filter((v): v is string => typeof v === "string" && v !== "")
    : [];
}

function parseScopesJson(raw: string): readonly AgentScope[] {
  return (parseJsonStringArray(raw) ?? []).filter((s): s is AgentScope => VALID_SCOPES_SET.has(s));
}

const AGENT_KEY_COLUMNS = `ak.id, ak.public_id, ak.owner_user_id, ak.school_id, ak.name,
                  ak.profile, ak.scopes_json, ak.allowed_courses_json,
                  ak.allowed_namespaces_json, ak.secret_hash, ak.prev_secret_hash,
                  ak.prev_grace_until, ak.key_salt_hex, ak.expires_at, ak.revoked_at,
                  u.school_role AS owner_school_role, u.is_locked AS owner_is_locked`;

/** Whether the key works at all: decides both its use and its rotation. */
function isActiveKey(row: AgentKeyDbRow, nowIso: string): boolean {
  return (
    row.revoked_at === null &&
    row.expires_at > nowIso &&
    row.owner_is_locked !== 1 &&
    mayHoldAgentKey(row.owner_school_role, {
      scopes: parseScopesJson(row.scopes_json),
      allowedCourses: parseJsonStringArray(row.allowed_courses_json),
    })
  );
}

function generateKeyId12(): string {
  // 9 random bytes = 12 base64url chars (no padding).
  return randomBytes(9).toString("base64url");
}

function generateSecret43(): string {
  // 32 random bytes = 43 base64url chars (no padding).
  return randomBytes(32).toString("base64url");
}

export function extractBearerAgentToken(rawTokenOrHeader: string): string | null {
  const trimmed = rawTokenOrHeader.trim();
  if (trimmed.startsWith(AGENT_KEY_PREFIX)) {
    return trimmed;
  }
  const match = /^bearer\s+(\S+)$/i.exec(trimmed);
  if (match === null || match[1] === undefined) {
    return null;
  }
  return match[1].startsWith(AGENT_KEY_PREFIX) ? match[1] : null;
}

/**
 * Service managing Agent-API 2.0 keys, zero-downtime 24h rotation,
 * < 1 ms in-memory revocation, and zero-PII audit logging.
 */
export class AgentAuthService {
  private readonly dbManager: DatabaseManager;
  private readonly masterKey: string;
  private readonly revokedPublicIds = new Set<string>();

  constructor(dbManager: DatabaseManager, masterKey: string) {
    this.dbManager = dbManager;
    this.masterKey = masterKey;
  }

  createAgentKey(input: CreateAgentKeyInput): CreatedAgentKey {
    const trimmedName = input.name.trim();
    if (trimmedName.length === 0) {
      throw new Error("Agent key name must not be empty or whitespace-only");
    }

    const maxTtlForProfile = PROFILE_MAX_TTL_DAYS[input.profile];
    if (
      !Number.isSafeInteger(input.expiresInDays) ||
      input.expiresInDays < 1 ||
      input.expiresInDays > maxTtlForProfile
    ) {
      throw new Error(
        `expiresInDays for profile '${input.profile}' must be an integer between 1 and ${maxTtlForProfile}`,
      );
    }

    const dedupScopes: AgentScope[] = [];
    const seen = new Set<string>();
    for (const s of input.scopes) {
      if (!VALID_SCOPES_SET.has(s)) {
        throw new Error(`Invalid agent scope: '${String(s)}'`);
      }
      if (!seen.has(s)) {
        seen.add(s);
        dedupScopes.push(s);
      }
    }

    const publicId = generateKeyId12();
    const secret = generateSecret43();
    const secretHash = sha256Hex(secret);
    const keySaltHex = randomBytes(32).toString("hex");
    const nowMs = input.nowMs ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + input.expiresInDays * MS_PER_DAY).toISOString();

    const allowedCourses =
      input.allowedCourses !== undefined && input.allowedCourses !== null
        ? [...input.allowedCourses]
        : null;
    const allowedNamespaces =
      input.allowedNamespaces !== undefined && input.allowedNamespaces !== null
        ? [...input.allowedNamespaces]
        : null;

    const id = this.dbManager.writeTx((db) => {
      const res = db
        .prepare(
          `INSERT INTO agent_keys (
             public_id, owner_user_id, school_id, name, profile,
             scopes_json, allowed_courses_json, allowed_namespaces_json,
             secret_hash, key_salt_hex, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          publicId,
          input.ownerUserId,
          input.schoolId,
          input.name.trim(),
          input.profile,
          JSON.stringify(dedupScopes),
          allowedCourses !== null ? JSON.stringify(allowedCourses) : null,
          allowedNamespaces !== null ? JSON.stringify(allowedNamespaces) : null,
          secretHash,
          keySaltHex,
          expiresAt,
          createdAt,
        );
      return Number(res.lastInsertRowid);
    }, "agent:create-key");

    return {
      id,
      publicId,
      token: `${AGENT_KEY_PREFIX}${publicId}_${secret}`,
      name: input.name.trim(),
      profile: input.profile,
      scopes: dedupScopes,
      allowedCourses,
      allowedNamespaces,
      expiresAt,
      createdAt,
    };
  }

  rotateAgentKey(
    keyIdentifier: string,
    ownerCheck: {
      readonly ownerUserId: number;
      readonly schoolId: number;
      readonly schoolRole: SchoolRole;
    },
    options?: { readonly graceHours?: number; readonly nowMs?: number },
  ): RotatedAgentKey | null {
    const graceHours = options?.graceHours ?? DEFAULT_ROTATION_GRACE_HOURS;
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const graceUntil = new Date(nowMs + graceHours * MS_PER_HOUR).toISOString();

    const newSecret = generateSecret43();
    const newSecretHash = sha256Hex(newSecret);

    return this.dbManager.writeTx((db) => {
      const row = this.findManageableKey(db, keyIdentifier, ownerCheck);
      if (row === null || !isActiveKey(row, nowIso)) {
        return null;
      }

      db.prepare(
        `UPDATE agent_keys
            SET prev_secret_hash = secret_hash,
                secret_hash = ?,
                prev_grace_until = ?
          WHERE id = ?`,
      ).run(newSecretHash, graceUntil, row.id);

      return {
        id: row.id,
        publicId: row.public_id,
        token: `${AGENT_KEY_PREFIX}${row.public_id}_${newSecret}`,
        rotatedGraceUntil: graceUntil,
        expiresAt: row.expires_at,
      };
    }, "agent:rotate-key");
  }

  revokeAgentKey(
    keyIdentifier: string,
    ownerCheck: {
      readonly ownerUserId: number;
      readonly schoolId: number;
      readonly schoolRole: SchoolRole;
    },
    nowMs?: number,
  ): boolean {
    const nowIso = new Date(nowMs ?? Date.now()).toISOString();
    const revokedPublicId = this.dbManager.writeTx((db) => {
      const row = this.findManageableKey(db, keyIdentifier, ownerCheck);
      if (row === null) {
        return null;
      }
      db.prepare(
        `UPDATE agent_keys
            SET revoked_at = COALESCE(revoked_at, ?),
                prev_secret_hash = NULL,
                prev_grace_until = NULL
          WHERE id = ?`,
      ).run(nowIso, row.id);
      return row.public_id;
    }, "agent:revoke-key");

    if (revokedPublicId === null) {
      return false;
    }
    this.revokedPublicIds.add(revokedPublicId);
    return true;
  }

  authenticateAgentBearer(
    rawTokenOrHeader: string,
    nowMs?: number,
  ): AgentKeyContext | null {
    const rawToken = extractBearerAgentToken(rawTokenOrHeader);
    if (rawToken === null) {
      return null;
    }

    const match = AGENT_TOKEN_RE.exec(rawToken);
    if (match === null || match[1] === undefined || match[2] === undefined) {
      return null;
    }
    const publicId = match[1];
    const secret = match[2];

    // < 1 ms in-memory revocation fast-path.
    if (this.revokedPublicIds.has(publicId)) {
      return null;
    }

    const nowIso = new Date(nowMs ?? Date.now()).toISOString();
    const row = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT ${AGENT_KEY_COLUMNS}
             FROM agent_keys ak
             JOIN users u ON u.id = ak.owner_user_id
            WHERE ak.public_id = ?`,
        )
        .get(publicId) as AgentKeyDbRow | undefined;
    });

    if (row === undefined) {
      return null;
    }
    if (row.revoked_at !== null) {
      this.revokedPublicIds.add(publicId);
      return null;
    }
    if (!isActiveKey(row, nowIso)) {
      return null;
    }

    const candidateHash = sha256Hex(secret);
    let usedRotatedPrevious = false;

    if (timingSafeHexEqual(candidateHash, row.secret_hash)) {
      usedRotatedPrevious = false;
    } else if (
      row.prev_secret_hash !== null &&
      row.prev_grace_until !== null &&
      row.prev_grace_until > nowIso &&
      timingSafeHexEqual(candidateHash, row.prev_secret_hash)
    ) {
      usedRotatedPrevious = true;
    } else {
      return null;
    }

    // Best-effort last_used_at update.
    try {
      this.dbManager.writeTx((db) => {
        db.prepare("UPDATE agent_keys SET last_used_at = ? WHERE id = ?").run(
          nowIso,
          row.id,
        );
      }, "agent:touch-key");
    } catch {
      // Non-fatal if DB is busy.
    }

    return {
      id: row.id,
      publicId: row.public_id,
      ownerUserId: row.owner_user_id,
      ownerSchoolRole: row.owner_school_role,
      schoolId: row.school_id,
      name: row.name,
      profile: row.profile,
      scopes: parseScopesJson(row.scopes_json),
      allowedCourses: parseJsonStringArray(row.allowed_courses_json),
      allowedNamespaces: parseJsonStringArray(row.allowed_namespaces_json),
      keySaltHex: row.key_salt_hex,
      expiresAt: row.expires_at,
      rotatedGraceUntil:
        row.prev_grace_until !== null && row.prev_grace_until > nowIso
          ? row.prev_grace_until
          : null,
      usedRotatedPrevious,
    };
  }

  logAudit(entry: AgentAuditEntry): void {
    const nowIso = entry.nowIso ?? new Date().toISOString();
    const clientIpHash = hashClientIp(this.masterKey, entry.clientIp, nowIso);
    this.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO agent_audit_log (
           ts, key_public_id, owner_user_id, method, route_pattern,
           scope_used, status_code, error_code, item_count, duration_ms, client_ip_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        nowIso,
        entry.keyPublicId,
        entry.ownerUserId,
        entry.method,
        entry.routePattern,
        entry.scopeUsed ?? null,
        entry.statusCode,
        entry.errorCode ?? null,
        Math.max(0, Math.trunc(entry.itemCount ?? 0)),
        Math.max(0, Math.trunc(entry.durationMs ?? 0)),
        clientIpHash,
      );
    }, "agent:audit-log");
  }

  private findManageableKey(
    db: import("node:sqlite").DatabaseSync,
    keyIdentifier: string,
    ownerCheck: {
      readonly ownerUserId: number;
      readonly schoolId: number;
      readonly schoolRole: SchoolRole;
    },
  ): AgentKeyDbRow | null {
    const isNumeric = /^\d+$/.test(keyIdentifier);
    const row = db
      .prepare(
        `SELECT ${AGENT_KEY_COLUMNS}
             FROM agent_keys ak
             JOIN users u ON u.id = ak.owner_user_id
            WHERE ${isNumeric ? "ak.id" : "ak.public_id"} = ?`,
      )
      .get(isNumeric ? Number.parseInt(keyIdentifier, 10) : keyIdentifier) as
      | AgentKeyDbRow
      | undefined;

    if (row === undefined) {
      return null;
    }

    if (ownerCheck.schoolRole === "system_admin") {
      return row;
    }
    if (
      ownerCheck.schoolRole === "school_admin" &&
      row.school_id === ownerCheck.schoolId
    ) {
      return row;
    }
    if (
      row.owner_user_id === ownerCheck.ownerUserId &&
      row.school_id === ownerCheck.schoolId
    ) {
      return row;
    }
    return null;
  }
}
