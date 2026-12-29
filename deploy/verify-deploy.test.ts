import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DEPLOY_DIR = import.meta.dirname;
const COMPOSE_TEXT = readFileSync(resolve(DEPLOY_DIR, "docker-compose.yml"), "utf8");
const CADDY_TEXT = readFileSync(resolve(DEPLOY_DIR, "Caddyfile.example"), "utf8");
const ENV_TEXT = readFileSync(resolve(DEPLOY_DIR, "env.example"), "utf8");

describe("deploy/ hardened production templates", () => {
  it("hardens docker-compose.yml container defaults and disables dev auth", () => {
    expect(COMPOSE_TEXT).toMatch(/^\s*read_only:\s*true\s*$/m);
    expect(COMPOSE_TEXT).toMatch(/cap_drop:\s*\n\s*-\s*ALL\b/);
    expect(COMPOSE_TEXT).toMatch(/no-new-privileges:true/);
    expect(COMPOSE_TEXT).toMatch(/\/tmp:rw,noexec,nosuid,size=128m/);
    expect(COMPOSE_TEXT).toMatch(/user:\s*["']?1000:1000["']?/);
    expect(COMPOSE_TEXT).toMatch(/mem_limit:\s*1536m/);
    expect(COMPOSE_TEXT).toMatch(/pids_limit:\s*256/);
    expect(COMPOSE_TEXT).toMatch(/max-size:\s*"10m"\s*\n\s*max-file:\s*"5"/);
    expect(COMPOSE_TEXT).toMatch(/restart:\s*unless-stopped/);
    expect(COMPOSE_TEXT).toMatch(/\/health\/live/);
    expect(COMPOSE_TEXT).toContain("||'localhost'");
    expect(COMPOSE_TEXT).toMatch(/OIDE_DEV_AUTH:\s*["']0["']/);
    expect(COMPOSE_TEXT).toMatch(/OIDE_DEV_AUTH_ENABLED:\s*["']0["']/);
    expect(COMPOSE_TEXT).toContain('OIDE_TRUST_PROXY: "${OIDE_TRUST_PROXY-loopback,uniquelocal}"');
    // Trusting the private range is only safe while the port is not published to the network.
    expect(COMPOSE_TEXT).toMatch(/ports:\s*\n\s*-\s*["']127\.0\.0\.1:5500:5500["']\s*\n(?!\s*-)/);
  });

  it("configures 4-zone Caddyfile with SSE flush_interval -1, HSTS, nosniff, and .map block", () => {
    expect(CADDY_TEXT).toContain("ide.example.org");
    expect(CADDY_TEXT).toContain("embed.example.org");
    expect(CADDY_TEXT).toContain("sandbox.example.org");
    expect(CADDY_TEXT).toMatch(/flush_interval\s+-1/);
    expect(CADDY_TEXT).toContain("Strict-Transport-Security");
    expect(CADDY_TEXT).toContain("X-Content-Type-Options");
    expect(CADDY_TEXT).toContain("nosniff");
    expect(CADDY_TEXT).toMatch(/path\s+\*\.map/);
    expect(CADDY_TEXT).toMatch(/respond\s+@sourcemaps\s+404/);

    // Compression must be enabled on all 3 non-SSE zone handle blocks (ide, embed, sandbox)
    // and strictly omitted from the @sse handle block (which uses flush_interval -1).
    const encodeMatches = CADDY_TEXT.match(/^\s*encode\s+zstd\s+gzip\s*$/gm) ?? [];
    expect(encodeMatches.length).toBe(3);

    const sseBlockMatch = CADDY_TEXT.match(/handle\s+@sse\s*\{[\s\S]*?\n\t\}/);
    expect(sseBlockMatch).not.toBeNull();
    expect(sseBlockMatch?.[0]).toMatch(/flush_interval\s+-1/);
    expect(sseBlockMatch?.[0]).not.toMatch(/\bencode\b/);
  });

  it("documents generic env vars in env.example with dev auth & LTI 1.1 disabled", () => {
    expect(ENV_TEXT).toContain("OIDE_IDE_HOST=ide.example.org");
    expect(ENV_TEXT).toContain("OIDE_EMBED_HOST=embed.example.org");
    expect(ENV_TEXT).toContain("OIDE_SANDBOX_HOST=sandbox.example.org");
    expect(ENV_TEXT).toContain("OIDE_SANDBOX_ORIGIN=https://sandbox.example.org");
    expect(ENV_TEXT).toContain("OIDE_DATA_DIR=/data");
    expect(ENV_TEXT).toMatch(/^OIDE_TRUST_PROXY=loopback,uniquelocal$/m);
    expect(ENV_TEXT).toContain("OIDE_OIDC_ISSUER=https://sso.example.org");
    expect(ENV_TEXT).toContain("OIDE_OIDC_CLIENT_ID=");
    expect(ENV_TEXT).toContain("OIDE_DOCK_LTI11=0");
    expect(ENV_TEXT).not.toContain("OIDE_LTI11_ENABLED=");
    expect(ENV_TEXT).toContain("OIDE_DEV_AUTH=0");
    expect(ENV_TEXT).toContain("OIDE_DEV_AUTH_ENABLED=0");
  });

  it("contains ZERO COEP, ZERO COOP, and ZERO unsafe-eval across all deploy templates", () => {
    for (const content of [COMPOSE_TEXT, CADDY_TEXT, ENV_TEXT]) {
      expect(content).not.toMatch(/Cross-Origin-Embedder-Policy/i);
      expect(content).not.toMatch(/Cross-Origin-Opener-Policy/i);
      expect(content).not.toMatch(/unsafe-eval/i);
    }
  });

  it("contains ZERO leaked private IPs, Tailscale addresses, or real credentials", () => {
    const privateIpPattern =
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/;
    const realHexSecretPattern = /=[0-9a-f]{40,}\b/i;

    for (const content of [COMPOSE_TEXT, CADDY_TEXT, ENV_TEXT]) {
      expect(content).not.toMatch(privateIpPattern);
      expect(content).not.toMatch(realHexSecretPattern);
      expect(content).not.toMatch(/\.ts\.net\b/i);
      expect(content).not.toMatch(/BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/);
    }
  });
});
