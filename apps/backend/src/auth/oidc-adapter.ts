import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { CourseRole, SchoolRole } from "@oide/contracts";
import type { OidcConfig, OidcGroupMapping } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { SessionService, sha256Hex } from "./session-service.js";

export interface OidcTokenResponse {
  readonly id_token: string;
  readonly access_token?: string;
}

export type OidcTokenExchanger = (params: {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly codeVerifier: string;
}) => Promise<OidcTokenResponse>;

export interface OidcAdapterOptions {
  readonly config: OidcConfig;
  readonly dbManager: DatabaseManager;
  readonly sessionService: SessionService;
  readonly jwks?: JWTVerifyGetKey;
  readonly tokenExchanger?: OidcTokenExchanger;
}

export interface OidcCallbackResult {
  readonly redirectTo: string;
  readonly sharedDevice: boolean;
  /** Whether the page asked for a token of its own instead of the session cookie. */
  readonly bearerOnly: boolean;
  readonly userId: number;
  readonly schoolRole: SchoolRole;
}

export const PKCE_TTL_SECONDS = 300;

function computeCodeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function sanitizeOidcRedirectPath(redirectTo: string): string {
  if (
    !redirectTo.startsWith("/") ||
    redirectTo.startsWith("//") ||
    redirectTo.includes("\\") ||
    CONTROL_CHARS_RE.test(redirectTo)
  ) {
    return "/";
  }
  try {
    const parsed = new URL(redirectTo, "https://oide.invalid");
    if (parsed.origin !== "https://oide.invalid") {
      return "/";
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function buildPkceTokenKey(state: string): string {
  return `oidc_pkce:${sha256Hex(state).slice(0, 48)}`;
}

export function mapOidcGroupsToSchoolRole(
  groups: readonly string[],
  mapping: OidcGroupMapping,
): SchoolRole {
  const groupSet = new Set(groups);
  for (const g of mapping.systemAdminGroups) {
    if (groupSet.has(g)) {
      return "system_admin";
    }
  }
  for (const g of mapping.schoolAdminGroups) {
    if (groupSet.has(g)) {
      return "school_admin";
    }
  }
  for (const g of mapping.teacherGroups) {
    if (groupSet.has(g)) {
      return "teacher";
    }
  }
  return "student";
}

function extractStringArrayClaim(
  payload: Record<string, unknown>,
  claimName: string,
): string[] {
  const raw = payload[claimName];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string");
}

async function defaultTokenExchanger(params: {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly codeVerifier: string;
}): Promise<OidcTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.codeVerifier,
  });
  if (params.clientSecret !== undefined && params.clientSecret.length > 0) {
    body.set("client_secret", params.clientSecret);
  }

  const res = await fetch(params.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`OIDC token endpoint returned HTTP ${res.status}`);
  }

  const json = (await res.json()) as Partial<OidcTokenResponse>;
  if (typeof json.id_token !== "string" || json.id_token.length === 0) {
    throw new Error("OIDC token response missing id_token");
  }
  return {
    id_token: json.id_token,
    ...(typeof json.access_token === "string"
      ? { access_token: json.access_token }
      : {}),
  };
}

/**
 * Generic OIDC PKCE adapter using `jose` JWKS JWT verification.
 * Maps IdP groups to `users.school_role` and `dock_bindings(dock_kind='oidc_group')`
 * course memberships.
 */
export class OidcAdapter {
  private readonly config: OidcConfig;
  private readonly dbManager: DatabaseManager;
  private readonly sessionService: SessionService;
  private readonly jwks: JWTVerifyGetKey;
  private readonly tokenExchanger: OidcTokenExchanger;

  constructor(options: OidcAdapterOptions) {
    this.config = options.config;
    this.dbManager = options.dbManager;
    this.sessionService = options.sessionService;
    this.jwks =
      options.jwks ?? createRemoteJWKSet(new URL(options.config.jwksUri));
    this.tokenExchanger = options.tokenExchanger ?? defaultTokenExchanger;
  }

  startLogin(
    redirectTo = "/",
    { sharedDevice, bearerOnly } = { sharedDevice: false, bearerOnly: false },
  ): {
    readonly authorizationUrl: string;
    readonly state: string;
  } {
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = computeCodeChallengeS256(codeVerifier);
    const expiresAt = new Date(
      Date.now() + PKCE_TTL_SECONDS * 1000,
    ).toISOString();

    const safeRedirect = sanitizeOidcRedirectPath(redirectTo);

    this.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO ephemeral_tokens (token_key, purpose, payload_json, expires_at)
         VALUES (?, 'tab_handoff', ?, ?)`,
      ).run(
        buildPkceTokenKey(state),
        JSON.stringify({
          kind: "oidc_pkce",
          codeVerifier,
          nonce,
          redirectTo: safeRedirect,
          sharedDevice,
          bearerOnly,
        }),
        expiresAt,
      );
    }, "oidc:start-login");

    const url = new URL(this.config.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", this.config.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (sharedDevice) {
      // The sign-on server may still know whoever used the device before.
      url.searchParams.set("prompt", "login");
    }

    return {
      authorizationUrl: url.toString(),
      state,
    };
  }

  /** Where a login wanted to return to, also after it failed or took too long. */
  findRedirectPath(state: string): string {
    const row = this.dbManager.read((db) =>
      db
        .prepare("SELECT payload_json FROM ephemeral_tokens WHERE token_key = ?")
        .get(buildPkceTokenKey(state)),
    ) as { payload_json: string } | undefined;
    if (row === undefined) {
      return "/";
    }
    return (JSON.parse(row.payload_json) as { redirectTo?: string }).redirectTo ?? "/";
  }

  async handleCallback(
    code: string,
    state: string,
  ): Promise<OidcCallbackResult> {
    const tokenKey = buildPkceTokenKey(state);
    const nowIso = new Date().toISOString();

    const pkceState = this.dbManager.writeTx((db) => {
      const row = db
        .prepare(
          `SELECT payload_json, expires_at, consumed_at
             FROM ephemeral_tokens
            WHERE token_key = ? AND purpose = 'tab_handoff'`,
        )
        .get(tokenKey) as
        | {
            payload_json: string;
            expires_at: string;
            consumed_at: string | null;
          }
        | undefined;

      if (
        row === undefined ||
        row.consumed_at !== null ||
        row.expires_at <= nowIso
      ) {
        return null;
      }

      const updateRes = db
        .prepare(
          "UPDATE ephemeral_tokens SET consumed_at = ? WHERE token_key = ? AND consumed_at IS NULL",
        )
        .run(nowIso, tokenKey);
      if (Number(updateRes.changes) === 0) {
        return null;
      }

      const parsed = JSON.parse(row.payload_json) as {
        kind?: string;
        codeVerifier?: string;
        nonce?: string;
        redirectTo?: string;
        sharedDevice?: boolean;
        bearerOnly?: boolean;
      };
      if (
        parsed.kind !== "oidc_pkce" ||
        typeof parsed.codeVerifier !== "string" ||
        typeof parsed.nonce !== "string"
      ) {
        return null;
      }
      return {
        codeVerifier: parsed.codeVerifier,
        nonce: parsed.nonce,
        redirectTo: parsed.redirectTo ?? "/",
        sharedDevice: parsed.sharedDevice === true,
        bearerOnly: parsed.bearerOnly === true,
      };
    }, "oidc:consume-state");

    if (pkceState === null) {
      throw new Error("Invalid, expired, or already consumed OIDC state");
    }

    const tokenRes = await this.tokenExchanger({
      tokenEndpoint: this.config.tokenEndpoint,
      clientId: this.config.clientId,
      ...(this.config.clientSecret !== undefined
        ? { clientSecret: this.config.clientSecret }
        : {}),
      redirectUri: this.config.redirectUri,
      code,
      codeVerifier: pkceState.codeVerifier,
    });

    const verified = await jwtVerify(tokenRes.id_token, this.jwks, {
      issuer: this.config.issuer,
      audience: this.config.clientId,
    });

    const claims = verified.payload as Record<string, unknown>;
    if (claims["nonce"] !== pkceState.nonce) {
      throw new Error("OIDC ID token nonce mismatch");
    }

    const sub = typeof claims["sub"] === "string" ? claims["sub"] : "";
    if (sub.length === 0) {
      throw new Error("OIDC ID token missing sub claim");
    }

    const preferredUsername =
      typeof claims["preferred_username"] === "string" &&
      claims["preferred_username"].trim().length > 0
        ? claims["preferred_username"].trim()
        : sub;
    const email =
      typeof claims["email"] === "string" && claims["email"].trim().length > 0
        ? claims["email"].trim()
        : null;
    const givenName =
      typeof claims["given_name"] === "string" ? claims["given_name"].trim() : "";
    const familyName =
      typeof claims["family_name"] === "string" ? claims["family_name"].trim() : "";
    const displayName =
      typeof claims["name"] === "string" && claims["name"].trim().length > 0
        ? claims["name"].trim()
        : [givenName, familyName].filter((s) => s.length > 0).join(" ") ||
          preferredUsername;

    const groups = extractStringArrayClaim(
      claims,
      this.config.groupMapping.groupsClaim,
    );
    const schoolRole = mapOidcGroupsToSchoolRole(
      groups,
      this.config.groupMapping,
    );

    const schoolId = this.sessionService.ensureDefaultSchool();

    const userId = this.dbManager.writeTx((db) => {
      const existingIdentity = db
        .prepare(
          `SELECT user_id
             FROM external_identities
            WHERE provider = 'oidc' AND issuer = ? AND external_subject = ?`,
        )
        .get(this.config.issuer, sub) as { user_id: number } | undefined;

      let resolvedUserId: number;
      if (existingIdentity !== undefined) {
        resolvedUserId = existingIdentity.user_id;
        db.prepare(
          `UPDATE users
              SET display_name = ?,
                  first_name = ?,
                  last_name = ?,
                  email = COALESCE(?, email),
                  school_role = ?,
                  last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(
          displayName,
          givenName,
          familyName,
          email,
          schoolRole,
          resolvedUserId,
        );

        db.prepare(
          `UPDATE external_identities
              SET external_username = ?,
                  email = ?,
                  claims_json = ?,
                  last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE provider = 'oidc' AND issuer = ? AND external_subject = ?`,
        ).run(
          preferredUsername,
          email,
          JSON.stringify({ groups }),
          this.config.issuer,
          sub,
        );
      } else {
        // Accounts created in advance (e.g. by the legacy import) are taken over by username.
        // An account that only an LMS launch has created is not: its name was chosen there.
        const sameName = db
          .prepare(
            `SELECT u.id,
                    COALESCE(MIN(ei.provider <> 'oidc'), 0) AS is_foreign
               FROM users u
               LEFT JOIN external_identities ei ON ei.user_id = u.id
              WHERE u.school_id = ? AND u.username = ?
              GROUP BY u.id`,
          )
          .get(schoolId, preferredUsername) as { id: number; is_foreign: number } | undefined;
        if (sameName?.is_foreign === 1) {
          // The school's directory decides who holds a name; launches find their account by
          // identity, so the other account only looks different from now on.
          db.prepare("UPDATE users SET username = username || ? WHERE id = ?").run(
            `_${randomBytes(4).toString("hex")}`,
            sameName.id,
          );
        }
        const existingUser = sameName?.is_foreign === 1 ? undefined : sameName;

        if (existingUser !== undefined) {
          resolvedUserId = existingUser.id;
          db.prepare(
            `UPDATE users
                SET display_name = ?, first_name = ?, last_name = ?,
                    email = COALESCE(?, email), school_role = ?,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              WHERE id = ?`,
          ).run(
            displayName,
            givenName,
            familyName,
            email,
            schoolRole,
            resolvedUserId,
          );
        } else {
          const insertUser = db
            .prepare(
              `INSERT INTO users (
                 school_id, username, display_name, first_name, last_name, email, school_role
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              schoolId,
              preferredUsername,
              displayName,
              givenName,
              familyName,
              email,
              schoolRole,
            );
          resolvedUserId = Number(insertUser.lastInsertRowid);
        }

        db.prepare(
          `INSERT INTO external_identities (
             user_id, provider, issuer, external_subject, external_username,
             email, trusted_for_link, claims_json, last_login_at
           ) VALUES (?, 'oidc', ?, ?, ?, ?, 1, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        ).run(
          resolvedUserId,
          this.config.issuer,
          sub,
          preferredUsername,
          email,
          JSON.stringify({ groups }),
        );
      }

      // Sync course memberships via dock_bindings(dock_kind = 'oidc_group').
      if (groups.length > 0) {
        const courseRole: CourseRole =
          schoolRole === "teacher" ||
          schoolRole === "school_admin" ||
          schoolRole === "system_admin"
            ? "teacher"
            : "student";

        const selectBinding = db.prepare(
          `SELECT target_id
             FROM dock_bindings
            WHERE school_id = ?
              AND dock_kind = 'oidc_group'
              AND target_type = 'course'
              AND external_context = ?`,
        );
        const upsertMembership = db.prepare(
          `INSERT INTO course_memberships (course_id, user_id, role, source)
           VALUES (?, ?, ?, 'oidc_group')
           ON CONFLICT(course_id, user_id) DO UPDATE
             SET role = excluded.role,
                 source = 'oidc_group',
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        );

        for (const group of groups) {
          const bindings = selectBinding.all(schoolId, group) as Array<{
            target_id: number;
          }>;
          for (const binding of bindings) {
            upsertMembership.run(binding.target_id, resolvedUserId, courseRole);
          }
        }
      }

      return resolvedUserId;
    }, "oidc:upsert-user");

    return {
      redirectTo: pkceState.redirectTo,
      sharedDevice: pkceState.sharedDevice,
      bearerOnly: pkceState.bearerOnly,
      userId,
      schoolRole,
    };
  }
}
