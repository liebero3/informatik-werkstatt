import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  BEAMER_TOKEN_PREFIX,
  BEARER_SESSION_PREFIX,
  SESSION_COOKIE_NAME,
  type AuthMethod,
  type BeamerSessionCreateResponse,
  type DeviceKind,
  type Principal,
  type SchoolRole,
  type SessionScope,
  type TokenExchangeResponse,
} from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type {
  AuthAuthenticator,
  AuthSessionContext,
  BeamerSessionContext,
} from "../http/security.js";

export interface CreateSessionOptions {
  readonly userId: number;
  readonly authMethod: AuthMethod;
  readonly sharedDevice?: boolean;
  readonly deviceKind?: DeviceKind;
  readonly sessionScope?: SessionScope;
  readonly examLockAttemptId?: number | null;
  readonly ttlSeconds?: number;
}

export interface CreatedSession {
  readonly accessToken: string;
  readonly sessionIdHash: string;
  readonly csrfToken: string;
  readonly expiresAt: string;
  readonly principal: Principal;
}

export interface CreateExchangeCodeOptions {
  readonly userId: number;
  readonly purpose: "tab_handoff" | "lti_launch";
  readonly authMethod?: AuthMethod;
  readonly sharedDevice?: boolean;
  readonly deviceKind?: DeviceKind;
  readonly sessionScope?: SessionScope;
  readonly examLockAttemptId?: number | null;
  readonly ttlSeconds?: number;
}

interface SessionJoinRow {
  session_id: string;
  csrf_token: string;
  auth_method: AuthMethod;
  session_scope_json: string;
  shared_device: number;
  device_kind: DeviceKind;
  exam_lock_attempt_id: number | null;
  expires_at: string;
  user_id: number;
  school_id: number;
  username: string;
  display_name: string;
  school_role: SchoolRole;
  is_locked: number;
}

interface UserRow {
  id: number;
  school_id: number;
  username: string;
  display_name: string;
  school_role: SchoolRole;
  is_locked: number;
}

interface EphemeralTokenRow {
  token_key: string;
  purpose: string;
  user_id: number | null;
  session_id: string | null;
  payload_json: string;
  expires_at: string;
  consumed_at: string | null;
}

const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
const DEFAULT_EXCHANGE_TTL_SECONDS = 30;
const DEFAULT_BEAMER_TTL_SECONDS = 4 * 60 * 60;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** The database knows only the hash of a one-time code, so it cannot open what the code seals. */
function deriveSealKey(rawCode: string): Buffer {
  return createHash("sha256").update(`oide-handoff-seal:${rawCode}`, "utf8").digest();
}

function sealToken(rawToken: string, rawCode: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveSealKey(rawCode), iv);
  const sealed = Buffer.concat([cipher.update(rawToken, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

function unsealToken(sealedToken: string, rawCode: string): string {
  const bytes = Buffer.from(sealedToken, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", deriveSealKey(rawCode), bytes.subarray(0, 12), {
    authTagLength: 16,
  });
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

function parseSessionScope(json: string): SessionScope {
  try {
    const parsed: unknown = JSON.parse(json);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "kind" in parsed &&
      typeof (parsed as { kind?: unknown }).kind === "string"
    ) {
      return parsed as SessionScope;
    }
  } catch {
    // Fallback to full scope on malformed legacy payload.
  }
  return { kind: "full" };
}

function rowToPrincipal(row: SessionJoinRow): Principal {
  return {
    userId: String(row.user_id),
    schoolId: String(row.school_id),
    username: row.username,
    displayName: row.display_name.length > 0 ? row.display_name : row.username,
    schoolRole: row.school_role,
    authMethod: row.auth_method,
    sharedDevice: row.shared_device === 1,
    deviceKind: row.device_kind,
    sessionScope: parseSessionScope(row.session_scope_json),
    ...(row.exam_lock_attempt_id !== null
      ? { examLockAttemptId: String(row.exam_lock_attempt_id) }
      : {}),
  };
}

/** The cookie ends with the browser session; the server ends the session itself after its TTL. */
export function buildSessionCookieHeader(rawToken: string): string {
  return `${SESSION_COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function buildClearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export class SessionService implements AuthAuthenticator {
  private readonly dbManager: DatabaseManager;

  constructor(dbManager: DatabaseManager) {
    this.dbManager = dbManager;
  }

  /**
   * Ensures a default school row exists (idempotent) and returns its ID.
   */
  ensureDefaultSchool(): number {
    return this.dbManager.writeTx((db) => {
      const existing = db
        .prepare("SELECT id FROM schools WHERE slug = 'default'")
        .get() as { id: number } | undefined;
      if (existing !== undefined) {
        return existing.id;
      }
      const res = db
        .prepare(
          "INSERT INTO schools (slug, name, short_code) VALUES ('default', 'Default School', 'DEF')",
        )
        .run();
      return Number(res.lastInsertRowid);
    }, "auth:ensure-default-school");
  }

  /**
   * Ensures a user exists in the default school (used by dev-login and tests).
   */
  ensureDemoUser(options: {
    readonly username: string;
    readonly schoolRole: SchoolRole;
    readonly displayName?: string;
    readonly schoolId?: number;
  }): number {
    const schoolId = options.schoolId ?? this.ensureDefaultSchool();
    const displayName = options.displayName ?? options.username;
    return this.dbManager.writeTx((db) => {
      const existing = db
        .prepare(
          "SELECT id FROM users WHERE school_id = ? AND username = ?",
        )
        .get(schoolId, options.username) as { id: number } | undefined;
      if (existing !== undefined) {
        db.prepare(
          "UPDATE users SET school_role = ?, display_name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
        ).run(options.schoolRole, displayName, existing.id);
        return existing.id;
      }
      const res = db
        .prepare(
          `INSERT INTO users (school_id, username, display_name, school_role)
           VALUES (?, ?, ?, ?)`,
        )
        .run(schoolId, options.username, displayName, options.schoolRole);
      return Number(res.lastInsertRowid);
    }, "auth:ensure-demo-user");
  }

  createSession(options: CreateSessionOptions): CreatedSession {
    const rawToken = `${BEARER_SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
    const sessionIdHash = sha256Hex(rawToken);
    const csrfToken = randomBytes(24).toString("base64url");
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const sharedDevice = options.sharedDevice === true ? 1 : 0;
    const deviceKind: DeviceKind = options.deviceKind ?? "web";
    const sessionScope: SessionScope = options.sessionScope ?? { kind: "full" };
    const examLockAttemptId = options.examLockAttemptId ?? null;

    const principal = this.dbManager.writeTx((db) => {
      const user = db
        .prepare(
          "SELECT id, school_id, username, display_name, school_role, is_locked FROM users WHERE id = ?",
        )
        .get(options.userId) as unknown as UserRow | undefined;
      if (user === undefined) {
        throw new Error(`User not found: ${options.userId}`);
      }
      if (user.is_locked === 1) {
        throw new Error(`User account is locked: ${options.userId}`);
      }

      db.prepare(
        `INSERT INTO sessions (
           id, user_id, csrf_token, auth_method, session_scope_json,
           shared_device, device_kind, exam_lock_attempt_id, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionIdHash,
        user.id,
        csrfToken,
        options.authMethod,
        JSON.stringify(sessionScope),
        sharedDevice,
        deviceKind,
        examLockAttemptId,
        expiresAt,
      );

      db.prepare(
        "UPDATE users SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      ).run(user.id);

      const out: Principal = {
        userId: String(user.id),
        schoolId: String(user.school_id),
        username: user.username,
        displayName:
          user.display_name.length > 0 ? user.display_name : user.username,
        schoolRole: user.school_role,
        authMethod: options.authMethod,
        sharedDevice: sharedDevice === 1,
        deviceKind,
        sessionScope,
        ...(examLockAttemptId !== null
          ? { examLockAttemptId: String(examLockAttemptId) }
          : {}),
      };
      return out;
    }, "auth:create-session");

    return {
      accessToken: rawToken,
      sessionIdHash,
      csrfToken,
      expiresAt,
      principal,
    };
  }

  private findSession(rawToken: string): SessionJoinRow | null {
    if (!rawToken.startsWith(BEARER_SESSION_PREFIX)) {
      return null;
    }
    const sessionIdHash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    const row = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT s.id AS session_id, s.csrf_token, s.auth_method,
                  s.session_scope_json, s.shared_device, s.device_kind,
                  s.exam_lock_attempt_id, s.expires_at,
                  u.id AS user_id, u.school_id, u.username,
                  u.display_name, u.school_role, u.is_locked
             FROM sessions s
             JOIN users u ON u.id = s.user_id
            WHERE s.id = ? AND s.expires_at > ?`,
        )
        .get(sessionIdHash, nowIso) as unknown as SessionJoinRow | undefined;
    });

    return row === undefined || row.is_locked === 1 ? null : row;
  }

  private lookupSession(
    rawToken: string,
    authKind: "bearer" | "cookie",
  ): AuthSessionContext | null {
    const row = this.findSession(rawToken);
    if (row === null) {
      return null;
    }
    return {
      sessionIdHash: row.session_id,
      principal: rowToPrincipal(row),
      csrfToken: row.csrf_token,
      authKind,
    };
  }

  authenticateBearer(rawToken: string): AuthSessionContext | null {
    return this.lookupSession(rawToken, "bearer");
  }

  authenticateCookie(rawCookieValue: string): AuthSessionContext | null {
    return this.lookupSession(rawCookieValue, "cookie");
  }

  revokeSession(sessionIdHash: string): void {
    this.dbManager.writeTx((db) => {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionIdHash);
    }, "auth:revoke-session");
  }

  createExchangeCode(options: CreateExchangeCodeOptions): {
    readonly code: string;
    readonly expiresAt: string;
  } {
    const rawCode = randomBytes(24).toString("base64url");
    const tokenKey = sha256Hex(rawCode);
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_EXCHANGE_TTL_SECONDS;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const payload = {
      authMethod: options.authMethod ?? "oidc",
      sharedDevice: options.sharedDevice === true,
      deviceKind: options.deviceKind ?? "web",
      sessionScope: options.sessionScope ?? { kind: "full" },
      examLockAttemptId: options.examLockAttemptId ?? null,
    };

    this.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO ephemeral_tokens (token_key, purpose, user_id, payload_json, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        tokenKey,
        options.purpose,
        options.userId,
        JSON.stringify(payload),
        expiresAt,
      );
    }, "auth:create-exchange-code");

    return { code: rawCode, expiresAt };
  }

  /**
   * Registers a one-time code for the session of `rawToken` itself. Both pages then share it, as tabs
   * share a cookie: it keeps its end, and signing out ends it everywhere. Returns `false` if the code
   * is taken already.
   */
  registerHandoffCode(rawCode: string, rawToken: string, userId: number): boolean {
    const expiresAt = new Date(Date.now() + DEFAULT_EXCHANGE_TTL_SECONDS * 1000).toISOString();
    return this.dbManager.writeTx((db) => {
      const inserted = db
        .prepare(
          `INSERT OR IGNORE INTO ephemeral_tokens
             (token_key, purpose, user_id, session_id, payload_json, expires_at)
           VALUES (?, 'tab_handoff', ?, ?, ?, ?)`,
        )
        .run(
          sha256Hex(rawCode),
          userId,
          sha256Hex(rawToken),
          JSON.stringify({ sealedToken: sealToken(rawToken, rawCode) }),
          expiresAt,
        );
      return Number(inserted.changes) === 1;
    }, "auth:register-handoff-code");
  }

  consumeExchangeCode(
    rawCode: string,
    overrideDeviceKind?: DeviceKind,
  ): TokenExchangeResponse | null {
    const tokenKey = sha256Hex(rawCode);
    const nowIso = new Date().toISOString();

    const consumed = this.dbManager.writeTx((db) => {
      const row = db
        .prepare(
          `SELECT token_key, purpose, user_id, session_id, payload_json, expires_at, consumed_at
             FROM ephemeral_tokens
            WHERE token_key = ?
              AND purpose IN ('tab_handoff', 'lti_launch')`,
        )
        .get(tokenKey) as unknown as EphemeralTokenRow | undefined;

      if (
        row === undefined ||
        row.consumed_at !== null ||
        row.expires_at <= nowIso ||
        row.user_id === null
      ) {
        return null;
      }

      const updateRes = db
        .prepare(
          `UPDATE ephemeral_tokens
              SET consumed_at = ?
            WHERE token_key = ? AND consumed_at IS NULL`,
        )
        .run(nowIso, tokenKey);
      if (Number(updateRes.changes) === 0) {
        return null;
      }

      const payload = JSON.parse(row.payload_json) as {
        sealedToken?: string;
        authMethod?: AuthMethod;
        sharedDevice?: boolean;
        deviceKind?: DeviceKind;
        sessionScope?: SessionScope;
        examLockAttemptId?: number | null;
      };

      return {
        sealedToken: payload.sealedToken,
        userId: row.user_id,
        authMethod: payload.authMethod ?? "oidc",
        sharedDevice: payload.sharedDevice === true,
        deviceKind: overrideDeviceKind ?? payload.deviceKind ?? "web",
        sessionScope: payload.sessionScope ?? { kind: "full" },
        examLockAttemptId: payload.examLockAttemptId ?? null,
      };
    }, "auth:consume-exchange-code");

    if (consumed === null) {
      return null;
    }

    if (consumed.sealedToken !== undefined) {
      const accessToken = unsealToken(consumed.sealedToken, rawCode);
      const row = this.findSession(accessToken);
      return row === null
        ? null
        : {
            accessToken,
            tokenType: "Bearer",
            expiresAt: row.expires_at,
            principal: rowToPrincipal(row),
          };
    }

    const session = this.createSession({
      userId: consumed.userId,
      authMethod: consumed.authMethod,
      sharedDevice: consumed.sharedDevice,
      deviceKind: consumed.deviceKind,
      sessionScope: consumed.sessionScope,
      examLockAttemptId: consumed.examLockAttemptId,
    });

    return {
      accessToken: session.accessToken,
      tokenType: "Bearer",
      expiresAt: session.expiresAt,
      principal: session.principal,
    };
  }

  createBeamerSession(options: {
    readonly courseId: number;
    readonly assignmentId?: number | null;
    readonly schoolId: number;
    readonly createdByUserId: number;
    readonly ttlSeconds?: number;
  }): BeamerSessionCreateResponse {
    const rawToken = `${BEAMER_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
    const tokenKey = sha256Hex(rawToken);
    // Public non-secret topic identifier — NEVER expose the raw oideb_ Bearer secret in URLs/topics.
    const beamerSessionId = randomBytes(12).toString("hex");
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_BEAMER_TTL_SECONDS;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const payload = {
      beamerSessionId,
      courseId: options.courseId,
      assignmentId: options.assignmentId ?? null,
      schoolId: options.schoolId,
    };

    this.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO ephemeral_tokens (token_key, purpose, user_id, payload_json, expires_at)
         VALUES (?, 'beamer_pair', ?, ?, ?)`,
      ).run(
        tokenKey,
        options.createdByUserId,
        JSON.stringify(payload),
        expiresAt,
      );
    }, "beamer:create-session");

    return {
      token: rawToken,
      expiresAt,
      courseId: String(options.courseId),
      streamTopic: `beamer:${beamerSessionId}`,
    };
  }

  authenticateBeamerToken(rawToken: string): BeamerSessionContext | null {
    if (!rawToken.startsWith(BEAMER_TOKEN_PREFIX)) {
      return null;
    }
    const tokenKey = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    const row = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT token_key, payload_json, expires_at, consumed_at
             FROM ephemeral_tokens
            WHERE token_key = ?
              AND purpose = 'beamer_pair'
              AND consumed_at IS NULL
              AND expires_at > ?`,
        )
        .get(tokenKey, nowIso) as
        | {
            token_key: string;
            payload_json: string;
            expires_at: string;
            consumed_at: string | null;
          }
        | undefined;
    });

    if (row === undefined) {
      return null;
    }

    try {
      const payload = JSON.parse(row.payload_json) as {
        beamerSessionId?: string;
        courseId?: number;
        assignmentId?: number | null;
        schoolId?: number;
      };
      if (
        typeof payload.beamerSessionId !== "string" ||
        payload.beamerSessionId.length === 0 ||
        typeof payload.courseId !== "number" ||
        typeof payload.schoolId !== "number"
      ) {
        return null;
      }
      return {
        tokenKey: row.token_key,
        beamerSessionId: payload.beamerSessionId,
        rawToken,
        courseId: payload.courseId,
        assignmentId:
          typeof payload.assignmentId === "number" ? payload.assignmentId : null,
        schoolId: payload.schoolId,
        expiresAt: row.expires_at,
      };
    } catch {
      return null;
    }
  }

  findBeamerSessionByPublicId(beamerSessionId: string): {
    readonly beamerSessionId: string;
    readonly courseId: number;
    readonly assignmentId: number | null;
    readonly schoolId: number;
  } | null {
    if (!/^[a-f0-9]{16,64}$/.test(beamerSessionId)) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const row = this.dbManager.read((db) => {
      return db
        .prepare(
          `SELECT payload_json
             FROM ephemeral_tokens
            WHERE purpose = 'beamer_pair'
              AND consumed_at IS NULL
              AND expires_at > ?
              AND json_extract(payload_json, '$.beamerSessionId') = ?
            LIMIT 1`,
        )
        .get(nowIso, beamerSessionId) as { payload_json: string } | undefined;
    });
    if (row === undefined) {
      return null;
    }
    try {
      const payload = JSON.parse(row.payload_json) as {
        beamerSessionId?: string;
        courseId?: number;
        assignmentId?: number | null;
        schoolId?: number;
      };
      if (
        typeof payload.beamerSessionId !== "string" ||
        typeof payload.courseId !== "number" ||
        typeof payload.schoolId !== "number"
      ) {
        return null;
      }
      return {
        beamerSessionId: payload.beamerSessionId,
        courseId: payload.courseId,
        assignmentId:
          typeof payload.assignmentId === "number" ? payload.assignmentId : null,
        schoolId: payload.schoolId,
      };
    } catch {
      return null;
    }
  }
}
