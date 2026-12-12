import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { MAX_STREAMS_PER_USER } from "./broker.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-rt-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "127.0.0.1",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_SSE_HEARTBEAT_MS: "200",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

async function readChunksUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let accumulated = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), remaining),
      ),
    ]);
    if (result === "timeout") {
      break;
    }
    if (result.done) {
      break;
    }
    accumulated += decoder.decode(result.value, { stream: true });
    if (predicate(accumulated)) {
      return accumulated;
    }
  }
  return accumulated;
}

describe("fetch-SSE 2.0 RealtimeBroker & Topic Firewall", () => {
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

  it("streams SSE over real HTTP with Safari/Caddy headers, Last-Event-ID replay, and drainAll()", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const address = await backend.app.listen({ host: "127.0.0.1", port: 0 });

    const loginRes = await fetch(`${address}/api/v2/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "sse-student", role: "student" }),
    });
    const loginBody = (await loginRes.json()) as {
      accessToken: string;
      principal: { userId: string };
    };
    const userTopic = `user:${loginBody.principal.userId}`;

    // Rejects tokens passed in query string!
    const queryTokenRes = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(userTopic)}&token=${encodeURIComponent(loginBody.accessToken)}`,
      {
        headers: { authorization: `Bearer ${loginBody.accessToken}` },
      },
    );
    expect(queryTokenRes.status).toBe(400);

    // Open real HTTP SSE stream with Authorization: Bearer oides_...
    const abort1 = new AbortController();
    const sseRes1 = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(userTopic)}`,
      {
        headers: { authorization: `Bearer ${loginBody.accessToken}` },
        signal: abort1.signal,
      },
    );
    expect(sseRes1.status).toBe(200);
    expect(sseRes1.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    expect(sseRes1.headers.get("cache-control")).toBe(
      "no-cache, no-transform",
    );
    expect(sseRes1.headers.get("x-accel-buffering")).toBe("no");
    expect(sseRes1.headers.get("content-encoding")).toBe("identity");

    const reader1 = sseRes1.body!.getReader();
    const env1 = backend.broker.publish(userTopic, {
      type: "workspace.saved",
      workspaceId: "1",
      fileId: "10",
      version: 2,
      contentSha256: "a".repeat(64),
    });

    const chunk1 = await readChunksUntil(reader1, (s) =>
      s.includes(`id: ${env1.id}`),
    );
    expect(chunk1).toContain(`event: workspace.saved`);
    expect(chunk1).toContain(`id: ${env1.id}`);

    // Clean WebKit-safe teardown: cancel reader BEFORE abort!
    await reader1.cancel();
    abort1.abort();

    // Publish a second event while disconnected.
    const env2 = backend.broker.publish(userTopic, {
      type: "workspace.saved",
      workspaceId: "1",
      fileId: "10",
      version: 3,
      contentSha256: "b".repeat(64),
    });

    // Reconnect with Last-Event-ID = env1.id -> replays env2 from 30-min ringbuffer!
    const abort2 = new AbortController();
    const sseRes2 = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(userTopic)}`,
      {
        headers: {
          authorization: `Bearer ${loginBody.accessToken}`,
          "last-event-id": env1.id,
        },
        signal: abort2.signal,
      },
    );
    expect(sseRes2.status).toBe(200);
    const reader2 = sseRes2.body!.getReader();
    const replayed = await readChunksUntil(reader2, (s) =>
      s.includes(`id: ${env2.id}`),
    );
    expect(replayed).toContain(`id: ${env2.id}`);
    expect(replayed).toContain(`"version":3`);

    // drainAll() emits retry: 3000 + server.draining and closes stream cleanly!
    backend.broker.drainAll(3000);
    const drained = await readChunksUntil(reader2, (s) =>
      s.includes("event: server.draining"),
    );
    expect(drained).toContain("retry: 3000");
    expect(drained).toContain("event: server.draining");
    await reader2.cancel();
    abort2.abort();
  });

  it("evicts oldest stream with stream.evicted when exceeding MAX_STREAMS_PER_USER = 8", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const address = await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const loginRes = await fetch(`${address}/api/v2/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "lru-user", role: "student" }),
    });
    const { accessToken, principal } = (await loginRes.json()) as {
      accessToken: string;
      principal: { userId: string };
    };
    const topic = `user:${principal.userId}`;

    const streams: Array<{
      reader: ReadableStreamDefaultReader<Uint8Array>;
      abort: AbortController;
    }> = [];

    try {
      for (let i = 0; i < MAX_STREAMS_PER_USER; i += 1) {
        const abort = new AbortController();
        const res = await fetch(
          `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(topic)}`,
          {
            headers: { authorization: `Bearer ${accessToken}` },
            signal: abort.signal,
          },
        );
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        await readChunksUntil(reader, (s) => s.includes(": connected"));
        streams.push({ reader, abort });
      }

      expect(backend.broker.getOwnerStreamCount(`user:${principal.userId}`)).toBe(
        MAX_STREAMS_PER_USER,
      );

      // Opening the 9th stream must evict stream #0 with stream.evicted!
      const abort9 = new AbortController();
      const res9 = await fetch(
        `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(topic)}`,
        {
          headers: { authorization: `Bearer ${accessToken}` },
          signal: abort9.signal,
        },
      );
      expect(res9.status).toBe(200);
      const reader9 = res9.body!.getReader();
      streams.push({ reader: reader9, abort: abort9 });

      const evictedPayload = await readChunksUntil(streams[0]!.reader, (s) =>
        s.includes("event: stream.evicted"),
      );
      expect(evictedPayload).toContain("event: stream.evicted");
      expect(evictedPayload).toContain(`"reason":"lru_limit"`);
      expect(backend.broker.getOwnerStreamCount(`user:${principal.userId}`)).toBe(
        MAX_STREAMS_PER_USER,
      );
    } finally {
      for (const s of streams) {
        await s.reader.cancel().catch(() => {});
        s.abort.abort();
      }
    }
  });

  it("enforces Topic Firewall for oideb_ beamer tokens (only own beamer:<token> topic allowed)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);

    const address = await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const teacherLogin = await fetch(`${address}/api/v2/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "beamer-teacher", role: "teacher" }),
    });
    const { accessToken: teacherToken, principal: teacher } =
      (await teacherLogin.json()) as {
        accessToken: string;
        principal: { userId: string };
      };

    const courseRes = await fetch(`${address}/api/v2/courses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${teacherToken}`,
      },
      body: JSON.stringify({
        slug: "2026-27/if-beamer-fw",
        title: "Beamer FW Course",
        schoolYear: "2026/27",
      }),
    });
    const course = (await courseRes.json()) as { id: string };

    const beamerRes = await fetch(
      `${address}/api/v2/courses/${course.id}/beamer-sessions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${teacherToken}`,
        },
        body: JSON.stringify({}),
      },
    );
    expect(beamerRes.status).toBe(201);
    const beamer = (await beamerRes.json()) as {
      token: string;
      streamTopic: string;
    };

    // Finding #1: streamTopic MUST be a public non-secret ID and NEVER contain oideb_!
    expect(beamer.token.startsWith("oideb_")).toBe(true);
    expect(beamer.streamTopic.startsWith("beamer:")).toBe(true);
    expect(beamer.streamTopic).not.toContain("oideb_");
    expect(beamer.streamTopic).not.toContain(beamer.token);

    // Finding #1: Raw secret tokens in SSE topics are rejected with 400!
    const secretTopicRes = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(`beamer:${beamer.token}`)}`,
      { headers: { authorization: `Bearer ${beamer.token}` } },
    );
    expect(secretTopicRes.status).toBe(400);

    // Finding #4: Case-insensitive token query parameter rejected with 400!
    const upperTokenQuery = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(beamer.streamTopic)}&Token=leaked`,
      { headers: { authorization: `Bearer ${beamer.token}` } },
    );
    expect(upperTokenQuery.status).toBe(400);

    // Finding #4: Suffix-smuggled numeric topic ID rejected with 403!
    const suffixTopic = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent("workspace:1_foo")}`,
      { headers: { authorization: `Bearer ${teacherToken}` } },
    );
    expect(suffixTopic.status).toBe(403);

    // Finding #4: Student CANNOT subscribe to exam:<id> proctor feed (403)!
    const studentLogin = await fetch(`${address}/api/v2/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "exam-sse-student", role: "student" }),
    });
    const studentBody = (await studentLogin.json()) as {
      accessToken: string;
      principal: { userId: string };
    };
    const examId = backend.dbManager.writeTx((db) => {
      const schoolId = backend.sessionService.ensureDefaultSchool();
      const eid = Number(
        db
          .prepare(
            "INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes) VALUES (?, ?, 'SSE Exam', 'java', 'running', 60)",
          )
          .run(schoolId, Number(course.id)).lastInsertRowid,
      );
      db.prepare(
        "INSERT INTO exam_attempts (exam_id, user_id, state) VALUES (?, ?, 'writing')",
      ).run(eid, Number(studentBody.principal.userId));
      return eid;
    });
    const studentExamSse = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(`exam:${examId}`)}`,
      { headers: { authorization: `Bearer ${studentBody.accessToken}` } },
    );
    expect(studentExamSse.status).toBe(403);

    // Finding #4: Unrelated teacher NOT in course cannot subscribe to its beamer:<id> topic (403)!
    const otherTeacherLogin = await fetch(`${address}/api/v2/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "other-teacher", role: "teacher" }),
    });
    const otherTeacherToken = (
      (await otherTeacherLogin.json()) as { accessToken: string }
    ).accessToken;
    const otherTeacherBeamerSse = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(beamer.streamTopic)}`,
      { headers: { authorization: `Bearer ${otherTeacherToken}` } },
    );
    expect(otherTeacherBeamerSse.status).toBe(403);

    // Beamer token trying to subscribe to user:* -> 403!
    const forbiddenUser = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(`user:${teacher.userId}`)}`,
      { headers: { authorization: `Bearer ${beamer.token}` } },
    );
    expect(forbiddenUser.status).toBe(403);

    // Beamer token trying to subscribe to exam:* -> 403!
    const forbiddenExam = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(`exam:${examId}`)}`,
      { headers: { authorization: `Bearer ${beamer.token}` } },
    );
    expect(forbiddenExam.status).toBe(403);

    // Beamer token trying to subscribe to a different beamer:* topic -> 403!
    const forbiddenOtherBeamer = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent("beamer:0000000000000000deadbeef")}`,
      { headers: { authorization: `Bearer ${beamer.token}` } },
    );
    expect(forbiddenOtherBeamer.status).toBe(403);

    // Beamer token subscribing to its OWN public beamer:<sessionId> topic -> 200!
    const abort = new AbortController();
    const allowedRes = await fetch(
      `${address}/api/v2/realtime/stream?topics=${encodeURIComponent(beamer.streamTopic)}`,
      {
        headers: { authorization: `Bearer ${beamer.token}` },
        signal: abort.signal,
      },
    );
    expect(allowedRes.status).toBe(200);
    const reader = allowedRes.body!.getReader();
    const connected = await readChunksUntil(reader, (s) =>
      s.includes(": connected"),
    );
    expect(connected).toContain(": connected");
    await reader.cancel();
    abort.abort();
  });
});
