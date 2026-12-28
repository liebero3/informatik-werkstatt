import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfigFromEnv } from "./config.js";

describe("sandbox origin configuration", () => {
  const productionHosts = {
    OIDE_IDE_HOST: "ide.example.org",
    OIDE_SANDBOX_HOST: "sandbox.example.org",
  };

  it("derives the origin from OIDE_SANDBOX_HOST so that existing .env files keep working", () => {
    expect(loadConfigFromEnv(productionHosts).sandboxOrigin).toBe("https://sandbox.example.org");
    expect(loadConfigFromEnv({}).sandboxOrigin).toBe("http://sandbox.localhost:5500");
  });

  it("derives scheme and port from OIDE_IDE_ORIGIN", () => {
    for (const [ideOrigin, expected] of [
      ["https://ide.example.org:8443", "https://sandbox.example.org:8443"],
      ["http://ide.example.org", "http://sandbox.example.org"],
    ]) {
      expect(
        loadConfigFromEnv({ ...productionHosts, OIDE_IDE_ORIGIN: ideOrigin }).sandboxOrigin,
      ).toBe(expected);
    }
  });

  it("names OIDE_SANDBOX_HOST when no origin can be derived from it", () => {
    expect(() =>
      loadConfigFromEnv({ ...productionHosts, OIDE_SANDBOX_HOST: "sandbox.schüle.example" }),
    ).toThrow(/OIDE_SANDBOX_HOST.*Punycode/);
  });

  it("uses an explicit origin and normalizes a trailing slash", () => {
    const config = loadConfigFromEnv({
      ...productionHosts,
      OIDE_SANDBOX_ORIGIN: "https://sandbox.example.org:8443/",
    });
    expect(config.sandboxOrigin).toBe("https://sandbox.example.org:8443");
  });

  it("stays unset with dev auth, where the IDE host also serves the sandbox", () => {
    expect(loadConfigFromEnv({ OIDE_DEV_AUTH_ENABLED: "1" }).sandboxOrigin).toBeUndefined();
  });

  it("rejects values that are no bare origin or name another host", () => {
    for (const origin of [
      "sandbox.example.org",
      "javascript:alert(1)",
      "https://sandbox.example.org/preview",
      "https://user@sandbox.example.org",
      "https://sandbox.example.org;script-src",
      "https://ide.example.org",
    ]) {
      expect(
        () => loadConfigFromEnv({ ...productionHosts, OIDE_SANDBOX_ORIGIN: origin }),
        origin,
      ).toThrow(/OIDE_SANDBOX_ORIGIN/);
    }
  });
});

describe("production secrets", () => {
  const production = parseEnv(
    readFileSync(path.resolve(import.meta.dirname, "../../../deploy/env.example"), "utf8"),
  );
  const pseudonymSecret = "a3".repeat(32);
  const masterKey = "b4".repeat(32);

  it("refuses the untouched env.example and names both variables, but not their values", () => {
    let message = "";
    try {
      loadConfigFromEnv(production);
    } catch (err: unknown) {
      message = String(err);
    }
    expect(message).toContain("OIDE_PSEUDONYM_SECRET");
    expect(message).toContain("OIDE_AGENT_TOKEN_MASTER_KEY");
    expect(message).toContain("openssl rand -hex 32");
    expect(message).not.toContain("CHANGE_ME");
  });

  it("refuses a missing pseudonym secret and the value from the source code", () => {
    for (const secret of [undefined, "", "  ", "dev-only-insecure-pseudonym-secret"]) {
      expect(
        () =>
          loadConfigFromEnv({
            ...production,
            OIDE_PSEUDONYM_SECRET: secret,
            OIDE_AGENT_TOKEN_MASTER_KEY: masterKey,
          }),
        String(secret),
      ).toThrow(/^OIDE_PSEUDONYM_SECRET must/);
    }
  });

  it("accepts the template once both secrets are replaced", () => {
    const config = loadConfigFromEnv({
      ...production,
      OIDE_PSEUDONYM_SECRET: pseudonymSecret,
      OIDE_AGENT_TOKEN_MASTER_KEY: masterKey,
    });
    expect(config).toMatchObject({ pseudonymSecret, agentTokenMasterKey: masterKey });
  });

  it("still derives a missing master key from the pseudonym secret", () => {
    const config = loadConfigFromEnv({
      NODE_ENV: "production",
      OIDE_PSEUDONYM_SECRET: pseudonymSecret,
    });
    expect(config.agentTokenMasterKey).toBe(`${pseudonymSecret}:agent-token-master-v2`);
  });

  it("refuses dev auth", () => {
    expect(() =>
      loadConfigFromEnv({
        NODE_ENV: "production",
        OIDE_PSEUDONYM_SECRET: pseudonymSecret,
        OIDE_DEV_AUTH_ENABLED: "1",
      }),
    ).toThrow(/OIDE_DEV_AUTH_ENABLED/);
  });

  it("needs no secrets outside production", () => {
    expect(() => loadConfigFromEnv({ OIDE_DEV_AUTH_ENABLED: "1" })).not.toThrow();
  });
});
