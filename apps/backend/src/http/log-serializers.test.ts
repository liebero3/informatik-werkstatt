import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

const ISSUER = "https://sso.example.org/realms/school";

describe("server log", () => {
  let dir: string;
  let log: string;
  let backend: BackendApp;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-log-test-"));
    log = "";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_TRUST_PROXY: "loopback",
        OIDE_OIDC_ISSUER: ISSUER,
        OIDE_OIDC_CLIENT_ID: "werkstatt",
      }),
      {
        logStream: {
          write: (line) => {
            log += line;
          },
        },
        oidcJwks: createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256" }] }),
        // A token for another client: jose rejects it with an error that carries all its claims.
        oidcTokenExchanger: async () => ({
          id_token: await new SignJWT({ sub: "42", name: "Grace Hopper", email: "g@school.example" })
            .setProtectedHeader({ alg: "RS256" })
            .setIssuer(ISSUER)
            .setAudience("other-client")
            .setExpirationTime("5m")
            .sign(privateKey),
        }),
        registerExtraRoutes: (app) => {
          app.get(
            "/test/failure",
            { config: { policy: { zones: ["ide"], auth: "public" } } },
            async () => {
              throw new Error("write failed", { cause: new Error("disk full") });
            },
          );
        },
      },
    );
    await backend.app.ready();
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (url: string) =>
    backend.app.inject({
      method: "GET",
      url,
      headers: { host: "localhost", "x-forwarded-for": "203.0.113.41" },
    });

  it("names the route of a request but neither IP address, sign-in code nor concrete path", async () => {
    await get("/api/v2/auth/oidc/callback?code=SECRET-CODE&state=SECRET-STATE");
    await get("/api/v2/workspaces/4711");
    await get("/unknown/SECRET-PATH?code=SECRET-CODE");

    expect(log).toContain('"route":"/api/v2/auth/oidc/callback"');
    expect(log).toContain('"statusCode":401');
    expect(log).toContain('"statusCode":404');
    for (const secret of ["203.0.113.41", "127.0.0.1", "SECRET", "4711"]) {
      expect(log).not.toContain(secret);
    }
  });

  it("logs why a school sign-in failed without the name and email from the token", async () => {
    const login = await get("/api/v2/auth/oidc/login");
    const state = new URL(String(login.headers.location)).searchParams.get("state") ?? "";
    const callback = await get(`/api/v2/auth/oidc/callback?code=abc&state=${state}`);

    expect(callback.headers.location).toBe("/app#login_error=failed");
    expect(log).toContain("ERR_JWT_CLAIM_VALIDATION_FAILED");
    expect(log).not.toContain("Hopper");
    expect(log).not.toContain("g@school.example");
  });

  it("keeps message, stack and cause of a server error", async () => {
    expect((await get("/test/failure")).statusCode).toBe(500);
    expect(log).toContain("write failed");
    expect(log).toContain("log-serializers.test.ts");
    expect(log).toContain("disk full");
  });

  it("names the reason when another server refuses the connection", () => {
    // This is how fetch reports it: the cause has no message, only a code.
    const cause = Object.assign(new AggregateError([]), {
      code: "ECONNREFUSED",
      extra: "g@school.example",
    });
    backend.app.log.error({ err: new TypeError("fetch failed", { cause }) }, "refused");
    expect(log).toContain("ECONNREFUSED");
    expect(log).not.toContain("g@school.example");
  });

  it("logs a thrown value that is not an Error", () => {
    backend.app.log.error({ err: null }, "nothing thrown");
    backend.app.log.error({ err: "just text" }, "text thrown");
    expect(log).toContain("nothing thrown");
    expect(log).toContain("just text");
  });
});
