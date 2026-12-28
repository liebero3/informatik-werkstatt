import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SQL_SOURCE } from "@oide/edu-modules/meta";
import { createApp, type BackendApp, type CreateAppOverrides } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { WorkerSlotQueue } from "../grader/worker-slot-queue.js";
import { SlidingWindowRateLimiter } from "./sql.js";

function createTestBackend(
  overrides?: CreateAppOverrides,
  env?: Readonly<Record<string, string>>,
): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-sql-route-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.school.test",
    OIDE_CONTROL_HOST: "control.school.test",
    OIDE_EMBED_HOST: "embed.school.test",
    OIDE_SANDBOX_HOST: "sandbox.school.test",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
    ...env,
  });
  return { backend: createApp(config, overrides), dir };
}

describe("Isolated SQL Execution Routes (/api/v2/sql/execute & /api/v2/embed/sql/execute)", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function loginStudent(backend: BackendApp): Promise<string> {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "ide.school.test" },
      payload: { username: "q1-student", role: "student" },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { accessToken: string }).accessToken;
  }

  async function runInstahubQuery(
    backend: BackendApp,
    token: string,
    sql: string,
  ): Promise<Array<Record<string, unknown>>> {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers: { host: "ide.school.test", authorization: `Bearer ${token}` },
      payload: { sql, dataset: "instahub" },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { result: { rows: Array<Record<string, unknown>> } }).result.rows;
  }

  it("executes a Q1 instahub JOIN query in the isolated lockdown worker and returns schema, steps, and result", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const token = await loginStudent(backend);
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${token}`,
      },
      payload: {
        sql: `
          SELECT u.username, COUNT(l.post_id) AS like_count
          FROM users u
          JOIN posts p ON p.user_id = u.id
          LEFT JOIN likes l ON l.post_id = p.id
          WHERE u.grade_level = 'Q1'
          GROUP BY u.username
          ORDER BY like_count DESC
        `,
        profile: "abitur-nrw",
        dataset: "instahub",
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      profileDiagnostics: unknown[];
      schema: { tables: Array<{ name: string; foreignKeys: unknown[] }> };
      steps: Array<{ stage: string; rowCount: number }>;
      result: {
        columns: string[];
        rows: Array<Record<string, unknown>>;
        rowCount: number;
        truncated: boolean;
        error?: string;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.profileDiagnostics).toHaveLength(0);
    expect(body.result.error).toBeUndefined();
    expect(body.result.columns).toEqual(["username", "like_count"]);
    expect(body.result.rowCount).toBe(4);
    expect(body.result.rows[0]?.["username"]).toBe("ada_l");
    expect(body.result.rows[0]?.["like_count"]).toBe(4);

    // Schema contains all 4 instahub tables with FKs
    const tableNames = body.schema.tables.map((t) => t.name).sort();
    expect(tableNames).toEqual(["follows", "likes", "posts", "users"]);
    const postsTable = body.schema.tables.find((t) => t.name === "posts");
    expect(postsTable?.foreignKeys.length).toBeGreaterThanOrEqual(1);

    // QueryStepper captured intermediate stages
    const stages = body.steps.map((s) => s.stage);
    expect(stages).toEqual(["from_join", "where", "group_by", "select", "order_limit"]);
  });

  it("shows the LEFT JOIN practice effect on the starter query: one Q1 person has no likes", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const token = await loginStudent(backend);

    const run = (sql: string) => runInstahubQuery(backend, token, sql);

    const leftJoin = await run(DEFAULT_SQL_SOURCE);
    const innerJoin = await run(DEFAULT_SQL_SOURCE.replace("LEFT JOIN likes", "JOIN likes"));
    const countStar = await run(DEFAULT_SQL_SOURCE.replace("COUNT(l.post_id)", "COUNT(*)"));

    expect(leftJoin).toHaveLength(4);
    expect(leftJoin.at(-1)).toEqual({ username: "katherine_j", likes: 0 });
    expect(innerJoin).toEqual(leftJoin.slice(0, -1));
    expect(countStar.find((row) => row["username"] === "katherine_j")?.["likes"]).toBe(1);

    // The Klasse 6 task switches to another grade level, which must not come back empty.
    for (const grade of ["EF", "Q2"]) {
      const rows = await run(DEFAULT_SQL_SOURCE.replace("'Q1'", `'${grade}'`));
      expect(rows.length, grade).toBeGreaterThan(0);
    }
  });

  it("keeps an account without posts, so the curriculum task shows LEFT JOIN against JOIN", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const token = await loginStudent(backend);
    const solution = readFileSync(
      new URL(
        "../../../../curriculum/q1-sql/instahub-top-user/solution/query.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const innerJoinSql = solution.replace("LEFT JOIN posts", "JOIN posts");
    expect(innerJoinSql).not.toBe(solution);

    const run = (sql: string) => runInstahubQuery(backend, token, sql);

    const leftJoin = await run(solution);
    const innerJoin = await run(innerJoinSql);

    expect(leftJoin).toHaveLength(7);
    expect(leftJoin.at(-1)).toEqual({ username: "konrad_z", post_count: 0 });
    expect(innerJoin).toEqual(leftJoin.slice(0, -1));
  });

  it("blocks hostile SQL (ATTACH DATABASE, VACUUM INTO) and kills infinite recursive CTE without crashing Fastify", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const token = await loginStudent(backend);
    const headers = {
      host: "ide.school.test",
      authorization: `Bearer ${token}`,
    };

    // 1. ATTACH DATABASE
    const attachRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers,
      payload: {
        sql: "ATTACH DATABASE '/tmp/pwn.db' AS pwn;",
        profile: "abitur-nrw",
      },
    });
    expect(attachRes.statusCode).toBe(200);
    const attachBody = attachRes.json() as {
      ok: boolean;
      profileDiagnostics: Array<{ code: string }>;
      result: { error?: string };
    };
    expect(attachBody.profileDiagnostics.some((d) => d.code === "S005")).toBe(true);
    expect(attachBody.result.error).toBeTruthy();

    // 2. VACUUM INTO
    const vacuumRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers,
      payload: {
        sql: "VACUUM INTO '/tmp/pwn-vacuum.db';",
        profile: "sqlite-standard",
      },
    });
    expect(vacuumRes.statusCode).toBe(200);
    const vacuumBody = vacuumRes.json() as {
      result: { error?: string };
    };
    expect(vacuumBody.result.error).toBeTruthy();

    // 3. Infinite recursive CTE -> killed by Parent SIGKILL watchdog
    const cteRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers,
      payload: {
        sql: "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf;",
        profile: "sqlite-standard",
      },
    });
    expect(cteRes.statusCode).toBe(200);
    const cteBody = cteRes.json() as {
      ok: boolean;
      errorCode?: string;
      result: { error?: string };
    };
    expect(cteBody.ok).toBe(false);
    expect(cteBody.errorCode).toBe("timeout");
    expect(cteBody.result.error).toContain("SIGKILL");

    // 4. Main Fastify server remains completely healthy after hostile queries
    const healthRes = await backend.app.inject({
      method: "GET",
      url: "/health/ready",
      headers: { host: "ide.school.test" },
    });
    expect(healthRes.statusCode).toBe(200);

    const followUp = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers,
      payload: { sql: "SELECT COUNT(*) AS n FROM users;" },
    });
    expect(followUp.statusCode).toBe(200);
    expect((followUp.json() as { result: { rows: Array<{ n: number }> } }).result.rows[0]?.n).toBe(7);
  }, 15_000);

  it("enforces Zone 1 auth (401 unauthenticated, 404 on embedHost) and Zone 3 cookieless execution (0 Set-Cookie)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Zone 1 requires authentication -> 401 when unauthenticated
    const unauthRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers: { host: "ide.school.test" },
      payload: { sql: "SELECT 1;" },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Zone 1 endpoint is blocked (404) on Zone 3 embedHost
    const crossZoneRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 1;" },
    });
    expect(crossZoneRes.statusCode).toBe(404);

    // Zone 3 cookieless endpoint works with 0 cookies and NEVER emits Set-Cookie
    const embedRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: {
        sql: "SELECT username FROM users ORDER BY id ASC LIMIT 2;",
        profile: "abitur-nrw",
      },
    });
    expect(embedRes.statusCode).toBe(200);
    expect(embedRes.headers["set-cookie"]).toBeUndefined();
    const embedBody = embedRes.json() as {
      ok: boolean;
      result: { rows: Array<{ username: string }> };
      schema: { tables: unknown[] };
    };
    expect(embedBody.ok).toBe(true);
    expect(embedBody.result.rows.map((r) => r.username)).toEqual(["ada_l", "alan_t"]);
    expect(embedBody.schema.tables).toHaveLength(4);
  });

  it("serves 30 simultaneous IDE queries from one class without a single 503", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const token = await loginStudent(backend);

    const responses = await Promise.all(
      Array.from({ length: 30 }, () =>
        backend.app.inject({
          method: "POST",
          url: "/api/v2/sql/execute",
          headers: { host: "ide.school.test", authorization: `Bearer ${token}` },
          payload: { sql: "SELECT COUNT(*) AS n FROM users;" },
        }),
      ),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(30).fill(200));
    expect(responses.every((r) => (r.json() as { ok: boolean }).ok)).toBe(true);
  }, 30_000);

  it("supports custom bounded seedSql and rejects oversized seedSql (> 64 KiB)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const okCustom = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: {
        seedSql: "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO items VALUES (1, 'Buch');",
        sql: "SELECT title FROM items;",
      },
    });
    expect(okCustom.statusCode).toBe(200);
    expect((okCustom.json() as { result: { rows: Array<{ title: string }> } }).result.rows[0]?.title).toBe("Buch");

    const tooLarge = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: {
        seedSql: "A".repeat(65_537),
        sql: "SELECT 1;",
      },
    });
    expect(tooLarge.statusCode).toBe(400);
  });

  it("enforces SlidingWindowRateLimiter hit limits and hard maxEntries cap under > maxEntries distinct keys", () => {
    const limiter = new SlidingWindowRateLimiter(2, 10_000, 16);
    const t0 = 1_000_000;

    // Hit limit per key
    expect(limiter.allow("ip-hot", t0)).toBe(true);
    expect(limiter.allow("ip-hot", t0 + 100)).toBe(true);
    expect(limiter.allow("ip-hot", t0 + 200)).toBe(false);
    // Allowed again once window slides past
    expect(limiter.allow("ip-hot", t0 + 10_500)).toBe(true);

    // Flood with 100 distinct keys (> maxEntries = 16): size must NEVER exceed 16
    for (let i = 0; i < 100; i += 1) {
      expect(limiter.allow(`ip-flood-${i}`, t0 + 20_000 + i)).toBe(true);
      expect(limiter.size).toBeLessThanOrEqual(16);
    }
    expect(limiter.size).toBe(16);
  });

  it("enforces Zone 3 embed HTTP 429 rate limiting", async () => {
    const { backend, dir } = createTestBackend({
      sqlRoutes: {
        embedRateLimitMax: 2,
        embedRateLimitWindowMs: 60_000,
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const r1 = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 1;" },
    });
    const r2 = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 2;" },
    });
    const r3 = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 3;" },
    });

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(429);
    expect((r3.json() as { code: string }).code).toBe("rate_limited");
  });

  describe("embed rate limit behind a reverse proxy", () => {
    async function runEmbedQuery(
      backend: BackendApp,
      remoteAddress: string,
      forwardedFor: string,
    ): Promise<number> {
      const res = await backend.app.inject({
        method: "POST",
        url: "/api/v2/embed/sql/execute",
        remoteAddress,
        headers: { host: "embed.school.test", "x-forwarded-for": forwardedFor },
        payload: { sql: "SELECT 1;" },
      });
      return res.statusCode;
    }

    async function start(env?: Readonly<Record<string, string>>): Promise<BackendApp> {
      const { backend, dir } = createTestBackend({ sqlRoutes: { embedRateLimitMax: 1 } }, env);
      cleanupDirs.push(dir);
      openApps.push(backend);
      await backend.app.ready();
      return backend;
    }

    it("counts each client separately when the proxy is trusted", async () => {
      const backend = await start({ OIDE_TRUST_PROXY: "loopback,uniquelocal" });
      expect(await runEmbedQuery(backend, "172.18.0.1", "203.0.113.1")).toBe(200);
      expect(await runEmbedQuery(backend, "172.18.0.1", "203.0.113.2")).toBe(200);
      expect(await runEmbedQuery(backend, "172.18.0.1", "203.0.113.1")).toBe(429);
      // A client-supplied prefix must not buy a fresh quota.
      expect(await runEmbedQuery(backend, "172.18.0.1", "198.51.100.9, 203.0.113.1")).toBe(429);
    });

    it("ignores forged headers from untrusted peers and without configuration", async () => {
      const trusted = await start({ OIDE_TRUST_PROXY: "loopback,uniquelocal" });
      expect(await runEmbedQuery(trusted, "203.0.113.7", "198.51.100.1")).toBe(200);
      expect(await runEmbedQuery(trusted, "203.0.113.7", "198.51.100.2")).toBe(429);

      const unconfigured = await start();
      expect(await runEmbedQuery(unconfigured, "127.0.0.1", "198.51.100.1")).toBe(200);
      expect(await runEmbedQuery(unconfigured, "127.0.0.1", "198.51.100.2")).toBe(429);
    });

    it("refuses blanket or malformed trust settings", () => {
      for (const value of ["true", "*", "1", "0.0.0.0/0", "::/0", "10.0.0.0/33", "10.0.0.1/8/8"]) {
        expect(() => loadConfigFromEnv({ OIDE_TRUST_PROXY: value }), value).toThrow(
          /OIDE_TRUST_PROXY/,
        );
      }
      expect(
        loadConfigFromEnv({ OIDE_TRUST_PROXY: "loopback, 10.0.0.0/8 fd00::/8" }).trustedProxies,
      ).toEqual(["loopback", "10.0.0.0/8", "fd00::/8"]);
    });
  });

  it("lets a class of 30 behind one school IP run several embed queries per minute", async () => {
    const { backend, dir } = createTestBackend({
      // The rate limit is under test here, not the throughput of a slow CI machine.
      sqlRoutes: { maxSqlQueueWaitMs: 60_000 },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const responses = await Promise.all(
      Array.from({ length: 60 }, () =>
        backend.app.inject({
          method: "POST",
          url: "/api/v2/embed/sql/execute",
          headers: { host: "embed.school.test" },
          payload: { sql: "SELECT 1;" },
        }),
      ),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array(60).fill(200));
  }, 30_000);

  it("keeps serving signed-in users while anonymous embeds occupy every embed slot and queue place", async () => {
    const { backend, dir } = createTestBackend({
      sqlRoutes: {
        maxConcurrentSqlWorkers: 1,
        maxConcurrentEmbedSqlWorkers: 1,
        maxQueuedSqlRequests: 1,
        embedTimeoutMs: 1_500,
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const token = await loginStudent(backend);

    let embedsFinished = 0;
    const embeds = Array.from({ length: 3 }, async () => {
      const res = await backend.app.inject({
        method: "POST",
        url: "/api/v2/embed/sql/execute",
        headers: { host: "embed.school.test" },
        payload: {
          sql: "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf;",
          profile: "sqlite-standard",
        },
      });
      if (res.statusCode === 200) {
        embedsFinished += 1;
      }
      return res.statusCode;
    });

    const ide = await backend.app.inject({
      method: "POST",
      url: "/api/v2/sql/execute",
      headers: { host: "ide.school.test", authorization: `Bearer ${token}` },
      payload: { sql: "SELECT 1;" },
    });
    expect(ide.statusCode).toBe(200);
    expect(embedsFinished, "embed slots must still be busy").toBe(0);
    expect((await Promise.all(embeds)).sort()).toEqual([200, 200, 503]);
  }, 10_000);

  it("rejects parallel bursts beyond maxConcurrentEmbedSqlWorkers with 503 + Retry-After and releases slots afterward", async () => {
    const { backend, dir } = createTestBackend({
      sqlRoutes: {
        maxConcurrentEmbedSqlWorkers: 1,
        maxQueuedSqlRequests: 0,
        embedTimeoutMs: 400,
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    // Fire two parallel requests: first occupies the single worker slot while second hits the guard immediately
    const slowReq = backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: {
        sql: "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf;",
        profile: "sqlite-standard",
      },
    });
    const burstReq = backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 1;" },
    });

    const [resA, resB] = await Promise.all([slowReq, burstReq]);
    const statusCodes = [resA.statusCode, resB.statusCode].sort();
    expect(statusCodes).toEqual([200, 503]);

    const rejected = resA.statusCode === 503 ? resA : resB;
    expect(rejected.headers["retry-after"]).toBe("1");
    expect((rejected.json() as { code: string }).code).toBe("sql_worker_busy");

    // After the in-flight worker finishes/is killed, the slot MUST be released cleanly
    const afterRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/embed/sql/execute",
      headers: { host: "embed.school.test" },
      payload: { sql: "SELECT 42 AS answer;" },
    });
    expect(afterRes.statusCode).toBe(200);
    expect((afterRes.json() as { result: { rows: Array<{ answer: number }> } }).result.rows[0]?.answer).toBe(42);
  }, 10_000);

  it("frees the queue place of a client that disconnects while waiting", async () => {
    const acquire = vi.spyOn(WorkerSlotQueue.prototype, "acquire");
    const { backend, dir } = createTestBackend({
      sqlRoutes: {
        maxConcurrentEmbedSqlWorkers: 1,
        maxQueuedSqlRequests: 1,
        embedTimeoutMs: 2_000,
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = backend.app.server.address() as AddressInfo;

    const send = (sql: string) => {
      const req = httpRequest({
        port,
        method: "POST",
        path: "/api/v2/embed/sql/execute",
        headers: { host: "embed.school.test", "content-type": "application/json" },
      });
      const status = new Promise<number | "aborted">((resolve) => {
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", () => resolve("aborted"));
      });
      req.end(JSON.stringify({ sql, profile: "sqlite-standard" }));
      return { status, disconnect: () => req.destroy() };
    };

    const running = send(
      "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf;",
    );
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    const waiting = send("SELECT 1;");
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    expect(await send("SELECT 2;").status, "queue must be full").toBe(503);

    waiting.disconnect();
    expect(await waiting.status).toBe("aborted");
    expect(await acquire.mock.results[1]?.value, "waiter must leave the queue").toBe(false);
    expect(await send("SELECT 3;").status).toBe(200);
    expect(await running.status).toBe(200);
  }, 10_000);
});
