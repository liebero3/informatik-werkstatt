import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT } from "jose";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { SESSION_COOKIE_NAME } from "@oide/contracts";

function makeTempConfig(
  overrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-auth-test-"));
  const base = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "localhost",
    OIDE_LOG_LEVEL: "silent",
  });
  return {
    dir,
    config: {
      ...base,
      ...overrides,
    },
  };
}

describe("Auth, Sessions, CSRF, Token Exchange & OIDC PKCE", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("disables /api/v2/auth/dev-login by default (404)", async () => {
    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    expect(config.devAuthEnabled).toBe(false);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { role: "teacher" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("supports single-use TTL token exchange and Safari-iframe Bearer auth with zero cookies", async () => {
    const { config, dir } = makeTempConfig({ devAuthEnabled: true });
    cleanupDirs.push(dir);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const userId = backend.sessionService.ensureDemoUser({
      username: "ada.lovelace",
      schoolRole: "student",
      displayName: "Ada Lovelace",
    });

    // Valid single-use exchange code.
    const { code } = backend.sessionService.createExchangeCode({
      userId,
      purpose: "tab_handoff",
      authMethod: "oidc",
      sharedDevice: true,
      ttlSeconds: 30,
    });

    const firstExchange = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "localhost" },
      payload: { exchangeToken: code, deviceKind: "ipad_native" },
    });
    expect(firstExchange.statusCode).toBe(200);
    expect(firstExchange.headers["set-cookie"]).toBeUndefined();

    const body = firstExchange.json() as {
      accessToken: string;
      tokenType: string;
      principal: { username: string; sharedDevice: boolean; deviceKind: string };
    };
    expect(body.accessToken.startsWith("oides_")).toBe(true);
    expect(body.tokenType).toBe("Bearer");
    expect(body.principal.username).toBe("ada.lovelace");
    expect(body.principal.sharedDevice).toBe(true);
    expect(body.principal.deviceKind).toBe("ipad_native");

    // Reusing the same code fails with 401.
    const replayExchange = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "localhost" },
      payload: { exchangeToken: code },
    });
    expect(replayExchange.statusCode).toBe(401);

    // Expired code fails with 401.
    const expired = backend.sessionService.createExchangeCode({
      userId,
      purpose: "lti_launch",
      ttlSeconds: -5,
    });
    const expiredRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "localhost" },
      payload: { exchangeToken: expired.code },
    });
    expect(expiredRes.statusCode).toBe(401);

    // Bearer auth works with zero cookies and skips CSRF on logout.
    const meRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${body.accessToken}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().principal.username).toBe("ada.lovelace");

    const logoutRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/logout",
      headers: {
        host: "localhost",
        authorization: `Bearer ${body.accessToken}`,
      },
    });
    expect(logoutRes.statusCode).toBe(204);

    // Session is invalidated after logout.
    const afterLogout = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `Bearer ${body.accessToken}`,
      },
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it("enforces CSRF for cookie-backed mutating requests", async () => {
    const { config, dir } = makeTempConfig({ devAuthEnabled: true });
    cleanupDirs.push(dir);

    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const loginRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { role: "teacher", mode: "cookie" },
    });
    expect(loginRes.statusCode).toBe(200);
    const { accessToken, csrfToken } = loginRes.json() as {
      accessToken: string;
      csrfToken: string;
    };
    const cookieHeader = `${SESSION_COOKIE_NAME}=${accessToken}`;

    // GET /auth/me works with cookie and returns csrfToken.
    const meRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: { host: "localhost", cookie: cookieHeader },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().csrfToken).toBe(csrfToken);

    // POST /auth/logout WITHOUT x-csrf-token is rejected with 403.
    const noCsrfLogout = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/logout",
      headers: { host: "localhost", cookie: cookieHeader },
    });
    expect(noCsrfLogout.statusCode).toBe(403);

    // POST /auth/logout WITH valid x-csrf-token succeeds with 204.
    const validCsrfLogout = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/logout",
      headers: {
        host: "localhost",
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
      },
    });
    expect(validCsrfLogout.statusCode).toBe(204);
  });

  it("completes generic OIDC PKCE login + callback, verifies JWT, maps teacher role & syncs course group", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const pubJwk = await exportJWK(publicKey);
    pubJwk.kid = "test-key-1";
    pubJwk.alg = "RS256";
    const localJwks = createLocalJWKSet({ keys: [pubJwk] });

    const issuer = "https://auth.school.example/realms/main";
    const clientId = "oide-client";

    let capturedNonce = "";
    const { config, dir } = makeTempConfig({
      oidcConfig: {
        issuer,
        clientId,
        redirectUri: "http://localhost:5500/api/v2/auth/oidc/callback",
        authorizationEndpoint: `${issuer}/protocol/openid-connect/auth`,
        tokenEndpoint: `${issuer}/protocol/openid-connect/token`,
        jwksUri: `${issuer}/protocol/openid-connect/certs`,
        scopes: ["openid", "profile", "email"],
        groupMapping: {
          teacherGroups: ["/AlleL", "/FS-Inf"],
          schoolAdminGroups: ["/OideAdmin"],
          systemAdminGroups: ["/SysAdmin"],
          groupsClaim: "groups",
        },
      },
    });
    cleanupDirs.push(dir);

    const backend = createApp(config, {
      oidcJwks: localJwks,
      oidcTokenExchanger: async () => {
        const idToken = await new SignJWT({
          sub: "oidc-sub-42",
          preferred_username: "frau.hopper",
          name: "Grace Hopper",
          email: "hopper@school.example",
          nonce: capturedNonce,
          groups: ["/AlleL", "/FS-Inf", "IFGK-Q1"],
        })
          .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
          .setIssuer(issuer)
          .setAudience(clientId)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return { id_token: idToken };
      },
    });
    openApps.push(backend);
    await backend.app.ready();

    // Seed a course + OIDC group dock_binding for "IFGK-Q1".
    const schoolId = backend.sessionService.ensureDefaultSchool();
    const courseId = backend.dbManager.writeTx((db) => {
      const cRes = db
        .prepare(
          "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, '2026-27/if-q1', 'Informatik Q1', '2026/27')",
        )
        .run(schoolId);
      const cid = Number(cRes.lastInsertRowid);
      const pRes = db
        .prepare(
          "INSERT INTO dock_platforms (school_id, dock_kind, name, issuer) VALUES (?, 'oidc', 'Keycloak', ?)",
        )
        .run(schoolId, issuer);
      const pid = Number(pRes.lastInsertRowid);
      db.prepare(
        `INSERT INTO dock_bindings (school_id, platform_id, dock_kind, target_type, target_id, external_context)
         VALUES (?, ?, 'oidc_group', 'course', ?, 'IFGK-Q1')`,
      ).run(schoolId, pid, cid);
      return cid;
    });

    // Step 1: Start OIDC login.
    const loginRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/oidc/login?redirectTo=/courses",
      headers: { host: "localhost" },
    });
    expect(loginRes.statusCode).toBe(302);
    const authUrl = new URL(String(loginRes.headers.location));
    const state = authUrl.searchParams.get("state")!;
    capturedNonce = authUrl.searchParams.get("nonce")!;
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    // Step 2: Callback -> 303 redirect with one-time #code= handoff.
    const cbRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/auth/oidc/callback?code=authcode-123&state=${encodeURIComponent(state)}`,
      headers: { host: "localhost" },
    });
    expect(cbRes.statusCode).toBe(303);
    const location = String(cbRes.headers.location);
    const hashParams = new URLSearchParams(location.split("#")[1] ?? "");
    const exchangeCode = hashParams.get("code")!;
    expect(exchangeCode.length).toBeGreaterThan(16);

    // Step 3: Exchange code -> Bearer token with teacher role + course membership.
    const exRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "localhost" },
      payload: { exchangeToken: exchangeCode },
    });
    expect(exRes.statusCode).toBe(200);
    const exBody = exRes.json() as {
      accessToken: string;
      principal: { schoolRole: string; username: string };
    };
    expect(exBody.principal.schoolRole).toBe("teacher");
    expect(exBody.principal.username).toBe("frau.hopper");

    // Verify course membership synced from OIDC group dock_binding!
    const coursesRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/courses",
      headers: {
        host: "localhost",
        authorization: `Bearer ${exBody.accessToken}`,
      },
    });
    expect(coursesRes.statusCode).toBe(200);
    const courses = coursesRes.json() as Array<{ id: string; role: string }>;
    expect(courses.some((c) => c.id === String(courseId) && c.role === "teacher")).toBe(true);
  });

  it("blocks OIDC open-redirect payloads (/\\evil.com) and fails closed on malformed Authorization + valid cookie", async () => {
    const { sanitizeOidcRedirectPath } = await import("./oidc-adapter.js");
    expect(sanitizeOidcRedirectPath("/\\evil.com")).toBe("/");
    expect(sanitizeOidcRedirectPath("//evil.com/path")).toBe("/");
    expect(sanitizeOidcRedirectPath("https://evil.com")).toBe("/");
    expect(sanitizeOidcRedirectPath("/safe\r\nHeader: injected")).toBe("/");
    expect(sanitizeOidcRedirectPath("/courses?tab=1#top")).toBe(
      "/courses?tab=1#top",
    );

    const { config, dir } = makeTempConfig({ devAuthEnabled: true });
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const loginRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "localhost" },
      payload: { username: "cookie-user", role: "student", mode: "cookie" },
    });
    const { accessToken } = loginRes.json() as { accessToken: string };
    const validCookie = `${SESSION_COOKIE_NAME}=${accessToken}`;

    // Valid cookie alone works (200).
    const okRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: { host: "localhost", cookie: validCookie },
    });
    expect(okRes.statusCode).toBe(200);

    // Malformed Authorization header WITH valid cookie MUST fail closed with 401!
    const badAuth1 = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        cookie: validCookie,
        authorization: "Basic dXNlcjpwYXNz",
      },
    });
    expect(badAuth1.statusCode).toBe(401);

    const badAuth2 = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        cookie: validCookie,
        authorization: "Bearer ",
      },
    });
    expect(badAuth2.statusCode).toBe(401);

    // Lowercase "bearer <token>" is accepted per RFC 6750/9110!
    const lowerBearer = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "localhost",
        authorization: `bearer ${accessToken}`,
      },
    });
    expect(lowerBearer.statusCode).toBe(200);
  });
});
