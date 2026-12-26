import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./bin.js";

const CURRICULUM = path.join(import.meta.dirname, "../../../curriculum");
const TOKEN = "oidea2_geheim1234567";

describe("oide command line", () => {
  let dir: string;
  let server: Server;
  let api: string;
  let authorization: (string | undefined)[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-bin-"));
    authorization = [];
    server = createServer((request, response) => {
      authorization.push(request.headers.authorization);
      response.writeHead(404).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const cli = async (...args: string[]) => {
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    return { exitCode: await runCli(args, {}), stderr };
  };

  it("rejects a misspelt --dry-run instead of doing the real thing", async () => {
    const sync = await cli("sync", "--dir", CURRICULUM, "--api", api, "--token", TOKEN, "--dryrun");
    expect(sync.exitCode).toBe(2);
    expect(sync.stderr).toContain("--dryrun");
    expect(authorization).toHaveLength(0);

    const target = path.join(dir, "target.db");
    const source = path.join(dir, "legacy.db");
    writeFileSync(source, "");
    const legacy = await cli("import-legacy-db", "--source", source, "--target", target, "--dryrun");
    expect(legacy.exitCode).toBe(2);
    expect(existsSync(target)).toBe(false);

    expect((await cli("pull", "--course", "a/b", "--out", dir, "--force")).exitCode).toBe(2);
    expect((await cli("verify", CURRICULUM, "--strikt")).exitCode).toBe(2);
    expect((await cli("mcp", "--api", api)).exitCode).toBe(2);
  });

  it("rejects missing values and stray arguments without repeating a key", async () => {
    expect((await cli("sync", "--api", api, "--token", "--dry-run")).exitCode).toBe(2);
    expect((await cli("sync", "--dir", "", "--dry-run")).exitCode).toBe(2);
    const stray = await cli("sync", "--api", api, TOKEN);
    expect(stray.exitCode).toBe(2);
    expect(stray.stderr).not.toContain(TOKEN);
    expect(authorization).toHaveLength(0);
  });

  it("reads the agent key from a file", async () => {
    const file = path.join(dir, "agent.key");
    writeFileSync(file, `${TOKEN}\n`);
    await cli("sync", "--dir", CURRICULUM, "--api", api, "--token-file", file);
    await cli("pull", "--course", "a/b", "--out", dir, "--api", api, "--token-file", file);
    expect(authorization).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);

    const twice = await cli("sync", "--api", api, "--token-file", file, "--token", TOKEN);
    expect(twice.exitCode).toBe(2);
    const missing = await cli("sync", "--api", api, "--token-file", path.join(dir, "fehlt"));
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain("ENOENT");
  });

  it("runs when started through a symlink", async () => {
    // As package managers link commands. Needs `pnpm build`.
    const link = path.join(dir, "oide");
    symlinkSync(path.join(import.meta.dirname, "../dist/bin.js"), link);
    const start = (...args: string[]) =>
      new Promise<{ exitCode: unknown; stderr: string }>((resolve) => {
        execFile(process.execPath, [link, ...args], (err, _stdout, stderr) => {
          resolve({ exitCode: err?.code ?? 0, stderr });
        });
      });
    const [help, failed] = await Promise.all([start("--help"), start("verify", dir)]);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toContain("oide ai-batch");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("MANIFEST_NOT_FOUND");
  });
});
