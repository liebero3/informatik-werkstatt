import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv, type BackendConfig } from "../config.js";
import { computeOAuth1aSignature } from "./lti11/lti11-dock.js";

function makeTempConfig(
  envOverrides: Record<string, string> = {},
  configOverrides: Partial<BackendConfig> = {},
): { readonly config: BackendConfig; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-lti-test-"));
  const base = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.test.local",
    OIDE_IDE_ORIGIN: "https://ide.test.local",
    OIDE_EMBED_HOST: "embed.test.local",
    OIDE_SANDBOX_HOST: "sandbox.test.local",
    OIDE_LOG_LEVEL: "silent",
    ...envOverrides,
  });
  return {
    dir,
    config: { ...base, ...configOverrides },
  };
}

describe("Hexagonal LMS Docks (LTI 1.3 Advantage & Isolated LTI 1.1 Compat)", () => {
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

  it("completes LTI 1.3 login -> RS256 launch -> nonce replay rejection -> strict role separation -> cookieless Bearer exchange", async () => {
    // Generate deterministic offline RSA keypair representing Moodle's platform JWKS.
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const publicJwk = await exportJWK(publicKey);
    const localJwks = createLocalJWKSet({
      keys: [{ ...publicJwk, kid: "moodle-test-key-1", alg: "RS256", use: "sig" }],
    });

    const { config, dir } = makeTempConfig();
    cleanupDirs.push(dir);
    const backend = createApp(config, {
      lti13JwksResolver: () => localJwks,
    });
    openApps.push(backend);
    await backend.app.ready();

    // 1. /.well-known/jwks.json serves tool's active RS256 public JWK.
    const jwksRes = await backend.app.inject({
      method: "GET",
      url: "/.well-known/jwks.json",
      headers: { host: "ide.test.local" },
    });
    expect(jwksRes.statusCode).toBe(200);
    const jwksBody = jwksRes.json<{ keys: Array<{ kty: string; alg: string; kid: string }> }>();
    expect(jwksBody.keys.length).toBeGreaterThanOrEqual(1);
    expect(jwksBody.keys[0]?.kty).toBe("RSA");
    expect(jwksBody.keys[0]?.alg).toBe("RS256");

    // Register LTI 1.3 platform in dock_platforms (0 LMS columns in core tables!).
    const schoolId = backend.sessionService.ensureDefaultSchool();
    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, enabled
         ) VALUES (?, 'lti13', 'Moodle Test', 'https://moodle.school.local', 'oide-client-1', 'dep-1', ?, 1)`,
      ).run(
        schoolId,
        JSON.stringify({
          authEndpoint: "https://moodle.school.local/mod/lti/auth.php",
          jwksUri: "https://moodle.school.local/mod/lti/certs.php",
        }),
      );
      // The course and its assignment exist beforehand; a launch never creates assignments (#182).
      const course = db
        .prepare(
          `INSERT INTO courses (school_id, slug, title, school_year)
           VALUES (?, 'lti/if-q1-gk1', 'Informatik Q1 GK1', '2026/27')`,
        )
        .run(schoolId);
      db.prepare(
        `INSERT INTO dock_bindings (
           school_id, platform_id, dock_kind, target_type, target_id, external_context
         ) SELECT ?, id, 'lti13', 'course', ?, 'moodle-ctx-99' FROM dock_platforms`,
      ).run(schoolId, course.lastInsertRowid);
      db.prepare(
        `INSERT INTO assignments (school_id, course_id, slug, title, kind)
         VALUES (?, ?, 'q1-db/instahub-u1', 'Instahub Join Übung', 'sql')`,
      ).run(schoolId, course.lastInsertRowid);
    }, "test:seed-lti13-platform");

    // 2. OIDC third-party initiated login saves single-use state + nonce.
    const loginRes = await backend.app.inject({
      method: "GET",
      url:
        "/dock/lti13/login?iss=" +
        encodeURIComponent("https://moodle.school.local") +
        "&login_hint=user-42&client_id=oide-client-1&target_link_uri=" +
        encodeURIComponent("https://ide.test.local/dock/lti13/launch"),
      headers: { host: "ide.test.local" },
    });
    expect(loginRes.statusCode).toBe(302);
    const authRedirect = new URL(loginRes.headers.location as string);
    expect(authRedirect.origin).toBe("https://moodle.school.local");
    const state = authRedirect.searchParams.get("state")!;
    const nonce = authRedirect.searchParams.get("nonce")!;
    expect(state.length).toBeGreaterThan(10);
    expect(nonce.length).toBeGreaterThan(10);

    // 3. Platform signs RS256 id_token with TeachingAssistant role & canonical slug custom claims.
    const idToken = await new SignJWT({
      nonce,
      name: "Tim Tutor",
      preferred_username: "tim.tutor",
      email: "tim.tutor@school.local",
      "https://purl.imsglobal.org/spec/lti/claim/message_type":
        "LtiResourceLinkRequest",
      "https://purl.imsglobal.org/spec/lti/claim/version": "1.3.0",
      "https://purl.imsglobal.org/spec/lti/claim/deployment_id": "dep-1",
      "https://purl.imsglobal.org/spec/lti/claim/roles": [
        "http://purl.imsglobal.org/vocab/lis/v2/membership#TeachingAssistant",
      ],
      "https://purl.imsglobal.org/spec/lti/claim/context": {
        id: "moodle-ctx-99",
        label: "IF-Q1-GK1",
        title: "Informatik Q1 GK1",
      },
      "https://purl.imsglobal.org/spec/lti/claim/resource_link": {
        id: "moodle-rl-555",
        title: "Instahub Join Übung",
      },
      "https://purl.imsglobal.org/spec/lti/claim/custom": {
        assignment_slug: "q1-db/instahub-u1",
        template_slug: "q1-db/instahub-u1",
        module_kind: "sql",
      },
    })
      .setProtectedHeader({ alg: "RS256", kid: "moodle-test-key-1" })
      .setIssuer("https://moodle.school.local")
      .setSubject("moodle-sub-42")
      .setAudience("oide-client-1")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    // 4. Launch succeeds with 303 to /app/dock-handoff#code=... and ZERO Set-Cookie headers!
    const launchRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: {
        host: "ide.test.local",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ id_token: idToken, state }).toString(),
    });
    expect(launchRes.statusCode).toBe(303);
    expect(launchRes.headers["set-cookie"]).toBeUndefined();
    const location = launchRes.headers.location as string;
    expect(location.startsWith("/app/dock-handoff#code=")).toBe(true);

    // 5. Replaying the same state/nonce MUST be rejected (401)!
    const replayRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: {
        host: "ide.test.local",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ id_token: idToken, state }).toString(),
    });
    expect(replayRes.statusCode).toBe(401);

    // 6. Exchange one-time code for Bearer oides_... with 0 cookies!
    const fragment = new URLSearchParams(location.split("#")[1]!);
    const code = fragment.get("code")!;
    const courseId = Number.parseInt(fragment.get("course")!, 10);
    const assignmentId = Number.parseInt(fragment.get("assignment")!, 10);
    expect(fragment.get("slug")).toBe("q1-db/instahub-u1");
    // The web shell only follows `next`; without it every launch ends on the start page.
    expect(fragment.get("next")).toBe("/app/kurs/lti%2Fif-q1-gk1/q1-db%2Finstahub-u1");

    const exchangeRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "ide.test.local" },
      payload: { exchangeToken: code },
    });
    expect(exchangeRes.statusCode).toBe(200);
    expect(exchangeRes.headers["set-cookie"]).toBeUndefined();
    const exchanged = exchangeRes.json<{
      accessToken: string;
      principal: { userId: string; schoolRole: string; authMethod: string };
    }>();
    expect(exchanged.accessToken.startsWith("oides_")).toBe(true);
    expect(exchanged.principal.authMethod).toBe("lti13");

    // STRICT ROLE SEPARATION: TeachingAssistant stays global 'student', course-local 'tutor'!
    expect(exchanged.principal.schoolRole).toBe("student");
    const membership = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(courseId, Number.parseInt(exchanged.principal.userId, 10)) as
        | { role: string }
        | undefined;
    });
    expect(membership?.role).toBe("tutor");

    // Verify canonical slug & dock_bindings (0 LMS columns in core tables!).
    const binding = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT target_id FROM dock_bindings WHERE target_type = 'assignment' AND external_resource = 'moodle-rl-555'",
        )
        .get() as { target_id: number } | undefined;
    });
    expect(binding?.target_id).toBe(assignmentId);

    // Bearer token works on /api/v2/auth/me with 0 cookies!
    const meRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/auth/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${exchanged.accessToken}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
  });

  it("verifies LTI 1.1 OAuth 1.0a HMAC-SHA1 with legacyAliasHosts, rejects replay & bad sig, enforces role separation, and disables cleanly via OIDE_DOCK_LTI11=0", async () => {
    const { config, dir } = makeTempConfig({
      APP_LEGACY_ALIAS_HOSTS: "online-ide.luisen-gym.de",
      OIDE_DOCK_LTI11: "1",
    });
    cleanupDirs.push(dir);
    const backend = createApp(config);
    openApps.push(backend);
    await backend.app.ready();

    const schoolId = backend.sessionService.ensureDefaultSchool();
    const consumerKey = "moodle-luisen-key";
    const consumerSecret = "super-secret-lti11-key";

    backend.dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, secret_enc, enabled
         ) VALUES (?, 'lti11', 'Moodle Legacy', 'https://moodle.luisen-gym.de', ?, '', ?, 1)`,
      ).run(schoolId, consumerKey, consumerSecret);
    }, "test:seed-lti11-platform");

    const nowSec = String(Math.floor(Date.now() / 1000));
    const baseParams: Record<string, string> = {
      lti_message_type: "basic-lti-launch-request",
      lti_version: "LTI-1p0",
      oauth_consumer_key: consumerKey,
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: nowSec,
      oauth_nonce: "unique-nonce-abc-123",
      oauth_version: "1.0",
      user_id: "lti11-user-77",
      ext_user_username: "clara.ta",
      lis_person_name_full: "Clara ContentDev",
      roles: "ContentDeveloper,TeachingAssistant",
      context_id: "legacy-ctx-1",
      context_label: "Aufgabe",
      context_title: "Informatik Q2",
      resource_link_id: "legacy-rl-42",
      resource_link_title: "Automaten Aufgabe 1",
      custom_template: "q2-automata/dea-u1",
      custom_fortsetzen: "q2-automata/intro",
      custom_typ: "automata",
    };

    // Sign against the legacy alias host URL (online-ide.luisen-gym.de)!
    const legacyUrl = "https://online-ide.luisen-gym.de/dock/lti11/launch";
    const validSignature = computeOAuth1aSignature(
      "POST",
      legacyUrl,
      baseParams,
      consumerSecret,
    );

    // 1. Invalid signature is rejected (401).
    const badSigRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch",
      headers: {
        host: "online-ide.luisen-gym.de",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        ...baseParams,
        oauth_signature: "INVALID_SIGNATURE==",
      }).toString(),
    });
    expect(badSigRes.statusCode).toBe(401);

    // 2. Valid signature against legacyAliasHost succeeds (303, 0 cookies)!
    const okRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch",
      headers: {
        host: "online-ide.luisen-gym.de",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        ...baseParams,
        oauth_signature: validSignature,
      }).toString(),
    });
    expect(okRes.statusCode).toBe(303);
    expect(okRes.headers["set-cookie"]).toBeUndefined();
    const location = okRes.headers.location as string;
    expect(location.startsWith("/app/dock-handoff#code=")).toBe(true);

    // 3. Replaying the same nonce is rejected (401)!
    const replayRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch",
      headers: {
        host: "online-ide.luisen-gym.de",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        ...baseParams,
        oauth_signature: validSignature,
      }).toString(),
    });
    expect(replayRes.statusCode).toBe(401);

    // 4. Verify strict role separation: ContentDeveloper/TeachingAssistant -> global 'student', course-local 'tutor'!
    const fragment = new URLSearchParams(location.split("#")[1]!);
    // The course slug contains "aufgabe", which must not be mistaken for a path separator.
    expect(fragment.get("next")).toBe("/app/kurs/lti%2Faufgabe/q2-automata%2Fdea-u1");
    const exchangeRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: "ide.test.local" },
      payload: { exchangeToken: fragment.get("code")! },
    });
    expect(exchangeRes.statusCode).toBe(200);
    const exchanged = exchangeRes.json<{
      principal: { userId: string; schoolRole: string; authMethod: string };
    }>();
    expect(exchanged.principal.schoolRole).toBe("student");
    expect(exchanged.principal.authMethod).toBe("lti11");

    const courseId = Number.parseInt(fragment.get("course")!, 10);
    const mem = backend.dbManager.read((db) => {
      return db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(courseId, Number.parseInt(exchanged.principal.userId, 10)) as
        | { role: string }
        | undefined;
    });
    expect(mem?.role).toBe("tutor");

    // 5. When OIDE_DOCK_LTI11=0, /dock/lti11/launch returns 404!
    const { config: disabledCfg, dir: disabledDir } = makeTempConfig({
      OIDE_DOCK_LTI11: "0",
    });
    cleanupDirs.push(disabledDir);
    const disabledBackend = createApp(disabledCfg);
    openApps.push(disabledBackend);
    await disabledBackend.app.ready();

    const disabledRes = await disabledBackend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch",
      headers: {
        host: "ide.test.local",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        ...baseParams,
        oauth_signature: validSignature,
      }).toString(),
    });
    expect(disabledRes.statusCode).toBe(404);
  });

  it("enforces LTI 1.3 azp/deployment_id/ambiguous-login, RFC 5849 query+dup params & https-only, Stage-3 anti-takeover, and locked account rejection", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const publicJwk = await exportJWK(publicKey);
    const localJwks = createLocalJWKSet({
      keys: [{ ...publicJwk, kid: "k-sec", alg: "RS256", use: "sig" }],
    });

    const { config, dir } = makeTempConfig({
      APP_LEGACY_ALIAS_HOSTS: "online-ide.luisen-gym.de",
    });
    cleanupDirs.push(dir);
    const backend = createApp(config, { lti13JwksResolver: () => localJwks });
    openApps.push(backend);
    await backend.app.ready();

    const schoolId = backend.sessionService.ensureDefaultSchool();
    backend.dbManager.writeTx((db) => {
      // Untrusted LTI 1.3 platform (trusted_federation = 0)
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, trusted_federation, enabled
         ) VALUES (?, 'lti13', 'Untrusted LMS', 'https://untrusted.lms.local', 'untrusted-client', 'dep-u', ?, 0, 1)`,
      ).run(
        schoolId,
        JSON.stringify({
          authEndpoint: "https://untrusted.lms.local/auth",
          jwksUri: "https://untrusted.lms.local/jwks",
        }),
      );

      // Two trusted platforms sharing issuer https://shared.lms.local (tests ambiguous login)
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, trusted_federation, enabled
         ) VALUES
           (?, 'lti13', 'Trusted A', 'https://shared.lms.local', 'client-a', 'dep-a', ?, 1, 1),
           (?, 'lti13', 'Trusted B', 'https://shared.lms.local', 'client-b', 'dep-b', ?, 1, 1)`,
      ).run(
        schoolId,
        JSON.stringify({
          authEndpoint: "https://shared.lms.local/auth",
          jwksUri: "https://shared.lms.local/jwks",
        }),
        schoolId,
        JSON.stringify({
          authEndpoint: "https://shared.lms.local/auth",
          jwksUri: "https://shared.lms.local/jwks",
        }),
      );

      // LTI 1.1 platform for RFC 5849 query + duplicate params test
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, secret_enc, enabled
         ) VALUES (?, 'lti11', 'LTI11 Sec', 'https://lti11.sec.local', 'sec-key', '', 'sec-secret', 1)`,
      ).run(schoolId);
    }, "test:seed-sec-platforms");

    // 1. Ambiguous /login without client_id when 2 platforms share issuer -> 400!
    const ambigLogin = await backend.app.inject({
      method: "GET",
      url:
        "/dock/lti13/login?iss=" +
        encodeURIComponent("https://shared.lms.local") +
        "&login_hint=u1",
      headers: { host: "ide.test.local" },
    });
    expect(ambigLogin.statusCode).toBe(400);

    // Helper for LTI 1.3 login state/nonce
    const startLogin = async (iss: string, clientId: string) => {
      const r = await backend.app.inject({
        method: "GET",
        url: `/dock/lti13/login?iss=${encodeURIComponent(iss)}&client_id=${encodeURIComponent(clientId)}&login_hint=h1`,
        headers: { host: "ide.test.local" },
      });
      expect(r.statusCode).toBe(302);
      const u = new URL(r.headers.location as string);
      return { state: u.searchParams.get("state")!, nonce: u.searchParams.get("nonce")! };
    };

    // 2. Multi-aud without matching azp -> 401!
    const sAzp = await startLogin("https://shared.lms.local", "client-a");
    const badAzpToken = await new SignJWT({
      nonce: sAzp.nonce,
      azp: "some-other-client",
      "https://purl.imsglobal.org/spec/lti/claim/message_type": "LtiResourceLinkRequest",
      "https://purl.imsglobal.org/spec/lti/claim/version": "1.3.0",
      "https://purl.imsglobal.org/spec/lti/claim/deployment_id": "dep-a",
      "https://purl.imsglobal.org/spec/lti/claim/roles": [],
    })
      .setProtectedHeader({ alg: "RS256", kid: "k-sec" })
      .setIssuer("https://shared.lms.local")
      .setSubject("sub-azp")
      .setAudience(["client-a", "other-aud"])
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const badAzpRes = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ id_token: badAzpToken, state: sAzp.state }).toString(),
    });
    expect(badAzpRes.statusCode).toBe(401);

    // 3. Stage-3 Pre-Account-Takeover Prevention:
    // Untrusted platform (trusted_federation=0) launches first with teacher's email.
    const sUntrusted = await startLogin("https://untrusted.lms.local", "untrusted-client");
    const untrustedToken = await new SignJWT({
      nonce: sUntrusted.nonce,
      email: "teacher@luisen-gym.de",
      "https://purl.imsglobal.org/spec/lti/claim/message_type": "LtiResourceLinkRequest",
      "https://purl.imsglobal.org/spec/lti/claim/version": "1.3.0",
      "https://purl.imsglobal.org/spec/lti/claim/deployment_id": "dep-u",
      "https://purl.imsglobal.org/spec/lti/claim/roles": [],
      "https://purl.imsglobal.org/spec/lti/claim/context": { id: "ctx-u" },
    })
      .setProtectedHeader({ alg: "RS256", kid: "k-sec" })
      .setIssuer("https://untrusted.lms.local")
      .setSubject("attacker-sub")
      .setAudience("untrusted-client")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const untrustedLaunch = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ id_token: untrustedToken, state: sUntrusted.state }).toString(),
    });
    expect(untrustedLaunch.statusCode).toBe(303);

    // Now trusted platform (trusted_federation=1) launches with the SAME email ->
    // MUST NOT link to the untrusted user!
    const sTrusted = await startLogin("https://shared.lms.local", "client-a");
    const trustedToken = await new SignJWT({
      nonce: sTrusted.nonce,
      email: "teacher@luisen-gym.de",
      email_verified: true,
      "https://purl.imsglobal.org/spec/lti/claim/message_type": "LtiResourceLinkRequest",
      "https://purl.imsglobal.org/spec/lti/claim/version": "1.3.0",
      "https://purl.imsglobal.org/spec/lti/claim/deployment_id": "dep-a",
      "https://purl.imsglobal.org/spec/lti/claim/roles": [],
      "https://purl.imsglobal.org/spec/lti/claim/context": { id: "ctx-a" },
    })
      .setProtectedHeader({ alg: "RS256", kid: "k-sec" })
      .setIssuer("https://shared.lms.local")
      .setSubject("real-teacher-sub")
      .setAudience("client-a")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const trustedLaunch = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ id_token: trustedToken, state: sTrusted.state }).toString(),
    });
    expect(trustedLaunch.statusCode).toBe(303);
    // A launch without an assignment has no target page.
    const trustedFragment = new URLSearchParams(String(trustedLaunch.headers.location).split("#")[1]!);
    expect(trustedFragment.get("next")).toBeNull();

    const userIds = backend.dbManager.read((db) => {
      return db
        .prepare("SELECT id FROM users WHERE email = 'teacher@luisen-gym.de'")
        .all() as Array<{ id: number }>;
    });
    expect(userIds.length).toBe(2);

    // 4. Locked user account rejected with 403!
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "UPDATE users SET is_locked = 1 WHERE id = (SELECT user_id FROM external_identities WHERE external_subject = 'real-teacher-sub')",
      ).run();
    }, "test:lock-user");

    const sLocked = await startLogin("https://shared.lms.local", "client-a");
    const lockedToken = await new SignJWT({
      nonce: sLocked.nonce,
      "https://purl.imsglobal.org/spec/lti/claim/message_type": "LtiResourceLinkRequest",
      "https://purl.imsglobal.org/spec/lti/claim/version": "1.3.0",
      "https://purl.imsglobal.org/spec/lti/claim/deployment_id": "dep-a",
      "https://purl.imsglobal.org/spec/lti/claim/roles": [],
      "https://purl.imsglobal.org/spec/lti/claim/context": { id: "ctx-a" },
    })
      .setProtectedHeader({ alg: "RS256", kid: "k-sec" })
      .setIssuer("https://shared.lms.local")
      .setSubject("real-teacher-sub")
      .setAudience("client-a")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const lockedLaunch = await backend.app.inject({
      method: "POST",
      url: "/dock/lti13/launch",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ id_token: lockedToken, state: sLocked.state }).toString(),
    });
    expect(lockedLaunch.statusCode).toBe(403);

    // 5. LTI 1.1 RFC 5849: query params + duplicate form keys + strict https-only on prod host!
    const ts = String(Math.floor(Date.now() / 1000));
    const pairs: Array<[string, string]> = [
      ["from_query", "yes"],
      ["lti_message_type", "basic-lti-launch-request"],
      ["lti_version", "LTI-1p0"],
      ["oauth_consumer_key", "sec-key"],
      ["oauth_signature_method", "HMAC-SHA1"],
      ["oauth_timestamp", ts],
      ["oauth_nonce", "dup-nonce-1"],
      ["oauth_version", "1.0"],
      ["user_id", "u-rfc5849"],
      ["context_id", "ctx-rfc5849"],
      ["dup_key", "val2"],
      ["dup_key", "val1"],
    ];
    const httpsBaseUrl = "https://ide.test.local/dock/lti11/launch";
    const sigHttps = computeOAuth1aSignature("POST", httpsBaseUrl, pairs, "sec-secret");
    const sigHttp = computeOAuth1aSignature(
      "POST",
      "http://ide.test.local/dock/lti11/launch",
      pairs,
      "sec-secret",
    );

    const formBodyFor = (sig: string) => {
      const sp = new URLSearchParams();
      for (const [k, v] of pairs) {
        if (k !== "from_query") sp.append(k, v);
      }
      sp.append("oauth_signature", sig);
      return sp.toString();
    };

    // http:// signature on non-localhost host MUST be rejected (401)!
    const httpRejected = await backend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch?from_query=yes",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: formBodyFor(sigHttp),
    });
    expect(httpRejected.statusCode).toBe(401);

    // https:// signature including query + duplicate keys MUST succeed (303)!
    const httpsOk = await backend.app.inject({
      method: "POST",
      url: "/dock/lti11/launch?from_query=yes",
      headers: { host: "ide.test.local", "content-type": "application/x-www-form-urlencoded" },
      payload: formBodyFor(sigHttps),
    });
    expect(httpsOk.statusCode).toBe(303);
  });
});
