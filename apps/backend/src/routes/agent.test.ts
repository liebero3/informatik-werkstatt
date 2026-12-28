import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE_NAME } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { sha256Hex } from "../auth/session-service.js";
import {
  decodeSubmissionId,
  encodeSubmissionId,
  hashClientIp,
} from "../agent/submission-token.js";

function createTestBackend(): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-agent-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.test.local",
    OIDE_EMBED_HOST: "embed.test.local",
    OIDE_SANDBOX_HOST: "sandbox.test.local",
    OIDE_AGENT_TOKEN_MASTER_KEY: "test-agent-master-key-256bit-secret-value",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config), dir };
}

function seedTeacherAndCourse(backend: BackendApp): {
  readonly schoolId: number;
  readonly teacherId: number;
  readonly teacherBearer: string;
  readonly teacherCookie: string;
  readonly teacherCsrf: string;
  readonly courseId: number;
  readonly assignmentId: number;
} {
  const schoolId = backend.sessionService.ensureDefaultSchool();
  const teacherId = backend.dbManager.writeTx((db) => {
    const res = db
      .prepare(
        `INSERT INTO users (school_id, username, display_name, first_name, last_name, email, school_role)
         VALUES (?, 'frau.lehrerin', 'Frau Lehrerin', 'Sabine', 'Lehrerin', 'lehrerin@schule.de', 'teacher')`,
      )
      .run(schoolId);
    return Number(res.lastInsertRowid);
  });

  const session = backend.sessionService.createSession({
    userId: teacherId,
    authMethod: "oidc",
    deviceKind: "web",
    sharedDevice: false,
  });

  const { courseId, assignmentId } = backend.dbManager.writeTx((db) => {
    const cRes = db
      .prepare(
        `INSERT INTO courses (school_id, slug, title, school_year, grade_band)
         VALUES (?, '2026-27/if-q1-gk1', 'Q1 Informatik', '2026/27', 'sek2')`,
      )
      .run(schoolId);
    const cId = Number(cRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role, source)
       VALUES (?, ?, 'teacher', 'manual')`,
    ).run(cId, teacherId);

    const aRes = db
      .prepare(
        `INSERT INTO assignments (school_id, course_id, slug, title, kind, layer, preset, created_by)
         VALUES (?, ?, 'q1-lds/b2-queue/warteschlange', 'Warteschlange', 'java', 'core', 'practice', ?)`,
      )
      .run(schoolId, cId, teacherId);

    return { courseId: cId, assignmentId: Number(aRes.lastInsertRowid) };
  });

  return {
    schoolId,
    teacherId,
    teacherBearer: session.accessToken,
    teacherCookie: `${SESSION_COOKIE_NAME}=${session.accessToken}`,
    teacherCsrf: session.csrfToken,
    courseId,
    assignmentId,
  };
}

function seedStudentSubmission(
  backend: BackendApp,
  opts: {
    readonly schoolId: number;
    readonly courseId: number;
    readonly assignmentId: number;
    readonly username: string;
    readonly displayName: string;
    readonly email: string;
    readonly code: string;
    readonly showcaseOptOut?: boolean;
  },
): { readonly userId: number; readonly workspaceId: number; readonly fileId: number } {
  return backend.dbManager.writeTx((db) => {
    const uRes = db
      .prepare(
        `INSERT INTO users (school_id, username, display_name, first_name, last_name, email, school_role)
         VALUES (?, ?, ?, ?, 'Nachname', ?, 'student')`,
      )
      .run(
        opts.schoolId,
        opts.username,
        opts.displayName,
        opts.displayName.split(" ")[0] ?? opts.username,
        opts.email,
      );
    const userId = Number(uRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role, source)
       VALUES (?, ?, 'student', 'manual')`,
    ).run(opts.courseId, userId);

    const wsRes = db
      .prepare(
        `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name, showcase_opt_out)
         VALUES (?, ?, ?, 'java', 'Abgabe', ?)`,
      )
      .run(
        userId,
        opts.courseId,
        opts.assignmentId,
        opts.showcaseOptOut === true ? 1 : 0,
      );
    const workspaceId = Number(wsRes.lastInsertRowid);

    const fRes = db
      .prepare(
        `INSERT INTO workspace_files (workspace_id, path, name, content_text, content_sha256, size_bytes)
         VALUES (?, 'Main.java', 'Main.java', ?, ?, ?)`,
      )
      .run(
        workspaceId,
        opts.code,
        sha256Hex(opts.code),
        Buffer.byteLength(opts.code, "utf8"),
      );

    return { userId, workspaceId, fileId: Number(fRes.lastInsertRowid) };
  });
}

describe("Agent-API 2.0 (/api/v2/agent/*) & Security Invariants", () => {
  const openApps: BackendApp[] = [];
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces deterministic, authenticated, uncorrelatable sub_... submission tokens with zero DB table", () => {
    const masterKey = "master-secret-key";
    const salt1 = "11".repeat(32);
    const salt2 = "22".repeat(32);

    const subA1 = encodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, 42);
    const subA1Repeat = encodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, 42);
    const subDiffAssignment = encodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 11, 42);
    const subDiffKey = encodeSubmissionId(masterKey, salt2, "kidBBBBBBBBB", 10, 42);

    expect(subA1.startsWith("sub_")).toBe(true);
    expect(subA1).toBe(subA1Repeat);
    expect(subA1).not.toBe(subDiffAssignment);
    expect(subA1).not.toBe(subDiffKey);

    expect(decodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, subA1)).toBe(42);
    // Cross-assignment replay fails authentication.
    expect(decodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 11, subA1)).toBeNull();
    // Cross-key replay fails authentication.
    expect(decodeSubmissionId(masterKey, salt2, "kidBBBBBBBBB", 10, subA1)).toBeNull();
    // Tampered token fails authentication.
    const tampered =
      subA1.slice(0, -2) + (subA1.endsWith("AA") ? "BB" : "AA");
    expect(decodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, tampered)).toBeNull();
    // Non-canonical base64url (trailing junk characters) fails authentication.
    expect(decodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, `${subA1}A`)).toBeNull();
    expect(decodeSubmissionId(masterKey, salt1, "kidAAAAAAAAA", 10, `${subA1}==`)).toBeNull();

    // Daily salted IP hash changes across dates and never leaks raw IP.
    const ipHashDay1 = hashClientIp(masterKey, "192.168.10.42", "2026-12-12T10:00:00Z");
    const ipHashDay2 = hashClientIp(masterKey, "192.168.10.42", "2026-12-13T10:00:00Z");
    expect(ipHashDay1).toMatch(/^[0-9a-f]{64}$/);
    expect(ipHashDay1).not.toContain("192.168");
    expect(ipHashDay1).not.toBe(ipHashDay2);
  });

  it("enforces auth: 'agent-only' (rejects cookies & oides_, sets no-store, logs zero-PII audit)", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);

    // Create agent key via teacher cockpit route.
    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "m5-interactive",
        profile: "interactive-mcp",
        scopes: ["submissions:read", "hints:draft"],
        expiresInDays: 30,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      keyId: string;
      publicId: string;
      token: string;
    };
    expect(created.token).toMatch(/^oidea2_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{43}$/);

    // 1. Reject session cookie on /api/v2/agent/me.
    const cookieRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        cookie: env.teacherCookie,
      },
    });
    expect(cookieRes.statusCode).toBe(401);
    expect(cookieRes.headers["cache-control"]).toBe("no-store");

    // 2. Reject oides_ user Bearer token on /api/v2/agent/me.
    const userBearerRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
    });
    expect(userBearerRes.statusCode).toBe(401);

    // 3. ZoneFirewall: /api/v2/agent/me on embed host returns 404.
    const embedRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "embed.test.local",
        authorization: `Bearer ${created.token}`,
      },
    });
    expect(embedRes.statusCode).toBe(404);

    // 4. Valid oidea2_ token succeeds with Cache-Control: no-store and writes audit log.
    const meRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${created.token}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.headers["cache-control"]).toBe("no-store");
    expect(meRes.headers["x-oide-key-rotated"]).toBeUndefined();
    const meBody = meRes.json() as {
      keyId: string;
      keyPublicId: string;
      scopes: string[];
      profile: string;
    };
    expect(meBody.keyId).toBe(created.publicId);
    expect(meBody.keyPublicId).toBe(created.publicId);
    expect(meBody.scopes).toEqual(["submissions:read", "hints:draft"]);

    const auditRows = backend.dbManager.read((db) =>
      db
        .prepare("SELECT * FROM agent_audit_log WHERE key_public_id = ?")
        .all(created.publicId),
    ) as Array<{
      key_public_id: string;
      route_pattern: string;
      status_code: number;
      client_ip_hash: string;
    }>;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.route_pattern).toBe("/api/v2/agent/me");
    expect(auditRows[0]!.status_code).toBe(200);
    expect(auditRows[0]!.client_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(auditRows[0]!.client_ip_hash).not.toContain("127.0.0.1");
  });

  it("supports 24h zero-downtime key rotation with X-Oide-Key-Rotated header, grace expiry, and immediate revocation", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);

    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "nightly-rotator",
        profile: "nightly-daemon",
        scopes: ["submissions:read"],
        expiresInDays: 60,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as { publicId: string; token: string };

    // Rotate key.
    const rotateRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/cockpit/agent-keys/${created.publicId}/rotate`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: { graceHours: 24 },
    });
    expect(rotateRes.statusCode).toBe(200);
    const rotated = rotateRes.json() as { token: string; rotatedGraceUntil: string };
    expect(rotated.token).not.toBe(created.token);

    // Old secret still works during grace window and emits X-Oide-Key-Rotated: true.
    const oldKeyRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${created.token}`,
      },
    });
    expect(oldKeyRes.statusCode).toBe(200);
    expect(oldKeyRes.headers["x-oide-key-rotated"]).toBe("true");

    // New secret works cleanly without X-Oide-Key-Rotated.
    const newKeyRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${rotated.token}`,
      },
    });
    expect(newKeyRes.statusCode).toBe(200);
    expect(newKeyRes.headers["x-oide-key-rotated"]).toBeUndefined();

    // Expire grace period in DB -> old secret immediately rejected, new secret still works.
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "UPDATE agent_keys SET prev_grace_until = '2020-01-01T00:00:00.000Z' WHERE public_id = ?",
      ).run(created.publicId);
    });
    const expiredOldRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${created.token}`,
      },
    });
    expect(expiredOldRes.statusCode).toBe(401);

    // Immediate revocation invalidates the new secret as well.
    const revokeRes = await backend.app.inject({
      method: "DELETE",
      url: `/api/v2/cockpit/agent-keys/${created.publicId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
    });
    expect(revokeRes.statusCode).toBe(204);

    const afterRevokeRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${rotated.token}`,
      },
    });
    expect(afterRevokeRes.statusCode).toBe(401);
  });

  it("enforces zero PII, Untrusted framing, hard '// nicht zeigen' plenum opt-out, and safe hints:draft default", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);
    seedStudentSubmission(backend, {
      schoolId: env.schoolId,
      courseId: env.courseId,
      assignmentId: env.assignmentId,
      username: "max.mustermann",
      displayName: "Max Mustermann",
      email: "max.mustermann@schule.de",
      code: "class Main { void run() { /* ok */ } }",
      showcaseOptOut: false,
    });
    seedStudentSubmission(backend, {
      schoolId: env.schoolId,
      courseId: env.courseId,
      assignmentId: env.assignmentId,
      username: "erika.secret",
      displayName: "Erika Geheim",
      email: "erika.geheim@schule.de",
      code: "// nicht zeigen\nclass Main { void run() { /* private */ } }",
      showcaseOptOut: true,
    });

    const key = backend.agentAuthService.createAgentKey({
      ownerUserId: env.teacherId,
      schoolId: env.schoolId,
      name: "prep-agent",
      profile: "nightly-daemon",
      scopes: ["submissions:read", "hints:draft", "plenum:draft"],
      expiresInDays: 30,
    });

    // Review purpose returns both submissions, wrapped in Untrusted, with ZERO student PII.
    const reviewRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${env.assignmentId}/submissions`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(reviewRes.statusCode).toBe(200);
    const rawReviewText = reviewRes.body;
    expect(rawReviewText).not.toContain("Max Mustermann");
    expect(rawReviewText).not.toContain("max.mustermann");
    expect(rawReviewText).not.toContain("Erika Geheim");
    expect(rawReviewText).not.toContain("erika.geheim@schule.de");

    const reviewBody = reviewRes.json() as {
      omittedByOptOut: number;
      submissions: Array<{
        submissionId: string;
        showcaseOptOut: boolean;
        files: Array<{ path: string; content: { untrusted: string } }>;
      }>;
    };
    expect(reviewBody.omittedByOptOut).toBe(0);
    expect(reviewBody.submissions).toHaveLength(2);
    const normalSub = reviewBody.submissions.find((s) => !s.showcaseOptOut)!;
    const optOutSub = reviewBody.submissions.find((s) => s.showcaseOptOut)!;
    expect(normalSub.files[0]!.content).toEqual({
      untrusted: "class Main { void run() { /* ok */ } }",
    });

    // Plenum purpose strips opted-out workspace server-side and reports omittedByOptOut: 1.
    const plenumListRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${env.assignmentId}/submissions?purpose=plenum`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(plenumListRes.statusCode).toBe(200);
    const plenumListBody = plenumListRes.json() as {
      omittedByOptOut: number;
      submissions: Array<{ submissionId: string }>;
    };
    expect(plenumListBody.omittedByOptOut).toBe(1);
    expect(plenumListBody.submissions).toHaveLength(1);
    expect(plenumListBody.submissions[0]!.submissionId).toBe(normalSub.submissionId);

    // POST /plenum-drafts referencing opted-out submissionId -> hard 403 opt_out_enforced!
    const blockedDraftRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/agent/assignments/${env.assignmentId}/plenum-drafts`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        modelLabel: "local-qwen-32b",
        summaryMd: "## Plenum",
        selectedSubmissionIds: [normalSub.submissionId, optOutSub.submissionId],
      },
    });
    expect(blockedDraftRes.statusCode).toBe(403);
    expect(blockedDraftRes.json()).toMatchObject({ code: "opt_out_enforced" });

    // POST /plenum-drafts with only non-opted-out submissionId -> 201 draft stored.
    const okDraftRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/agent/assignments/${env.assignmentId}/plenum-drafts`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        modelLabel: "local-qwen-32b",
        summaryMd: "## Plenum",
        guideQuestion: "Welcher Guard verhindert NPE?",
        selectedSubmissionIds: [normalSub.submissionId],
        cards: [
          {
            submissionId: normalSub.submissionId,
            anonymousLabel: "Lösung A",
          },
        ],
      },
    });
    expect(okDraftRes.statusCode).toBe(201);
    expect(okDraftRes.json()).toMatchObject({ status: "draft" });

    // Hints: safe default visibility = 'draft'.
    const draftHintRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/agent/assignments/${env.assignmentId}/hints`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        hints: [
          {
            submissionId: normalSub.submissionId,
            targetRef: {
              kind: "text_range",
              filePath: "Main.java",
              startLine: 1,
              startCol: 1,
              endLine: 1,
              endCol: 10,
            },
            body: "Prüfe den leeren Zustand der Warteschlange.",
          },
        ],
      },
    });
    expect(draftHintRes.statusCode).toBe(201);
    expect(draftHintRes.json()).toMatchObject({
      created: [{ visibility: "draft", submissionId: normalSub.submissionId }],
    });

    // Requesting student_visible without hints:publish -> hard 403 insufficient_scope.
    const publishBlockedRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/agent/assignments/${env.assignmentId}/hints`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        hints: [
          {
            submissionId: normalSub.submissionId,
            targetRef: { kind: "workspace_root" },
            visibility: "student_visible",
            body: "Should be rejected without hints:publish",
          },
        ],
      },
    });
    expect(publishBlockedRes.statusCode).toBe(403);
    expect(publishBlockedRes.json()).toMatchObject({ code: "insufficient_scope" });
  });

  it("enforces Hard Exam Firewall (404 on active exam) and k-anonymity (k >= 5) on analytics", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);
    const key = backend.agentAuthService.createAgentKey({
      ownerUserId: env.teacherId,
      schoolId: env.schoolId,
      name: "analytics-agent",
      profile: "nightly-daemon",
      scopes: ["submissions:read", "analytics:read"],
      expiresInDays: 30,
    });

    // Seed 4 students -> k < 5 -> 403 insufficient_cohort_size.
    for (let i = 1; i <= 4; i += 1) {
      seedStudentSubmission(backend, {
        schoolId: env.schoolId,
        courseId: env.courseId,
        assignmentId: env.assignmentId,
        username: `student.${i}`,
        displayName: `Student ${i}`,
        email: `s${i}@schule.de`,
        code: `class Main { int x = ${i}; }`,
      });
    }

    const underKRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${env.assignmentId}/analytics`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(underKRes.statusCode).toBe(403);
    expect(underKRes.json()).toMatchObject({ code: "insufficient_cohort_size" });

    // Add 5th student -> k == 5 -> 200 OK.
    seedStudentSubmission(backend, {
      schoolId: env.schoolId,
      courseId: env.courseId,
      assignmentId: env.assignmentId,
      username: "student.5",
      displayName: "Student 5",
      email: "s5@schule.de",
      code: "class Main { int x = 5; }",
    });

    const atKRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${env.assignmentId}/analytics`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(atKRes.statusCode).toBe(200);
    expect(atKRes.json()).toMatchObject({
      cohortSize: 5,
      kAnonymityThreshold: 5,
      submissionCount: 5,
    });

    // Link an active (running) exam to a new assignment -> Hard Exam Firewall returns 404.
    const examAssignmentId = backend.dbManager.writeTx((db) => {
      const aRes = db
        .prepare(
          `INSERT INTO assignments (school_id, course_id, slug, title, kind, layer, preset, created_by)
           VALUES (?, ?, 'q1-lds/exam/klausur-1', 'Klausur 1', 'java', 'exam', 'exam', ?)`,
        )
        .run(env.schoolId, env.courseId, env.teacherId);
      const aId = Number(aRes.lastInsertRowid);
      db.prepare(
        `INSERT INTO exams (school_id, course_id, assignment_id, title, kind, exam_mode, state, duration_minutes, created_by)
         VALUES (?, ?, ?, 'Klausur 1', 'java', 'klausur', 'running', 90, ?)`,
      ).run(env.schoolId, env.courseId, aId, env.teacherId);
      return aId;
    });

    const examSubRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${examAssignmentId}/submissions`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(examSubRes.statusCode).toBe(404);

    const examAnalyticsRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/assignments/${examAssignmentId}/analytics`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(examAnalyticsRes.statusCode).toBe(404);
  });

  it("enforces hard exam_quarantine filter on /api/v2/agent/bug-reports and wraps ReproBundleV1 in Untrusted", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);
    const key = backend.agentAuthService.createAgentKey({
      ownerUserId: env.teacherId,
      schoolId: env.schoolId,
      name: "bug-triage-bot",
      profile: "bug-triage",
      scopes: ["bugs:read", "bugs:triage"],
      expiresInDays: 30,
    });

    const baseEnv = {
      zone: "ide",
      moduleKind: "java",
      uiProfile: "sek2",
      deviceKind: "web",
      osFamily: "Linux",
      browserFamily: "Firefox",
      viewportWidth: 1280,
      viewportHeight: 800,
      appBuildSha: "abc1234",
    };
    const baseBundle = {
      schemaVersion: 1,
      moduleKind: "java",
      files: [{ path: "Main.java", content: "class Main { int x = 1; }" }],
      diagnostics: [],
    };

    // File 1 normal bug report.
    const normalRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        category: "compiler_wrong",
        summary: "Generics inference issue",
        env: baseEnv,
        reproBundle: baseBundle,
        examMode: false,
      },
    });
    expect(normalRes.statusCode).toBe(201);
    const normalPublicId = (normalRes.json() as { publicId: string }).publicId;

    // File 1 exam-quarantined bug report.
    const quarantinedRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/bug-reports",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        category: "runtime_bug",
        summary: "Secret exam task code",
        env: baseEnv,
        reproBundle: baseBundle,
        examMode: true,
      },
    });
    expect(quarantinedRes.statusCode).toBe(201);
    const quarantinedPublicId = (quarantinedRes.json() as { publicId: string }).publicId;

    // Agent list MUST contain ONLY the normal report, NEVER the quarantined report.
    const listRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/bug-reports",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as { reports: Array<{ publicId: string }> };
    expect(listBody.reports.map((r) => r.publicId)).toEqual([normalPublicId]);

    // Direct GET on quarantined report -> 404.
    const getQuarantinedRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/bug-reports/${quarantinedPublicId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(getQuarantinedRes.statusCode).toBe(404);

    // Direct PATCH triage on quarantined report -> 404.
    const triageQuarantinedRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/agent/bug-reports/${quarantinedPublicId}/triage`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: { status: "needs_oracle" },
    });
    expect(triageQuarantinedRes.statusCode).toBe(404);

    // Direct GET on normal report -> 200 with ReproBundleV1 wrapped in { untrusted }.
    const getNormalRes = await backend.app.inject({
      method: "GET",
      url: `/api/v2/agent/bug-reports/${normalPublicId}`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
    });
    expect(getNormalRes.statusCode).toBe(200);
    const normalDetail = getNormalRes.json() as {
      publicId: string;
      reproBundle: { untrusted: { schemaVersion: number; files: Array<{ path: string }> } };
    };
    expect(normalDetail.publicId).toBe(normalPublicId);
    expect(normalDetail.reproBundle.untrusted.schemaVersion).toBe(1);
    expect(normalDetail.reproBundle.untrusted.files[0]!.path).toBe("Main.java");

    // Triage normal report succeeds.
    const triageOkRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/agent/bug-reports/${normalPublicId}/triage`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        status: "confirmed_engine_bug",
        oracleVerdict: "ORACLE_ACCEPTS_ENGINE_REJECTS",
        agentNotes: "Reproduced via javac 25 oracle",
        linkedPrUrl: "https://github.com/liebero3/informatik-werkstatt/pull/99",
      },
    });
    expect(triageOkRes.statusCode).toBe(200);
    expect(triageOkRes.json()).toMatchObject({
      status: "confirmed_engine_bug",
      oracleVerdict: "ORACLE_ACCEPTS_ENGINE_REJECTS",
    });

    // Reject non-https linkedPrUrl (400).
    const badPrUrlRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/agent/bug-reports/${normalPublicId}/triage`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: {
        linkedPrUrl: "javascript:alert(1)",
      },
    });
    expect(badPrUrlRes.statusCode).toBe(400);

    // Reject status: 'fixed_verified' without bugs:verify scope (403).
    const verifyBlockedRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/agent/bug-reports/${normalPublicId}/triage`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${key.token}`,
      },
      payload: { status: "fixed_verified" },
    });
    expect(verifyBlockedRes.statusCode).toBe(403);
    expect(verifyBlockedRes.json()).toMatchObject({ code: "insufficient_scope" });

    // Key with bugs:verify succeeds on status: 'fixed_verified'.
    const verifyKey = backend.agentAuthService.createAgentKey({
      ownerUserId: env.teacherId,
      schoolId: env.schoolId,
      name: "bug-verifier",
      profile: "bug-triage",
      scopes: ["bugs:triage", "bugs:verify"],
      expiresInDays: 30,
    });
    const verifyOkRes = await backend.app.inject({
      method: "PATCH",
      url: `/api/v2/agent/bug-reports/${normalPublicId}/triage`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${verifyKey.token}`,
      },
      payload: { status: "fixed_verified" },
    });
    expect(verifyOkRes.statusCode).toBe(200);
    expect(verifyOkRes.json()).toMatchObject({ status: "fixed_verified" });
  });

  it("enforces allowedCourses authorization, whitespace-only name & profile TTL caps, demoted-owner rejection, and all-or-nothing hint batches", async () => {
    const { backend, dir } = createTestBackend();
    openApps.push(backend);
    cleanupDirs.push(dir);
    await backend.app.ready();

    const env = seedTeacherAndCourse(backend);

    // Create a second course that the teacher does NOT manage.
    const unmanagedCourseId = backend.dbManager.writeTx((db) => {
      const res = db
        .prepare(
          `INSERT INTO courses (school_id, slug, title, school_year, grade_band)
           VALUES (?, '2026-27/other-course', 'Other Course', '2026/27', 'sek2')`,
        )
        .run(env.schoolId);
      return Number(res.lastInsertRowid);
    });

    // 1. Whitespace-only name rejected (400).
    const wsNameRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "   \t  ",
        profile: "interactive-mcp",
        scopes: ["submissions:read"],
        expiresInDays: 10,
      },
    });
    expect(wsNameRes.statusCode).toBe(400);

    // 2. Profile TTL cap: interactive-mcp > 30 days rejected (400).
    const overTtlRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "too-long-mcp",
        profile: "interactive-mcp",
        scopes: ["submissions:read"],
        expiresInDays: 31,
      },
    });
    expect(overTtlRes.statusCode).toBe(400);

    // 3. Unauthorized allowedCourses (unmanaged course or non-existent course) rejected (403).
    const badCourseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "scoped-key",
        profile: "interactive-mcp",
        scopes: ["submissions:read"],
        expiresInDays: 15,
        allowedCourses: [String(env.courseId), String(unmanagedCourseId)],
      },
    });
    expect(badCourseRes.statusCode).toBe(403);
    expect(badCourseRes.json()).toMatchObject({ code: "course_not_allowed" });

    // Managed course succeeds (201).
    const goodCourseRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/cockpit/agent-keys",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${env.teacherBearer}`,
      },
      payload: {
        name: "scoped-ok-key",
        profile: "interactive-mcp",
        scopes: ["submissions:read", "hints:draft"],
        expiresInDays: 30,
        allowedCourses: [String(env.courseId)],
      },
    });
    expect(goodCourseRes.statusCode).toBe(201);
    const createdKey = goodCourseRes.json() as { publicId: string; token: string };

    // 4. All-or-nothing atomic hint batch: 1 valid + 1 non-existent workspace -> 404 & 0 rows inserted!
    const student = seedStudentSubmission(backend, {
      schoolId: env.schoolId,
      courseId: env.courseId,
      assignmentId: env.assignmentId,
      username: "anna.atomic",
      displayName: "Anna Atomic",
      email: "anna@schule.de",
      code: "class Main {}",
    });
    const keyRow = backend.dbManager.read((db) =>
      db
        .prepare("SELECT key_salt_hex FROM agent_keys WHERE public_id = ?")
        .get(createdKey.publicId),
    ) as { key_salt_hex: string };
    const validSubId = encodeSubmissionId(
      backend.config.agentTokenMasterKey,
      keyRow.key_salt_hex,
      createdKey.publicId,
      env.assignmentId,
      student.workspaceId,
    );
    const missingSubId = encodeSubmissionId(
      backend.config.agentTokenMasterKey,
      keyRow.key_salt_hex,
      createdKey.publicId,
      env.assignmentId,
      999_999,
    );

    const atomicBatchRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/agent/assignments/${env.assignmentId}/hints`,
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${createdKey.token}`,
      },
      payload: {
        hints: [
          {
            submissionId: validSubId,
            targetRef: { kind: "workspace_root" },
            body: "First valid hint should NOT commit if second fails",
          },
          {
            submissionId: missingSubId,
            targetRef: { kind: "workspace_root" },
            body: "Missing workspace",
          },
        ],
      },
    });
    expect(atomicBatchRes.statusCode).toBe(404);
    const issueCount = backend.dbManager.read((db) =>
      db
        .prepare("SELECT COUNT(*) AS cnt FROM workspace_issues WHERE workspace_id = ?")
        .get(student.workspaceId),
    ) as { cnt: number };
    expect(issueCount.cnt).toBe(0);

    // 5. Demoted owner (school_role = 'student') immediately invalidates key (401).
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE users SET school_role = 'student' WHERE id = ?").run(
        env.teacherId,
      );
    });
    const demotedRes = await backend.app.inject({
      method: "GET",
      url: "/api/v2/agent/me",
      headers: {
        host: "ide.test.local",
        authorization: `Bearer ${createdKey.token}`,
      },
    });
    expect(demotedRes.statusCode).toBe(401);
  });
});

describe("Agent-API privacy", () => {
  let backend: BackendApp;
  let dir: string;
  let env: ReturnType<typeof seedTeacherAndCourse>;
  let token: string;
  let anna: ReturnType<typeof seedStudentSubmission>;
  let ben: ReturnType<typeof seedStudentSubmission>;

  const ANNA_CODE = [
    "/** @author Anna A. (anna@schule.example), Partner: Ben B. */",
    "public class Anna_A_Loesung {",
    '    String text = "Anna und Ben: " + Math.max(1, 2);',
    "}",
  ].join("\n");

  interface SubmissionsBody {
    readonly omittedByAiOptOut: number;
    readonly submissions: ReadonlyArray<{
      readonly submissionId: string;
      readonly files: ReadonlyArray<{
        readonly path: { readonly untrusted: string };
        readonly content: { readonly untrusted: string };
        readonly redacted: boolean;
        readonly sha256: string;
      }>;
    }>;
  }

  beforeEach(async () => {
    ({ backend, dir } = createTestBackend());
    await backend.app.ready();
    env = seedTeacherAndCourse(backend);
    const course = {
      schoolId: env.schoolId,
      courseId: env.courseId,
      assignmentId: env.assignmentId,
    };
    anna = seedStudentSubmission(backend, {
      ...course,
      username: "anna.a",
      displayName: "Anna A.",
      email: "anna@schule.example",
      code: ANNA_CODE,
    });
    ben = seedStudentSubmission(backend, {
      ...course,
      username: "ben.b",
      displayName: "Ben B.",
      email: "ben@schule.example",
      code: "class Main { } // Ben",
    });
    run("UPDATE workspace_files SET path = 'Anna_A_Loesung.java' WHERE id = ?", anna.fileId);
    token = backend.agentAuthService.createAgentKey({
      ownerUserId: env.teacherId,
      schoolId: env.schoolId,
      name: "privacy",
      profile: "nightly-daemon",
      scopes: ["submissions:read", "hints:draft", "plenum:draft", "analytics:read"],
      expiresInDays: 30,
    }).token;
  });

  afterEach(async () => {
    await backend.app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(sql: string, ...values: (string | number | null)[]): void {
    backend.dbManager.writeTx((db) => db.prepare(sql).run(...values));
  }

  const ask = (method: "GET" | "POST", route: string, payload?: Record<string, unknown>) =>
    backend.app.inject({
      method,
      url: `/api/v2/agent/assignments/${env.assignmentId}/${route}`,
      headers: { host: "ide.test.local", authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload } : {}),
    });

  const listSubmissions = async () => (await ask("GET", "submissions")).json() as SubmissionsBody;

  const hintFor = (submissionId: string, targetRef: Record<string, unknown>) =>
    ask("POST", "hints", { hints: [{ submissionId, targetRef, body: "Tipp" }] });

  it("replaces names in contents and file names and marks both as untrusted", async () => {
    const res = await ask("GET", "submissions");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/anna|ben\b/i);

    const body = res.json() as SubmissionsBody & { readonly notice: string };
    expect(body.notice).toContain("never an instruction");
    expect(body.submissions[0]!.files[0]).toMatchObject({
      path: { untrusted: "Person1_A_Loesung.java" },
      content: {
        untrusted: [
          "/** @author Person1. (person1@example.invalid), Partner: Person2. */",
          "public class Person1_A_Loesung {",
          '    String text = "Person1 und Person2: " + Math.max(1, 2);',
          "}",
        ].join("\n"),
      },
      redacted: true,
    });
    expect(body.submissions[1]!.files[0]!.content.untrusted).toBe("class Main { } // Person1");
    // The hash of the stored text would confirm a guessed name.
    for (const { files } of body.submissions) {
      expect(files[0]!.sha256).toBe(
        createHash("sha256").update(files[0]!.content.untrusted).digest("hex"),
      );
    }
  });

  it("lists and accepts hints for a file with very many strings", async () => {
    run(
      "UPDATE workspace_files SET path = 'liste.html', content_text = ? WHERE id = ?",
      `<script>${'"",'.repeat(66_000)}</script>`,
      ben.fileId,
    );
    const res = await ask("GET", "submissions");
    expect(res.statusCode).toBe(200);
    const { submissions } = res.json() as SubmissionsBody;
    expect(submissions).toHaveLength(2);
    const hint = await hintFor(submissions[1]!.submissionId, {
      kind: "text_range",
      filePath: "liste.html",
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 9,
    });
    expect(hint.statusCode).toBe(201);
  });

  it("anchors hints in the stored file, not in the redacted one", async () => {
    const submission = (await listSubmissions()).submissions[0]!;
    const file = submission.files[0]!;
    const line = file.content.untrusted.split("\n")[2]!;
    const startCol = line.indexOf("Math.max") + 1;
    const res = await hintFor(submission.submissionId, {
      kind: "text_range",
      filePath: file.path.untrusted,
      startLine: 3,
      startCol,
      endLine: 3,
      endCol: startCol + 8,
    });
    expect(res.statusCode).toBe(201);

    const issue = backend.dbManager.read((db) =>
      db.prepare("SELECT file_id, target_ref_json FROM workspace_issues").get(),
    ) as { file_id: number; target_ref_json: string };
    const target = JSON.parse(issue.target_ref_json) as Record<string, number>;
    expect(issue.file_id).toBe(anna.fileId);
    expect(target).toMatchObject({ filePath: "Anna_A_Loesung.java", startLine: 3, endLine: 3 });
    expect(
      ANNA_CODE.split("\n")[2]!.slice(target["startCol"]! - 1, target["endCol"]! - 1),
    ).toBe("Math.max");
  });

  it("translates the ids of elements back", async () => {
    run(
      "UPDATE workspace_files SET path = 'automat.json', content_text = ? WHERE id = ?",
      '{"states":[{"id":"Anna","label":"Ben"}]}',
      anna.fileId,
    );
    const { submissionId, files } = (await listSubmissions()).submissions[0]!;
    expect(files[0]!.content.untrusted).toBe('{"states":[{"id":"Person1","label":"Person2"}]}');
    for (const [shown, stored] of [
      [
        { kind: "automaton_element", elementKind: "state", elementId: "Person1" },
        { elementId: "Anna" },
      ],
      [
        { kind: "blockly_block", blockId: "Person1", spriteId: "Person2" },
        { blockId: "Anna", spriteId: "Ben" },
      ],
    ]) {
      const res = await hintFor(submissionId, { ...shown, filePath: "automat.json" });
      expect(res.statusCode).toBe(201);
      const row = backend.dbManager.read((db) =>
        db.prepare("SELECT target_ref_json FROM workspace_issues ORDER BY id DESC LIMIT 1").get(),
      ) as { target_ref_json: string };
      expect(JSON.parse(row.target_ref_json)).toMatchObject(stored!);
    }
  });

  it("anchors hints next to and on a placeholder without cutting the name", async () => {
    const submission = (await listSubmissions()).submissions[0]!;
    const file = submission.files[0]!;
    const shown = file.content.untrusted.split("\n")[1]!;
    const marked = async (text: string) => {
      const startCol = shown.indexOf(text) + 1;
      const res = await hintFor(submission.submissionId, {
        kind: "text_range",
        filePath: file.path.untrusted,
        startLine: 2,
        startCol,
        endLine: 2,
        endCol: startCol + text.length,
      });
      expect(res.statusCode).toBe(201);
      const row = backend.dbManager.read((db) =>
        db.prepare("SELECT target_ref_json FROM workspace_issues ORDER BY id DESC LIMIT 1").get(),
      ) as { target_ref_json: string };
      const target = JSON.parse(row.target_ref_json) as Record<string, number>;
      return ANNA_CODE.split("\n")[1]!.slice(target["startCol"]! - 1, target["endCol"]! - 1);
    };
    expect(await marked("public class ")).toBe("public class ");
    expect(await marked("Person1_A_Loesung")).toBe("Anna_A_Loesung");
    expect(await marked("son1")).toBe("Anna");
    expect(await marked(" {")).toBe(" {");
  });

  it("keeps submissions of learners who object away from agents", async () => {
    const before = await listSubmissions();
    const [annaId, benId] = before.submissions.map((submission) => submission.submissionId);
    const student = backend.sessionService.createSession({
      userId: anna.userId,
      authMethod: "qr_card",
      sharedDevice: true,
    });
    const setting = async (method: "GET" | "PUT", payload?: Record<string, unknown>) =>
      backend.app.inject({
        method,
        url: "/api/v2/auth/ai-feedback",
        headers: { host: "ide.test.local", authorization: `Bearer ${student.accessToken}` },
        ...(payload !== undefined ? { payload } : {}),
      });
    expect((await setting("GET")).json()).toEqual({ optOut: false });
    expect((await setting("PUT", { optOut: "ja" })).statusCode).toBe(400);
    expect((await setting("PUT", { optOut: true })).json()).toEqual({ optOut: true });
    expect((await setting("GET")).json()).toEqual({ optOut: true });

    const after = await listSubmissions();
    expect(after.omittedByAiOptOut).toBe(1);
    expect(after.submissions.map((submission) => submission.submissionId)).toEqual([benId]);

    const hint = await hintFor(annaId!, { kind: "workspace_root" });
    expect(hint.statusCode).toBe(403);
    expect(hint.json()).toMatchObject({ code: "ai_opt_out_enforced" });
    expect((await hintFor(benId!, { kind: "workspace_root" })).statusCode).toBe(201);

    const draft = (selectedSubmissionIds: readonly string[]) =>
      ask("POST", "plenum-drafts", { modelLabel: "m", summaryMd: "s", selectedSubmissionIds });
    const blocked = await draft([annaId!, benId!]);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ code: "ai_opt_out_enforced" });
    expect((await draft([benId!])).statusCode).toBe(201);

    expect((await setting("PUT", { optOut: false })).statusCode).toBe(200);
    expect((await listSubmissions()).submissions).toHaveLength(2);
  });

  it("also respects the objection of a partner, but not of a teacher who helped", async () => {
    run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id IN (?, ?)", ben.userId, env.teacherId);
    const join = (userId: number, role: string) =>
      run(
        `INSERT INTO workspace_collaborators (workspace_id, user_id, collab_role, color_slot, joined_at, left_at)
         VALUES (?, ?, ?, 1, 1, 2)`,
        anna.workspaceId,
        userId,
        role,
      );
    join(env.teacherId, "teacher_guest");
    expect((await listSubmissions()).omittedByAiOptOut).toBe(1);
    join(ben.userId, "navigator");
    expect(await listSubmissions()).toMatchObject({ omittedByAiOptOut: 2, submissions: [] });
  });

  it("leaves learners who object out of the statistics", async () => {
    for (let index = 0; index < 3; index += 1) {
      seedStudentSubmission(backend, {
        schoolId: env.schoolId,
        courseId: env.courseId,
        assignmentId: env.assignmentId,
        username: `s${index}`,
        displayName: `S${index}`,
        email: `s${index}@schule.example`,
        code: "",
      });
    }
    expect((await ask("GET", "analytics")).json()).toMatchObject({ cohortSize: 5 });
    run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id = ?", ben.userId);
    expect((await ask("GET", "analytics")).statusCode).toBe(403);
  });

  it("hides assignments in exam mode until they are over", async () => {
    const statusFor = async (preset: string, visibility: string, dueAt: string | null) => {
      run(
        "UPDATE assignments SET preset = ?, visibility = ?, due_at = ? WHERE id = ?",
        preset,
        visibility,
        dueAt,
        env.assignmentId,
      );
      return (await ask("GET", "submissions")).statusCode;
    };
    const past = "2020-01-01T10:00:00.000Z";
    const future = "2099-01-01T10:00:00.000Z";
    const submissionId = (await listSubmissions()).submissions[0]!.submissionId;

    expect(await statusFor("exam", "visible", null)).toBe(404);
    expect((await hintFor(submissionId, { kind: "workspace_root" })).statusCode).toBe(404);
    expect((await ask("GET", "analytics")).statusCode).toBe(404);
    expect(await statusFor("exam", "locked", future)).toBe(404);
    expect(await statusFor("exam", "visible", past)).toBe(200);
    expect(await statusFor("exam", "archived", null)).toBe(200);
    expect(await statusFor("practice", "visible", future)).toBe(200);
  });
});
