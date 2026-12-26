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
