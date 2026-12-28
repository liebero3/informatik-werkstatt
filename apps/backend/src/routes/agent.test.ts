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
            baseSha256: sha256Hex("class Main { void run() { /* ok */ } }"),
            body: "Prüfe den leeren Zustand der Warteschlange.",
          },
        ],
      },
    });
    expect(draftHintRes.statusCode).toBe(201);
    expect(draftHintRes.json()).toMatchObject({
      results: [
        { status: "created", visibility: "draft", submissionId: normalSub.submissionId },
      ],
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

  it("enforces allowedCourses authorization, whitespace-only name & profile TTL caps, demoted-owner rejection, and one result per hint of a batch", async () => {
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

    // 4. A deleted submission rejects its own hint and names it; the others are stored.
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

    const batchRes = await backend.app.inject({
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
            body: "Stored although the second one fails",
          },
          {
            submissionId: missingSubId,
            targetRef: { kind: "workspace_root" },
            body: "Missing workspace",
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(201);
    expect(batchRes.json()).toMatchObject({
      results: [
        { index: 0, submissionId: validSubId, status: "created" },
        { index: 1, submissionId: missingSubId, status: "rejected", code: "not_found" },
      ],
    });
    const issueCount = backend.dbManager.read((db) =>
      db
        .prepare("SELECT COUNT(*) AS cnt FROM workspace_issues WHERE workspace_id = ?")
        .get(student.workspaceId),
    ) as { cnt: number };
    expect(issueCount.cnt).toBe(1);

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

describe("Agent-API privacy, hints and plenum drafts", () => {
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

  const hintFor = (
    submissionId: string,
    targetRef: Record<string, unknown>,
    baseSha256?: string,
  ) =>
    ask("POST", "hints", {
      hints: [{ submissionId, targetRef, body: "Tipp", ...(baseSha256 && { baseSha256 }) }],
    });

  const lines = (filePath: string, startLine: number, endLine = startLine) => ({
    kind: "text_range",
    filePath,
    startLine,
    startCol: 1,
    endLine,
    endCol: 1,
  });

  const postHints = async (...hints: unknown[]) => {
    const res = await ask("POST", "hints", { hints });
    return {
      status: res.statusCode,
      results: (res.json() as { results: Array<Record<string, unknown>> }).results,
    };
  };

  interface IssueRow {
    readonly id: number;
    readonly body: string;
    readonly visibility: string;
    readonly target_ref_json: string;
  }
  const issues = () =>
    backend.dbManager.read((db) =>
      db.prepare("SELECT * FROM workspace_issues ORDER BY id").all(),
    ) as unknown as IssueRow[];

  /** What the learner does between two requests of the agent. */
  const editFile = (fileId: number, code: string) =>
    run(
      "UPDATE workspace_files SET content_text = ?, content_sha256 = ? WHERE id = ?",
      code,
      sha256Hex(code),
      fileId,
    );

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
    const hint = await hintFor(
      submissions[1]!.submissionId,
      lines("liste.html", 1),
      submissions[1]!.files[0]!.sha256,
    );
    expect(hint.statusCode).toBe(201);
  });

  it("anchors hints in the stored file, not in the redacted one", async () => {
    const submission = (await listSubmissions()).submissions[0]!;
    const file = submission.files[0]!;
    const line = file.content.untrusted.split("\n")[2]!;
    const startCol = line.indexOf("Math.max") + 1;
    const res = await hintFor(
      submission.submissionId,
      { ...lines(file.path.untrusted, 3), startCol, endCol: startCol + 8 },
      file.sha256,
    );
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
      const res = await hintFor(
        submissionId,
        { ...shown, filePath: "automat.json" },
        files[0]!.sha256,
      );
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
      const res = await hintFor(
        submission.submissionId,
        { ...lines(file.path.untrusted, 2), startCol, endCol: startCol + text.length },
        file.sha256,
      );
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
    expect(hint.statusCode).toBe(422);
    expect(hint.json()).toMatchObject({ code: "ai_opt_out_enforced" });
    expect(issues()).toHaveLength(0);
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

  it("answers a repeated batch with the hints that are already there", async () => {
    const [first, second] = (await listSubmissions()).submissions;
    const file = second!.files[0]!;
    const batch = [
      { submissionId: first!.submissionId, targetRef: { kind: "workspace_root" }, body: "Gut" },
      {
        submissionId: second!.submissionId,
        targetRef: lines(file.path.untrusted, 1),
        baseSha256: file.sha256,
        idempotencyKey: "lauf-1:2",
        body: "Hier fehlt etwas",
      },
    ];
    const before = await postHints(...batch);
    expect(before.status).toBe(201);
    expect(before.results.map((result) => result["status"])).toEqual(["created", "created"]);

    // The reply got lost and the learner went on working before the agent tries again.
    editFile(ben.fileId, "");
    const after = await postHints(...batch, batch[0]);
    expect(after.status).toBe(200);
    expect(after.results.map((result) => result["status"])).toEqual(Array(3).fill("duplicate"));
    expect(after.results.map((result) => result["issueId"])).toEqual(
      [0, 1, 0].map((index) => before.results[index]!["issueId"]),
    );
    expect(issues()).toHaveLength(2);
  });

  it("does not take an invalid place for a repetition of the stored hint", async () => {
    editFile(ben.fileId, "class Main {\n}");
    const { submissionId, files } = (await listSubmissions()).submissions[1]!;
    const hint = { submissionId, targetRef: lines("Main.java", 2), body: "Tipp" };
    const first = { ...hint, baseSha256: files[0]!.sha256 };
    expect((await postHints(first)).results).toMatchObject([{ status: "created" }]);

    editFile(ben.fileId, "class Main { }");
    const { sha256 } = (await listSubmissions()).submissions[1]!.files[0]!;
    const { results } = await postHints({ ...hint, baseSha256: sha256 }, hint, first);
    expect(results).toMatchObject([
      { status: "rejected", code: "line_out_of_range" },
      { status: "rejected", code: "invalid_hint" },
      { status: "duplicate" },
    ]);

    // Read after the first request, but changed again since; and a hash nobody has listed.
    editFile(ben.fileId, "class Main { int x; }");
    const outdated = [sha256, "0".repeat(64)].map((baseSha256) => ({ ...hint, baseSha256 }));
    expect((await postHints(...outdated, first)).results).toMatchObject([
      { status: "rejected", code: "stale" },
      { status: "rejected", code: "stale" },
      { status: "duplicate" },
    ]);

    run("DELETE FROM workspace_files WHERE id = ?", ben.fileId);
    expect((await postHints(hint, ...outdated, first)).results).toMatchObject([
      { status: "rejected", code: "invalid_hint" },
      { status: "rejected", code: "unknown_file" },
      { status: "rejected", code: "unknown_file" },
      { status: "duplicate" },
    ]);
  });

  it("replaces an own draft with the same key, but nothing a teacher has handled", async () => {
    const { submissionId } = (await listSubmissions()).submissions[1]!;
    const send = async (body: string) =>
      (
        await postHints({
          submissionId,
          targetRef: { kind: "workspace_root" },
          idempotencyKey: "k",
          body,
        })
      ).results[0]!;

    const { issueId } = await send("alt");
    expect(await send("neu")).toMatchObject({ status: "replaced", issueId, number: 1 });
    expect(issues()).toMatchObject([{ body: "neu" }]);

    for (const change of [
      "visibility = 'student_visible'",
      "status = 'resolved'",
      "updated_at = '2099-01-01T00:00:00.000Z'",
    ]) {
      run(
        "UPDATE workspace_issues SET visibility = 'draft', status = 'open', updated_at = created_at",
      );
      run(`UPDATE workspace_issues SET ${change}`);
      expect(await send("noch neuer")).toMatchObject({
        status: "rejected",
        code: "already_handled",
      });
      expect(await send("neu")).toMatchObject({ status: "duplicate", issueId });
    }
    expect(issues()).toMatchObject([{ body: "neu" }]);
  });

  it("does not let two hints of one request overwrite each other", async () => {
    const { submissionId } = (await listSubmissions()).submissions[1]!;
    const hint = { submissionId, targetRef: { kind: "workspace_root" }, idempotencyKey: "1" };
    for (const status of ["created", "duplicate", "duplicate"]) {
      const { results } = await postHints({ ...hint, body: "eins" }, { ...hint, body: "zwei" });
      expect(results).toMatchObject([
        { status },
        { status: "rejected", code: "idempotency_key_reused" },
      ]);
      expect(issues()).toMatchObject([{ body: "eins" }]);
    }
  });

  it("rejects hints for outdated files, unknown files and missing lines one by one", async () => {
    const submission = (await listSubmissions()).submissions[0]!;
    const { submissionId } = submission;
    const file = submission.files[0]!;
    const hint = (targetRef: Record<string, unknown>, baseSha256?: string) => ({
      submissionId,
      targetRef,
      body: "Tipp",
      ...(baseSha256 && { baseSha256 }),
    });
    const path = file.path.untrusted;
    const current = file.sha256;
    const { status, results } = await postHints(
      hint(lines(path, 4), current),
      hint(lines(path, 5), current),
      hint(lines(path, 3, 2), current),
      hint(lines("GibtsNicht.java", 1), current),
      hint(lines("Anna_A_Loesung.java", 1), current),
      hint(lines(path, 1)),
      hint(lines(path, 1), "0".repeat(64)),
      // The hash of the stored file would confirm a guessed name.
      hint(lines(path, 1), sha256Hex(ANNA_CODE)),
      hint({ kind: "sql_task", filePath: "GibtsNicht.sql" }, current),
      hint({ kind: "workspace_root" }, current),
    );
    expect(status).toBe(201);
    expect(results.map((result) => result["code"] ?? result["status"])).toEqual([
      "created",
      "line_out_of_range",
      "line_out_of_range",
      "unknown_file",
      "unknown_file",
      "invalid_hint",
      "stale",
      "stale",
      "unknown_file",
      "invalid_hint",
    ]);
    expect(issues()).toHaveLength(1);

    editFile(anna.fileId, "// neu");
    const late = await hintFor(submissionId, lines(path, 2), current);
    expect(late.statusCode).toBe(422);
    expect(late.json()).toMatchObject({ code: "stale", results: [{ code: "stale" }] });
  });

  it("keeps the columns of a hint inside its line", async () => {
    const submission = (await listSubmissions()).submissions[1]!;
    const { path, sha256 } = submission.files[0]!;
    await hintFor(
      submission.submissionId,
      { ...lines(path.untrusted, 1), endCol: 5000 },
      sha256,
    );
    expect(JSON.parse(issues()[0]!.target_ref_json)).toMatchObject({
      startCol: 1,
      endCol: "class Main { } // Ben".length + 1,
    });
  });

  it("does not store a range that ends before it starts", async () => {
    const submission = (await listSubmissions()).submissions[0]!;
    const { path, sha256 } = submission.files[0]!;
    const { results } = await postHints(
      ...[lines(path.untrusted, 3), lines(path.untrusted, 2, 3)].map((targetRef) => ({
        submissionId: submission.submissionId,
        targetRef: { ...targetRef, startCol: 9, endCol: 2 },
        baseSha256: sha256,
        body: "Tipp",
      })),
    );
    expect(results).toMatchObject([{ status: "created" }, { status: "created" }]);
    expect(issues().map((issue) => JSON.parse(issue.target_ref_json) as unknown)).toMatchObject([
      { startLine: 3, startCol: 9, endLine: 3, endCol: 9 },
      { startLine: 2, startCol: 9, endLine: 3, endCol: 2 },
    ]);
  });

  it("anchors a hint again when it is confirmed for a newer state", async () => {
    const send = async () => {
      const { submissionId, files } = (await listSubmissions()).submissions[1]!;
      return (await hintFor(submissionId, lines("Main.java", 1), files[0]!.sha256)).json() as {
        results: unknown[];
      };
    };
    const own = async () =>
      ((await ask("GET", "hints")).json() as { hints: Array<{ stale: boolean }> }).hints;
    await send();
    expect(await own()).toMatchObject([{ stale: false }]);
    editFile(ben.fileId, "class Main { int x; }");
    expect(await own()).toMatchObject([{ stale: true }]);
    expect((await send()).results).toMatchObject([{ status: "replaced" }]);
    expect(await own()).toMatchObject([{ stale: false }]);
  });

  it("anchors a hint again although the request also has it for the older state", async () => {
    const hint = async () => {
      const { submissionId, files } = (await listSubmissions()).submissions[1]!;
      const targetRef = lines("Main.java", 1);
      return { submissionId, targetRef, baseSha256: files[0]!.sha256, body: "Tipp" };
    };
    const old = await hint();
    await postHints(old);
    editFile(ben.fileId, "class Main { int x; }");
    const current = await hint();
    expect((await postHints(old, current)).results).toMatchObject([
      { status: "duplicate" },
      { status: "replaced" },
    ]);
    // The stored hint now belongs to the newer state.
    expect((await postHints(old, current)).results).toMatchObject([
      { status: "rejected", code: "stale" },
      { status: "duplicate" },
    ]);
  });

  it("links a draft to its file again after the file was deleted and restored", async () => {
    const { submissionId, files } = (await listSubmissions()).submissions[1]!;
    const send = async () =>
      (
        await postHints({
          submissionId,
          targetRef: lines("Main.java", 1),
          baseSha256: files[0]!.sha256,
          body: "Tipp",
        })
      ).results;
    const own = async () =>
      ((await ask("GET", "hints")).json() as { hints: Array<{ stale: boolean }> }).hints;
    // Deleting a file clears the link.
    const unlink = () => run("UPDATE workspace_issues SET file_id = NULL");
    await send();
    unlink();
    expect(await own()).toMatchObject([{ stale: true }]);
    expect(await send()).toMatchObject([{ status: "replaced" }]);
    expect(await own()).toMatchObject([{ stale: false }]);

    run("UPDATE workspace_issues SET visibility = 'student_visible'");
    unlink();
    expect(await send()).toMatchObject([{ status: "duplicate" }]);
  });

  it("says that a handled hint is not confirmed for a newer state", async () => {
    const hint = async () => {
      const { submissionId, files } = (await listSubmissions()).submissions[1]!;
      const targetRef = lines("Main.java", 1);
      return { submissionId, targetRef, baseSha256: files[0]!.sha256, body: "Tipp" };
    };
    const old = await hint();
    await postHints(old);
    const code = "class Main { int x; }";
    for (const change of ["visibility = 'student_visible'", "status = 'resolved'"]) {
      editFile(ben.fileId, "class Main { } // Ben");
      run("UPDATE workspace_issues SET visibility = 'draft', status = 'open'");
      run(`UPDATE workspace_issues SET ${change}`);
      expect((await postHints(old)).results).toMatchObject([{ status: "duplicate" }]);
      // Agents see the same placeholder and the same hash as before.
      editFile(ben.fileId, "class Main { } // Bén");
      expect((await hint()).baseSha256).toBe(old.baseSha256);
      expect((await postHints(old)).results).toMatchObject([{ status: "duplicate" }]);

      editFile(ben.fileId, code);
      const before = issues();
      const { status, results } = await postHints(await hint());
      expect(status).toBe(422);
      expect(results).toMatchObject([{ status: "rejected", code: "already_handled" }]);
      // Repeating the first request is still only a repetition.
      expect((await postHints(old)).results).toMatchObject([{ status: "duplicate" }]);
      expect(issues()).toEqual(before);
    }
  });

  it("names malformed entries and unknown fields instead of dropping them", async () => {
    const { submissionId } = (await listSubmissions()).submissions[1]!;
    const hint = { submissionId, targetRef: { kind: "workspace_root" }, body: "Tipp" };
    const { status, results } = await postHints(
      hint,
      { ...hint, body: "x".repeat(8001) },
      { ...hint, baseVersion: 3 },
      { ...hint, targetRef: { ...lines("Main.java", 0) } },
      { ...hint, targetRef: { kind: "sql_task", filePath: "a.sql", line: 1 } },
      { ...hint, targetRef: { kind: "file" } },
      { ...hint, targetRef: null },
      { ...hint, submissionId: "sub_erfunden" },
      null,
    );
    expect(status).toBe(201);
    expect(results.map((result) => result["message"])).toEqual([
      undefined,
      "/body must not have more than 8000 characters",
      "must not have additional properties: baseVersion",
      "/targetRef/startLine must be >= 1",
      "/targetRef must not have additional properties: line",
      "/targetRef/kind is not a known kind",
      "/targetRef/kind is not a known kind",
      "Invalid or mismatched submissionId",
      "must be object",
    ]);
    expect(results.map((result) => result["index"])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    for (const payload of [{ hints: [hint], runId: "1" }, { hints: [] }, {}]) {
      const res = await ask("POST", "hints", payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "validation_error" });
    }
    expect((await ask("POST", "hints", { hints: [hint], runId: "1" })).json()).toMatchObject({
      message: "body must not have additional properties: runId",
    });
  });

  it("lists only the hints of the asking key and keeps names out of them", async () => {
    const [first, second] = (await listSubmissions()).submissions;
    const root = { targetRef: { kind: "workspace_root" }, body: "Tipp" };
    await postHints(
      { ...root, submissionId: first!.submissionId, idempotencyKey: "a", clusterKey: "leerfall" },
      { ...root, submissionId: second!.submissionId },
    );
    // A teacher corrects one of them, another key writes a third.
    run("UPDATE workspace_issues SET body = 'Anna, prüfe size()' WHERE idempotency_key = 'a'");
    run(
      `INSERT INTO workspace_issues (workspace_id, number, target_ref_json, orig_target_ref_json,
                                     category, body, author_kind, author_name, author_key_id)
       VALUES (?, 99, '{}', '{}', 'hint', 'fremd', 'agent', 'x', 4711)`,
      anna.workspaceId,
    );

    const res = await ask("GET", "hints");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/anna|fremd/i);
    expect(res.json()).toMatchObject({
      hints: [
        {
          submissionId: first!.submissionId,
          idempotencyKey: "a",
          clusterKey: "leerfall",
          visibility: "draft",
          status: "open",
          body: "Person1, prüfe size()",
          stale: null,
        },
        { submissionId: second!.submissionId, body: "Tipp" },
      ],
    });

    run("UPDATE users SET ai_feedback_opt_out = 1 WHERE id = ?", anna.userId);
    expect((await ask("GET", "hints")).json()).toMatchObject({
      hints: [{ submissionId: second!.submissionId }],
    });
  });

  describe("plenum drafts", () => {
    const save = (extra: Record<string, unknown>) =>
      ask("POST", "plenum-drafts", {
        modelLabel: "m",
        summaryMd: "s",
        selectedSubmissionIds: [],
        ...extra,
      });
    const briefings = () =>
      backend.dbManager.read((db) =>
        db.prepare("SELECT * FROM assignment_briefings ORDER BY id").all(),
      ) as unknown as Array<{ readonly summary_md: string; readonly briefing_json: string }>;

    it("counts the learners of a mistake itself and keeps the link to their submissions", async () => {
      run(
        `INSERT INTO workspaces (owner_id, course_id, assignment_id, kind, name)
         VALUES (?, ?, ?, 'java', 'Zweiter Versuch')`,
        ben.userId,
        env.courseId,
        env.assignmentId,
      );
      const ids = (await listSubmissions()).submissions.map((submission) => submission.submissionId);
      const res = await save({
        selectedSubmissionIds: [ids[1]],
        clusters: [{ label: "Leerfall", clusterKey: "leerfall", submissionIds: [...ids, ids[0]] }],
      });
      expect(res.statusCode).toBe(201);
      const stored = JSON.parse(briefings()[0]!.briefing_json) as {
        clusters: Array<{ workspaceIds: number[] }>;
      };
      expect(stored).toMatchObject({
        selectedWorkspaceIds: [ben.workspaceId],
        clusters: [{ label: "Leerfall", clusterKey: "leerfall", count: 2 }],
      });
      expect(stored.clusters[0]!.workspaceIds).toHaveLength(3);
    });

    it("rejects invented numbers and submissions that must not be shown", async () => {
      const [annaId, benId] = (await listSubmissions()).submissions.map((s) => s.submissionId);
      const cluster = { label: "erfunden", submissionIds: [annaId, benId] };
      const invented = await save({ clusters: [{ ...cluster, count: 9999 }] });
      expect(invented.statusCode).toBe(400);
      expect(invented.json()).toMatchObject({
        message: "body/clusters/0 must not have additional properties: count",
      });
      expect((await save({ clusters: [{ label: "leer", submissionIds: [] }] })).statusCode).toBe(400);
      expect(
        (await save({ clusters: [{ label: "x", submissionIds: ["sub_erfunden"] }] })).json(),
      ).toMatchObject({ code: "invalid_submission_id", submissionId: "sub_erfunden" });

      run("UPDATE workspaces SET showcase_opt_out = 1 WHERE id = ?", ben.workspaceId);
      const hidden = await save({ clusters: [cluster] });
      expect(hidden.statusCode).toBe(403);
      expect(hidden.json()).toMatchObject({ code: "opt_out_enforced", submissionId: benId });
      expect(briefings()).toHaveLength(0);
    });

    it("does not store a repeated draft twice and replaces it only while it is a draft", async () => {
      const first = await save({});
      const again = await save({});
      expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
      const { briefingId } = first.json() as { briefingId: string };
      expect(again.json()).toMatchObject({ briefingId, result: "duplicate" });

      expect((await save({ idempotencyKey: "k" })).statusCode).toBe(201);
      expect((await save({ idempotencyKey: "k", summaryMd: "neu" })).json()).toMatchObject({
        result: "replaced",
      });
      expect(briefings().map((row) => row.summary_md)).toEqual(["s", "neu"]);

      run("UPDATE assignment_briefings SET status = 'active'");
      const late = await save({ idempotencyKey: "k", summaryMd: "zu spät" });
      expect(late.statusCode).toBe(409);
      expect(late.json()).toMatchObject({ code: "already_handled" });
      expect(briefings().map((row) => row.summary_md)).toEqual(["s", "neu"]);
    });
  });
});
