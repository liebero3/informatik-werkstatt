import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from "jose";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { encryptDockSecret } from "./dock-secret.js";
import { releaseExamAttemptGrades } from "./lms-grade-outbox.js";
import {
  computeOAuth1aSignature,
  verifyOAuth1aSignature,
} from "./lti11/lti11-dock.js";
import {
  assertAllowedLtiOutboundUrl,
  buildAgsScoresUrl,
  buildLti11ReplaceResultXml,
  computeOAuthBodyHash,
  formatLti11ScoreText,
  LTI_AGS_ENDPOINT_CLAIM,
  LTI_AGS_SCOPE_SCORE,
  normalizeLti11Score,
  parseLti11PoxResponse,
} from "./lti-outcomes.js";

const HOST = "ide.test.local";
const ISSUER = "https://moodle.school.local";
const LTI11_KEY = "moodle-exam-key";
const LTI11_SECRET = "super-secret-exam-passback-key-1234";
const LTI13_CLIENT_ID = "moodle-exam-client";
const LTI13_DEPLOYMENT_ID = "dep-exam-1";
const MASTER_KEY = "test-master-key-for-lti-exams-187";
const FORM_HEADERS = {
  host: HOST,
  "content-type": "application/x-www-form-urlencoded",
};

function parseOAuthHeader(header: string): Array<[string, string]> {
  expect(header.startsWith("OAuth ")).toBe(true);
  const body = header.slice("OAuth ".length);
  const pairs: Array<[string, string]> = [];
  for (const part of body.split(",")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = decodeURIComponent(trimmed.slice(0, eqIdx).trim());
    if (key === "realm") {
      continue;
    }
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    const unquoted =
      rawVal.startsWith('"') && rawVal.endsWith('"')
        ? rawVal.slice(1, -1)
        : rawVal;
    pairs.push([key, decodeURIComponent(unquoted)]);
  }
  return pairs;
}

function poxResponseXml(codeMajor: string, description = "Score updated"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<imsx_POXEnvelopeResponse xmlns="http://www.imsglobal.org/services/ltiv1p1/xsd/imsoms_v1p0">
  <imsx_POXHeader>
    <imsx_POXResponseHeaderInfo>
      <imsx_version>V1.0</imsx_version>
      <imsx_messageIdentifier>resp-1</imsx_messageIdentifier>
      <imsx_statusInfo>
        <imsx_codeMajor>${codeMajor}</imsx_codeMajor>
        <imsx_severity>status</imsx_severity>
        <imsx_description>${description}</imsx_description>
      </imsx_statusInfo>
    </imsx_POXResponseHeaderInfo>
  </imsx_POXHeader>
  <imsx_POXBody><replaceResultResponse/></imsx_POXBody>
</imsx_POXEnvelopeResponse>`;
}

describe("LTI Exam Launch & Grade Passback (#187)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createHarness(options?: {
    readonly fetchImpl?: typeof fetch;
    readonly pollIntervalMs?: number;
    readonly autoDrain?: boolean;
  }) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-lti-exams-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({
      keys: [
        {
          ...(await exportJWK(publicKey)),
          kid: "moodle-exam-k1",
          alg: "RS256",
          use: "sig",
        },
      ],
    });

    const config = loadConfigFromEnv({
      OIDE_DATA_DIR: dir,
      OIDE_IDE_HOST: HOST,
      OIDE_IDE_ORIGIN: `https://${HOST}`,
      OIDE_EMBED_HOST: "embed.test.local",
      OIDE_SANDBOX_HOST: "sandbox.test.local",
      OIDE_AGENT_TOKEN_MASTER_KEY: MASTER_KEY,
      OIDE_DOCK_LTI11: "1",
      OIDE_LOG_LEVEL: "silent",
    });

    const backend: BackendApp = createApp(config, {
      lti13JwksResolver: () => jwks,
      ...(options?.fetchImpl !== undefined
        ? { ltiGradeFetch: options.fetchImpl }
        : {}),
      gradeOutboxPollIntervalMs: options?.pollIntervalMs ?? 0,
      gradeOutboxAutoDrain: options?.autoDrain ?? false,
    });
    cleanups.push(() => backend.close());
    await backend.app.ready();

    const schoolId = backend.sessionService.ensureDefaultSchool();
    backend.dbManager.writeTx((db) => {
      const p11 = db
        .prepare(
          `INSERT INTO dock_platforms (
             school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, enabled
           ) VALUES (?, 'lti11', 'Moodle 1.1', ?, ?, '', '{}', 1)`,
        )
        .run(schoolId, ISSUER, LTI11_KEY);
      const p11Id = Number(p11.lastInsertRowid);
      db.prepare("UPDATE dock_platforms SET secret_enc = ? WHERE id = ?").run(
        encryptDockSecret(LTI11_SECRET, MASTER_KEY, p11Id),
        p11Id,
      );

      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, enabled
         ) VALUES (?, 'lti13', 'Moodle 1.3', ?, ?, ?, ?, 1)`,
      ).run(
        schoolId,
        ISSUER,
        LTI13_CLIENT_ID,
        LTI13_DEPLOYMENT_ID,
        JSON.stringify({
          authEndpoint: `${ISSUER}/mod/lti/auth.php`,
          jwksUri: `${ISSUER}/mod/lti/certs.php`,
          tokenEndpoint: `${ISSUER}/mod/lti/token.php`,
        }),
      );
    }, "test:seed-platforms");

    const redeem = async (res: { statusCode: number; headers: Record<string, unknown>; body: string }) => {
      expect(res.statusCode, res.body).toBe(303);
      expect(res.headers["set-cookie"]).toBeUndefined();
      const location = String(res.headers["location"]);
      expect(location.startsWith("/app/dock-handoff#")).toBe(true);
      const fragment = new URLSearchParams(location.split("#")[1]!);
      const exchange = await backend.app.inject({
        method: "POST",
        url: "/api/v2/auth/exchange",
        headers: { host: HOST },
        payload: { exchangeToken: fragment.get("code")! },
      });
      expect(exchange.statusCode).toBe(200);
      expect(exchange.headers["set-cookie"]).toBeUndefined();
      const session = exchange.json<{
        accessToken: string;
        principal: { userId: string; schoolRole: string; authMethod: string };
      }>();
      return {
        fragment,
        next: fragment.get("next"),
        courseId: fragment.get("course")!,
        examId: fragment.get("exam"),
        userId: session.principal.userId,
        schoolRole: session.principal.schoolRole,
        accessToken: session.accessToken,
      };
    };

    const launchLti11 = async (opts: {
      user: string;
      role: "Instructor" | "Learner";
      contextId?: string;
      resourceLinkId?: string;
      title?: string;
      custom?: Record<string, string>;
      outcomeServiceUrl?: string;
      sourcedId?: string;
    }) => {
      const params: Record<string, string> = {
        lti_message_type: "basic-lti-launch-request",
        lti_version: "LTI-1p0",
        oauth_consumer_key: LTI11_KEY,
        oauth_signature_method: "HMAC-SHA1",
        oauth_timestamp: String(Math.floor(Date.now() / 1000)),
        oauth_nonce: randomUUID(),
        oauth_version: "1.0",
        user_id: opts.user,
        lis_person_name_full: `User ${opts.user}`,
        roles: opts.role,
        context_id: opts.contextId ?? "ctx-exam-11",
        context_label: "IF-Q1",
        context_title: "Informatik Q1",
        ...(opts.resourceLinkId !== undefined
          ? { resource_link_id: opts.resourceLinkId }
          : {}),
        ...(opts.title !== undefined ? { resource_link_title: opts.title } : {}),
        ...(opts.outcomeServiceUrl !== undefined
          ? { lis_outcome_service_url: opts.outcomeServiceUrl }
          : {}),
        ...(opts.sourcedId !== undefined
          ? { lis_result_sourcedid: opts.sourcedId }
          : {}),
        ...Object.fromEntries(
          Object.entries(opts.custom ?? {}).map(([k, v]) => [`custom_${k}`, v]),
        ),
      };
      const sig = computeOAuth1aSignature(
        "POST",
        `https://${HOST}/dock/lti11/launch`,
        params,
        LTI11_SECRET,
      );
      const res = await backend.app.inject({
        method: "POST",
        url: "/dock/lti11/launch",
        headers: FORM_HEADERS,
        payload: new URLSearchParams({ ...params, oauth_signature: sig }).toString(),
      });
      return redeem(res);
    };

    const launchLti13 = async (opts: {
      user: string;
      role: "Instructor" | "Learner";
      contextId?: string;
      resourceLinkId?: string;
      title?: string;
      custom?: Record<string, string>;
      ags?: { lineitem?: string; lineitems?: string; scope?: string[] };
    }) => {
      const login = await backend.app.inject({
        method: "GET",
        url: `/dock/lti13/login?iss=${encodeURIComponent(ISSUER)}&client_id=${LTI13_CLIENT_ID}&login_hint=${encodeURIComponent(opts.user)}`,
        headers: { host: HOST },
      });
      expect(login.statusCode).toBe(302);
      const authUrl = new URL(String(login.headers.location));
      const claim = (name: string) =>
        `https://purl.imsglobal.org/spec/lti/claim/${name}`;

      const idToken = await new SignJWT({
        nonce: authUrl.searchParams.get("nonce")!,
        name: `User ${opts.user}`,
        [claim("message_type")]: "LtiResourceLinkRequest",
        [claim("version")]: "1.3.0",
        [claim("deployment_id")]: LTI13_DEPLOYMENT_ID,
        [claim("roles")]: [
          `http://purl.imsglobal.org/vocab/lis/v2/membership#${opts.role}`,
        ],
        [claim("context")]: {
          id: opts.contextId ?? "ctx-exam-13",
          label: "IF-Q1",
          title: "Informatik Q1",
        },
        [claim("resource_link")]: {
          ...(opts.resourceLinkId !== undefined
            ? { id: opts.resourceLinkId }
            : {}),
          ...(opts.title !== undefined ? { title: opts.title } : {}),
        },
        [claim("custom")]: { ...opts.custom },
        ...(opts.ags !== undefined ? { [LTI_AGS_ENDPOINT_CLAIM]: opts.ags } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid: "moodle-exam-k1" })
        .setIssuer(ISSUER)
        .setSubject(opts.user)
        .setAudience(LTI13_CLIENT_ID)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

      const res = await backend.app.inject({
        method: "POST",
        url: "/dock/lti13/launch",
        headers: FORM_HEADERS,
        payload: new URLSearchParams({
          id_token: idToken,
          state: authUrl.searchParams.get("state")!,
        }).toString(),
      });
      return redeem(res);
    };

    return { backend, launchLti11, launchLti13 };
  }

  describe("pure LTI protocol & SSRF helpers", () => {
    it("normalizes LTI 1.1 scores, escapes XML, builds query-preserving AGS score URLs, and enforces SSRF origin matching", () => {
      expect(formatLti11ScoreText(normalizeLti11Score(18, 20))).toBe("0.9");
      expect(formatLti11ScoreText(normalizeLti11Score(0, 20))).toBe("0");
      expect(formatLti11ScoreText(normalizeLti11Score(20, 20))).toBe("1");
      expect(formatLti11ScoreText(normalizeLti11Score(1, 3))).toBe("0.333333");

      const xml = buildLti11ReplaceResultXml({
        messageIdentifier: "msg-1",
        sourcedId: '{"data":{"id":"<42>&\'1\'"}}',
        scoreText: "0.9",
      });
      expect(xml).toContain("&quot;data&quot;");
      expect(xml).toContain("&lt;42&gt;&amp;&apos;1&apos;");
      expect(xml).toContain("<textString>0.9</textString>");

      expect(parseLti11PoxResponse(poxResponseXml("success"))).toEqual({
        codeMajor: "success",
        description: "Score updated",
      });

      // Preserves Moodle query strings such as ?type_id=1
      expect(
        buildAgsScoresUrl(
          "https://moodle.school.local/mod/lti/services.php/2/lineitems/5/lineitem?type_id=1",
        ),
      ).toBe(
        "https://moodle.school.local/mod/lti/services.php/2/lineitems/5/lineitem/scores?type_id=1",
      );
      expect(
        buildAgsScoresUrl("https://moodle.school.local/ags/lineitems/99/"),
      ).toBe("https://moodle.school.local/ags/lineitems/99/scores");

      // SSRF guard: same origin + https allowed, foreign origin or http rejected
      expect(
        assertAllowedLtiOutboundUrl(
          "https://moodle.school.local/mod/lti/service.php",
          ISSUER,
          { allowInsecureLocalhost: false },
        ).origin,
      ).toBe(ISSUER);
      expect(() =>
        assertAllowedLtiOutboundUrl(
          "https://evil.attacker.example/mod/lti/service.php",
          ISSUER,
          { allowInsecureLocalhost: false },
        ),
      ).toThrow(/origin/);
      expect(() =>
        assertAllowedLtiOutboundUrl(
          "http://moodle.school.local/mod/lti/service.php",
          ISSUER,
          { allowInsecureLocalhost: false },
        ),
      ).toThrow(/https/);
    });
  });

  describe("LTI 1.1 Exam Launch & Basic Outcomes Grade Passback", () => {
    it("launches exam for teacher/student, enforces release gate, verifies OAuth1 HMAC-SHA1 + body hash, retries 503 with exponential backoff -> success, and handles permanent 401 & ungraded no-op", async () => {
      const requests: Array<{
        url: string;
        method: string;
        headers: Headers;
        body: string;
      }> = [];
      let student1CallCount = 0;

      const fakeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? init.body : "";
        requests.push({
          url,
          method: init?.method ?? "GET",
          headers,
          body,
        });

        // Student 1: first call returns transient 503, second call verifies signature & succeeds!
        if (body.includes("student-1-sourced")) {
          student1CallCount += 1;
          if (student1CallCount === 1) {
            return new Response("Service Temporarily Unavailable", {
              status: 503,
            });
          }
          return new Response(poxResponseXml("success", "Grade replaced"), {
            status: 200,
            headers: { "content-type": "application/xml" },
          });
        }

        // Student 2: permanent 401 error
        if (body.includes("student-2-sourced")) {
          return new Response(poxResponseXml("failure", "Invalid consumer secret"), {
            status: 401,
            headers: { "content-type": "application/xml" },
          });
        }

        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      // 1. Teacher provisions course via initial launch and creates an exam with canonical examSlug.
      const teacherInit = await launchLti11({
        user: "teacher-11",
        role: "Instructor",
      });
      // Global role stays 'student' (strict role separation), course role is 'teacher'.
      expect(teacherInit.schoolRole).toBe("student");

      const createExamRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacherInit.courseId}/exams`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherInit.accessToken}`,
        },
        payload: {
          title: "Q1 Klausur 1 — Rekursion",
          examSlug: "q1/klausur-1",
          moduleKind: "java",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "4821",
          starterFiles: [{ path: "Main.java", content: "public class Main {}\n" }],
        },
      });
      expect(createExamRes.statusCode, createExamRes.body).toBe(201);
      const exam = createExamRes.json<{ id: string; examSlug: string }>();
      expect(exam.examSlug).toBe("q1/klausur-1");

      // 2. Teacher launches the exam activity from Moodle -> lands on exam control!
      const teacherExamLaunch = await launchLti11({
        user: "teacher-11",
        role: "Instructor",
        resourceLinkId: "rl-exam-11",
        title: "Q1 Klausur 1",
        custom: { exam_slug: "q1/klausur-1" },
      });
      expect(teacherExamLaunch.examId).toBe(exam.id);
      expect(teacherExamLaunch.fragment.get("examView")).toBeNull();
      expect(teacherExamLaunch.next).toBe(`/app/pruefung/${exam.id}/steuerung`);

      // Teacher starts the exam.
      const startRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/state`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
        payload: { state: "running" },
      });
      expect(startRes.statusCode).toBe(200);

      // 3. Three learners launch from Moodle:
      //    - s1: graded LTI 1.1 with JSON sourcedId & query params on outcome URL
      //    - s2: graded LTI 1.1 (will receive permanent 401)
      //    - s3: UNGRADED LTI 1.1 activity (no outcome URL / no sourcedId)
      const s1SourcedId = '{"data":{"instance":"7","user":"student-1-sourced"},"hash":"abc"}';
      const s1OutcomeUrl = `${ISSUER}/mod/lti/service.php?id=7`;

      const s1 = await launchLti11({
        user: "s1",
        role: "Learner",
        resourceLinkId: "rl-exam-11",
        custom: { exam_slug: "q1/klausur-1" },
        outcomeServiceUrl: s1OutcomeUrl,
        sourcedId: s1SourcedId,
      });
      expect(s1.examId).toBe(exam.id);
      expect(s1.fragment.get("examView")).toBeNull();
      expect(s1.next).toBe(`/app/pruefung/${exam.id}`);

      const s2 = await launchLti11({
        user: "s2",
        role: "Learner",
        resourceLinkId: "rl-exam-11",
        custom: { exam_slug: "q1/klausur-1" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "student-2-sourced",
      });
      expect(s2.next).toBe(`/app/pruefung/${exam.id}`);

      const s3 = await launchLti11({
        user: "s3",
        role: "Learner",
        resourceLinkId: "rl-exam-11-ungraded",
        custom: { exam_slug: "q1/klausur-1" },
        // Unscored activity: intentionally omit outcomeServiceUrl & sourcedId!
      });
      expect(s3.next).toBe(`/app/pruefung/${exam.id}`);

      // All three learners enter with start code and submit (Safari cookieless Bearer auth).
      const attemptIds: Record<string, string> = {};
      for (const [label, student] of [
        ["s1", s1],
        ["s2", s2],
        ["s3", s3],
      ] as const) {
        const enter = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${exam.id}/enter`,
          headers: {
            host: HOST,
            authorization: `Bearer ${student.accessToken}`,
          },
          payload: { startCode: "4821" },
        });
        expect(enter.statusCode, `${label} enter`).toBe(200);
        attemptIds[label] = enter.json<{ attemptId: string }>().attemptId;

        const submit = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${exam.id}/submit`,
          headers: {
            host: HOST,
            authorization: `Bearer ${student.accessToken}`,
          },
        });
        expect(submit.statusCode, `${label} submit`).toBe(200);
      }

      // 4. Learner cannot grade, release, or inspect outbox (403).
      const forbiddenGrade = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${exam.id}/attempts/${attemptIds["s1"]}/grade`,
        headers: { host: HOST, authorization: `Bearer ${s1.accessToken}` },
        payload: { points: 20, pointsMax: 20 },
      });
      expect(forbiddenGrade.statusCode).toBe(403);

      const forbiddenRelease = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${s1.accessToken}` },
        payload: {},
      });
      expect(forbiddenRelease.statusCode).toBe(403);

      // 5. Teacher grades all three attempts -> ZERO rows in lms_grade_outbox, ZERO requests sent!
      for (const [label, points] of [
        ["s1", 18],
        ["s2", 14],
        ["s3", 16],
      ] as const) {
        const gradeRes = await backend.app.inject({
          method: "PUT",
          url: `/api/v2/exams/${exam.id}/attempts/${attemptIds[label]}/grade`,
          headers: {
            host: HOST,
            authorization: `Bearer ${teacherExamLaunch.accessToken}`,
          },
          payload: { points, pointsMax: 20 },
        });
        expect(gradeRes.statusCode).toBe(200);
      }

      // Student cannot see unreleased score yet!
      const s1BeforeRelease = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${exam.id}`,
        headers: { host: HOST, authorization: `Bearer ${s1.accessToken}` },
      });
      expect(s1BeforeRelease.statusCode).toBe(200);
      const s1AttemptBefore = s1BeforeRelease.json<{
        attempts: Array<{ resultPoints?: number; releasedAt?: string }>;
      }>().attempts[0]!;
      expect(s1AttemptBefore.resultPoints).toBeUndefined();
      expect(s1AttemptBefore.releasedAt).toBeUndefined();

      // Outbox is STILL completely empty before teacher releases!
      const detailBeforeRelease = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${exam.id}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
      });
      expect(detailBeforeRelease.statusCode).toBe(200);
      const detailBeforeBody = detailBeforeRelease.json<{
        ltiSummary: {
          readyToReleaseCount: number;
          pendingCount: number;
          sentCount: number;
          retryableCount: number;
          failedCount: number;
        };
        attempts: Array<{ lmsPassback?: { outboxStatus?: string } }>;
      }>();
      expect(detailBeforeBody.ltiSummary).toMatchObject({
        readyToReleaseCount: 3,
        pendingCount: 0,
        sentCount: 0,
        retryableCount: 0,
        failedCount: 0,
      });
      expect(
        detailBeforeBody.attempts.every(
          (a) => a.lmsPassback?.outboxStatus === undefined,
        ),
      ).toBe(true);
      expect(requests).toHaveLength(0);

      // 6. Teacher explicitly releases all graded attempts!
      const releaseRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/grades/release`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
        payload: {},
      });
      expect(releaseRes.statusCode).toBe(200);
      const releaseBody = releaseRes.json<{
        releasedAttemptIds: string[];
        enqueuedCount: number;
        skippedUngradedCount: number;
      }>();
      expect(releaseBody.releasedAttemptIds).toHaveLength(3);
      // Only s1 & s2 enqueued; ungraded s3 silently skipped!
      expect(releaseBody.enqueuedCount).toBe(2);
      expect(releaseBody.skippedUngradedCount).toBe(1);

      // Idempotency: calling release again with same attemptIds enqueues 0 duplicates!
      const releaseAgain = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/grades/release`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
        payload: { attemptIds: [attemptIds["s1"]!] },
      });
      expect(releaseAgain.statusCode).toBe(200);
      expect(releaseAgain.json<{ enqueuedCount: number }>().enqueuedCount).toBe(0);

      // Student 1 can now see released score!
      const s1AfterRelease = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${exam.id}`,
        headers: { host: HOST, authorization: `Bearer ${s1.accessToken}` },
      });
      expect(
        s1AfterRelease.json<{ attempts: Array<{ resultPoints: number; resultPointsMax: number }> }>()
          .attempts[0],
      ).toMatchObject({ resultPoints: 18, resultPointsMax: 20 });

      // 7. First drain: s1 hits 503 -> failed_retryable (with backoff); s2 hits 401 -> failed_permanent!
      const t0 = new Date(Date.now() + 1_000);
      const drain1 = await backend.gradeOutboxWorker.drainDue(t0);
      expect(drain1).toEqual({
        processed: 2,
        sent: 0,
        retryable: 1,
        permanent: 1,
      });

      // Verify exact OAuth 1.0a HMAC-SHA1 signature + oauth_body_hash + XML escaping on captured request!
      const req1 = requests.find((r) => r.body.includes("student-1-sourced"))!;
      expect(req1.url).toBe(s1OutcomeUrl);
      expect(req1.body).toContain("<textString>0.9</textString>");
      expect(req1.body).toContain("&quot;instance&quot;");
      const oauthPairs = parseOAuthHeader(req1.headers.get("authorization")!);
      const bodyHashPair = oauthPairs.find(([k]) => k === "oauth_body_hash");
      expect(bodyHashPair?.[1]).toBe(computeOAuthBodyHash(req1.body));
      expect(bodyHashPair?.[1]).toBe(
        createHash("sha1").update(req1.body, "utf8").digest("base64"),
      );
      const sigVerify = verifyOAuth1aSignature({
        method: "POST",
        candidateBaseUrls: [s1OutcomeUrl],
        params: [...oauthPairs, ["id", "7"]],
        consumerSecret: LTI11_SECRET,
        nowSeconds: Math.floor(t0.getTime() / 1000),
      });
      expect(sigVerify.valid, sigVerify.reason).toBe(true);

      // Before backoff expires (t0 + 10s), s1 is NOT retried yet!
      const drainTooEarly = await backend.gradeOutboxWorker.drainDue(
        new Date(t0.getTime() + 10_000),
      );
      expect(drainTooEarly.processed).toBe(0);

      // After backoff expires (t0 + 35s), s1 retries and SUCCEEDS!
      const drain2 = await backend.gradeOutboxWorker.drainDue(
        new Date(t0.getTime() + 35_000),
      );
      expect(drain2).toEqual({
        processed: 1,
        sent: 1,
        retryable: 0,
        permanent: 0,
      });

      // 8. Verify teacher exam detail & outbox status reflect all three outcomes accurately!
      const detailRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${exam.id}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
      });
      expect(detailRes.statusCode).toBe(200);
      const detail = detailRes.json<{
        attempts: Array<{
          attemptId: string;
          state: string;
          sentScore?: number;
          sentAt?: string;
          errorText?: string;
          lmsPassback: {
            mode: string;
            outboxId?: string;
            outboxStatus?: string;
            lastError?: string;
          };
        }>;
        ltiSummary: {
          sentCount: number;
          failedCount: number;
          ungradedCount: number;
        };
      }>();

      const a1 = detail.attempts.find((a) => a.attemptId === attemptIds["s1"])!;
      const a2 = detail.attempts.find((a) => a.attemptId === attemptIds["s2"])!;
      const a3 = detail.attempts.find((a) => a.attemptId === attemptIds["s3"])!;

      expect(a1.state).toBe("sent");
      expect(a1.sentScore).toBe(18);
      expect(a1.sentAt).toBeDefined();
      expect(a1.lmsPassback.mode).toBe("lti11");
      expect(a1.lmsPassback.outboxStatus).toBe("sent");

      expect(a2.state).toBe("error");
      expect(a2.lmsPassback.mode).toBe("lti11");
      expect(a2.lmsPassback.outboxStatus).toBe("failed_permanent");
      expect(a2.lmsPassback.lastError).toContain("401");

      // Ungraded s3: released, mode='ungraded', zero outbox row, zero error!
      expect(a3.state).toBe("checked");
      expect(a3.errorText).toBeUndefined();
      expect(a3.lmsPassback.mode).toBe("ungraded");
      expect(a3.lmsPassback.outboxStatus).toBeUndefined();

      expect(detail.ltiSummary.sentCount).toBe(1);
      expect(detail.ltiSummary.failedCount).toBe(1);
      expect(detail.ltiSummary.ungradedCount).toBe(1);

      // 9. Retry API: cannot retry already-sent s1 (409); CAN retry failed s2 -> resets to pending!
      const retrySentRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/grades/outbox/${a1.lmsPassback.outboxId}/retry`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
        payload: {},
      });
      expect(retrySentRes.statusCode).toBe(409);

      const retryFailedRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${exam.id}/grades/outbox/${a2.lmsPassback.outboxId}/retry`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
        payload: {},
      });
      expect(retryFailedRes.statusCode).toBe(200);
      expect(retryFailedRes.json<{ status: string }>().status).toBe("pending");
    });
  });

  describe("LTI 1.3 Exam Launch & AGS Grade Passback", () => {
    it("exchanges RS256 private_key_jwt verifiable via tool JWKS, POSTs score preserving Moodle ?type_id query, retries 503, handles permanent 403, and treats ungraded AGS launches as clean no-ops", async () => {
      const tokenCalls: Array<{ url: string; body: URLSearchParams }> = [];
      const scoreCalls: Array<{
        url: string;
        auth: string;
        contentType: string;
        payload: Record<string, unknown>;
      }> = [];
      let s1ScoreAttempts = 0;

      const fakeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const bodyStr = typeof init?.body === "string" ? init.body : "";

        if (url === `${ISSUER}/mod/lti/token.php`) {
          const sp = new URLSearchParams(bodyStr);
          tokenCalls.push({ url, body: sp });
          return new Response(
            JSON.stringify({
              access_token: `moodle-ags-tok-${tokenCalls.length}`,
              token_type: "bearer",
              expires_in: 3600,
              scope: LTI_AGS_SCOPE_SCORE,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const payload = JSON.parse(bodyStr) as Record<string, unknown>;
        scoreCalls.push({
          url,
          auth: headers.get("authorization") ?? "",
          contentType: headers.get("content-type") ?? "",
          payload,
        });

        if (payload["userId"] === "moodle-sub-s1") {
          s1ScoreAttempts += 1;
          if (s1ScoreAttempts === 1) {
            return new Response("upstream timeout", { status: 503 });
          }
          return new Response("", { status: 200 });
        }

        if (payload["userId"] === "moodle-sub-s2") {
          return new Response("Forbidden: scope missing", { status: 403 });
        }

        return new Response("", { status: 200 });
      };

      const { backend, launchLti13 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      // Fetch tool's public JWKS so we cryptographically verify the outbound private_key_jwt!
      const jwksRes = await backend.app.inject({
        method: "GET",
        url: "/.well-known/jwks.json",
        headers: { host: HOST },
      });
      expect(jwksRes.statusCode).toBe(200);
      const toolJwks = createLocalJWKSet(jwksRes.json());

      // 1. Teacher creates a course assignment AND links an exam to it (`assignmentId`)!
      const teacherInit = await launchLti13({
        user: "teacher-13",
        role: "Instructor",
      });
      const assignRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacherInit.courseId}/assignments`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherInit.accessToken}`,
        },
        payload: {
          slug: "q2/abschluss-test",
          title: "Q2 Abschlusstest",
          moduleKind: "python",
          preset: "exam",
        },
      });
      expect(assignRes.statusCode).toBe(201);
      const assignmentId = assignRes.json<{ id: string }>().id;

      const examRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacherInit.courseId}/exams`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherInit.accessToken}`,
        },
        payload: {
          title: "Q2 Abschlusstest",
          assignmentId,
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "7391",
        },
      });
      expect(examRes.statusCode).toBe(201);
      const examId = examRes.json<{ id: string }>().id;

      // Teacher launches activity referencing assignment_slug -> resolves to linked exam control!
      const teacherLaunch = await launchLti13({
        user: "teacher-13",
        role: "Instructor",
        resourceLinkId: "rl-ags-1",
        custom: { assignment_slug: "q2/abschluss-test" },
      });
      expect(teacherLaunch.examId).toBe(examId);
      expect(teacherLaunch.next).toBe(`/app/pruefung/${examId}/steuerung`);

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherLaunch.accessToken}`,
        },
        payload: { state: "running" },
      });

      const moodleLineitem = `${ISSUER}/mod/lti/services.php/4/lineitems/12/lineitem?type_id=3`;

      // s1: full AGS score scope + lineitem with query params
      const s1 = await launchLti13({
        user: "moodle-sub-s1",
        role: "Learner",
        resourceLinkId: "rl-ags-1",
        custom: { assignment_slug: "q2/abschluss-test" },
        ags: {
          lineitem: moodleLineitem,
          lineitems: `${ISSUER}/mod/lti/services.php/4/lineitems?type_id=3`,
          scope: [
            "https://purl.imsglobal.org/spec/lti-ags/scope/lineitem",
            LTI_AGS_SCOPE_SCORE,
          ],
        },
      });
      expect(s1.examId).toBe(examId);
      expect(s1.next).toBe(`/app/pruefung/${examId}`);

      // s2: full AGS -> will receive permanent 403
      const s2 = await launchLti13({
        user: "moodle-sub-s2",
        role: "Learner",
        resourceLinkId: "rl-ags-1",
        custom: { assignment_slug: "q2/abschluss-test" },
        ags: {
          lineitem: moodleLineitem,
          scope: [LTI_AGS_SCOPE_SCORE],
        },
      });

      // s3: ungraded activity (AGS claim has lineitems only, no lineitem & no score scope)
      const s3 = await launchLti13({
        user: "moodle-sub-s3",
        role: "Learner",
        resourceLinkId: "rl-ags-ungraded",
        custom: { assignment_slug: "q2/abschluss-test" },
        ags: {
          lineitems: `${ISSUER}/mod/lti/services.php/4/lineitems?type_id=3`,
          scope: ["https://purl.imsglobal.org/spec/lti-ags/scope/result.readonly"],
        },
      });

      const attemptIds: Record<string, string> = {};
      for (const [key, stu] of [
        ["s1", s1],
        ["s2", s2],
        ["s3", s3],
      ] as const) {
        const enter = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/enter`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
          payload: { startCode: "7391" },
        });
        expect(enter.statusCode).toBe(200);
        attemptIds[key] = enter.json<{ attemptId: string }>().attemptId;

        const submit = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/submit`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
        });
        expect(submit.statusCode).toBe(200);
      }

      // Teacher grades all 3 and releases.
      for (const [key, pts, msg] of [
        ["s1", 19.5, "Sehr gut gelöst"],
        ["s2", 12, ""],
        ["s3", 15, ""],
      ] as const) {
        const res = await backend.app.inject({
          method: "PUT",
          url: `/api/v2/exams/${examId}/attempts/${attemptIds[key]}/grade`,
          headers: {
            host: HOST,
            authorization: `Bearer ${teacherLaunch.accessToken}`,
          },
          payload: {
            points: pts,
            pointsMax: 20,
            ...(msg.length > 0 ? { message: msg } : {}),
          },
        });
        expect(res.statusCode).toBe(200);
      }

      const rel = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherLaunch.accessToken}`,
        },
        payload: {},
      });
      expect(rel.statusCode).toBe(200);
      expect(rel.json<{ enqueuedCount: number; skippedUngradedCount: number }>()).toMatchObject({
        enqueuedCount: 2,
        skippedUngradedCount: 1,
      });

      // Drain 1: s1 gets 503 -> retryable; s2 gets 403 -> permanent
      const t0 = new Date(Date.now() + 1_000);
      const d1 = await backend.gradeOutboxWorker.drainDue(t0);
      expect(d1).toEqual({
        processed: 2,
        sent: 0,
        retryable: 1,
        permanent: 1,
      });

      // Verify RS256 private_key_jwt client_assertion against our own published JWKS!
      expect(tokenCalls.length).toBeGreaterThanOrEqual(2);
      const firstTokenReq = tokenCalls[0]!;
      expect(firstTokenReq.body.get("grant_type")).toBe("client_credentials");
      expect(firstTokenReq.body.get("client_assertion_type")).toBe(
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      expect(firstTokenReq.body.get("scope")).toBe(LTI_AGS_SCOPE_SCORE);

      const verifiedAssertion = await jwtVerify(
        firstTokenReq.body.get("client_assertion")!,
        toolJwks,
        {
          issuer: LTI13_CLIENT_ID,
          subject: LTI13_CLIENT_ID,
          audience: `${ISSUER}/mod/lti/token.php`,
          algorithms: ["RS256"],
        },
      );
      expect(typeof verifiedAssertion.payload.jti).toBe("string");

      // Verify AGS score URL preserved ?type_id=3 and sent exact IMS AGS v2 score JSON!
      const s1ScoreReq = scoreCalls.find(
        (c) => c.payload["userId"] === "moodle-sub-s1",
      )!;
      expect(s1ScoreReq.url).toBe(
        `${ISSUER}/mod/lti/services.php/4/lineitems/12/lineitem/scores?type_id=3`,
      );
      expect(s1ScoreReq.contentType).toBe(
        "application/vnd.ims.lis.v1.score+json",
      );
      expect(s1ScoreReq.auth).toMatch(/^Bearer moodle-ags-tok-/);
      expect(s1ScoreReq.payload).toMatchObject({
        userId: "moodle-sub-s1",
        scoreGiven: 19.5,
        scoreMaximum: 20,
        activityProgress: "Completed",
        gradingProgress: "FullyGraded",
        comment: "Sehr gut gelöst",
      });
      expect(typeof s1ScoreReq.payload["timestamp"]).toBe("string");

      // Drain 2 after backoff -> s1 succeeds!
      const d2 = await backend.gradeOutboxWorker.drainDue(
        new Date(t0.getTime() + 35_000),
      );
      expect(d2).toEqual({
        processed: 1,
        sent: 1,
        retryable: 0,
        permanent: 0,
      });

      // Verify single-source exam detail endpoint reflects s1=sent, s2=failed_permanent, and ZERO outbox for s3!
      const detailAfterAgs = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherLaunch.accessToken}`,
        },
      });
      expect(detailAfterAgs.statusCode).toBe(200);
      const agsDetail = detailAfterAgs.json<{
        ltiSummary: {
          sentCount: number;
          failedCount: number;
          pendingCount: number;
          retryableCount: number;
          ungradedCount: number;
        };
        attempts: Array<{
          attemptId: string;
          lmsPassback?: { mode: string; outboxStatus?: string };
        }>;
      }>();
      expect(agsDetail.ltiSummary).toMatchObject({
        sentCount: 1,
        failedCount: 1,
        pendingCount: 0,
        retryableCount: 0,
        ungradedCount: 1,
      });
      expect(
        agsDetail.attempts.find((a) => a.attemptId === attemptIds["s1"])
          ?.lmsPassback,
      ).toMatchObject({ mode: "lti13", outboxStatus: "sent" });
      expect(
        agsDetail.attempts.find((a) => a.attemptId === attemptIds["s2"])
          ?.lmsPassback,
      ).toMatchObject({ mode: "lti13", outboxStatus: "failed_permanent" });
      expect(
        agsDetail.attempts.find((a) => a.attemptId === attemptIds["s3"])
          ?.lmsPassback,
      ).toEqual({ mode: "ungraded" });

      // Unused GET .../grades/outbox endpoint has been removed.
      const removedOutboxList = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}/grades/outbox`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherLaunch.accessToken}`,
        },
      });
      expect(removedOutboxList.statusCode).toBe(404);
    });

    it("rejects numeric LMS IDs in exam_slug, reports unknown exam_slug without creating an exam, resolves by exam title, blocks SSRF URLs, and stops poller cleanly on close", async () => {
      let fetchCalled = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalled += 1;
        return new Response("", { status: 200 });
      };

      // Enable a real short polling timer to verify clean shutdown without timer leaks!
      const { backend, launchLti13 } = await createHarness({
        fetchImpl: fakeFetch,
        pollIntervalMs: 50,
        autoDrain: false,
      });

      const teacher = await launchLti13({
        user: "teacher-edge",
        role: "Instructor",
      });

      // 1. Numeric exam_slug rejected as unusable link (never numeric LMS IDs!).
      const numLaunch = await launchLti13({
        user: "teacher-edge",
        role: "Instructor",
        custom: { exam_slug: "4711" },
      });
      expect(numLaunch.examId).toBeNull();
      expect(numLaunch.next).toBeNull();
      expect(numLaunch.fragment.get("badLink")).toBe("1");
      expect(numLaunch.fragment.get("badSlug")).toBe("4711");

      // 2. Unknown canonical exam_slug reports missingExam=1, never auto-creates an exam!
      const missingStudent = await launchLti13({
        user: "stu-miss",
        role: "Learner",
        custom: { exam_slug: "q1/fehlt-noch" },
      });
      expect(missingStudent.fragment.get("missingExam")).toBe("1");
      expect(missingStudent.fragment.get("slug")).toBeNull();

      const missingTeacher = await launchLti13({
        user: "teacher-edge",
        role: "Instructor",
        custom: { exam_slug: "q1/fehlt-noch" },
      });
      expect(missingTeacher.fragment.get("missingExam")).toBe("1");
      expect(missingTeacher.fragment.get("slug")).toBe("q1/fehlt-noch");

      // 3. Create exam without explicit examSlug -> resolved by activity title!
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Automaten Test 1",
          moduleKind: "automata",
          examMode: "test",
          durationMinutes: 20,
          startCode: "5555",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      // Learner launches with malicious foreign AGS lineitem URL (SSRF attempt)!
      const stu = await launchLti13({
        user: "stu-ssrf",
        role: "Learner",
        resourceLinkId: "rl-title-only",
        title: "Automaten Test 1",
        ags: {
          lineitem: "https://internal.evil.local/lineitems/1",
          scope: [LTI_AGS_SCOPE_SCORE],
        },
      });
      expect(stu.examId).toBe(examId);
      expect(stu.next).toBe(`/app/pruefung/${examId}`);

      const entered = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
        payload: { startCode: "5555" },
      });
      const attemptId = entered.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
      });
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 10, pointsMax: 10 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });

      const drain = await backend.gradeOutboxWorker.drainDue(
        new Date(Date.now() + 1_000),
      );
      expect(drain).toEqual({
        processed: 1,
        sent: 0,
        retryable: 0,
        permanent: 1,
      });
      // SSRF guard stopped it BEFORE any outbound network call!
      expect(fetchCalled).toBe(0);
    });

    it("transitions to failed_permanent after max retry attempts, supports retry-failed, supersedes stale retries on re-grade, rejects POX failure & 302 redirects, and inherits linked assignment instructions", async () => {
      let mode: "network_err" | "pox_failure" | "redirect" | "ok" = "network_err";
      const sentScores: string[] = [];

      const fakeFetch: typeof fetch = async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (mode === "network_err") {
          throw new Error("ECONNRESET");
        }
        if (mode === "pox_failure") {
          return new Response(
            poxResponseXml("failure", "SourcedId rejected by Moodle"),
            { status: 200, headers: { "content-type": "application/xml" } },
          );
        }
        if (mode === "redirect") {
          return new Response("", {
            status: 302,
            headers: { location: "https://attacker.example/steal" },
          });
        }
        const match = /<textString>([^<]+)<\/textString>/.exec(body);
        if (match?.[1] !== undefined) {
          sentScores.push(match[1]);
        }
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-retry",
        role: "Instructor",
      });

      // Create assignment with instructions & starter file, then link exam to it.
      const assignRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          slug: "q1/klausur-linked",
          title: "Verknüpfte Klausur",
          moduleKind: "python",
          preset: "exam",
          instructionsMarkdown: "# Aufgabe 1\nBerechne die Summe.",
          starterFiles: [{ path: "main.py", content: "print(1 + 2)\n" }],
        },
      });
      expect(assignRes.statusCode).toBe(201);
      const assignmentId = assignRes.json<{ id: string }>().id;

      const examRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Verknüpfte Klausur",
          assignmentId,
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "9191",
        },
      });
      expect(examRes.statusCode).toBe(201);
      const examId = examRes.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-retry",
        role: "Learner",
        resourceLinkId: "rl-retry",
        custom: { assignment_slug: "q1/klausur-linked" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-retry-1",
      });
      expect(student.examId).toBe(examId);

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "9191" },
      });
      expect(enter.statusCode).toBe(200);
      const { attemptId, workspaceId } = enter.json<{
        attemptId: string;
        workspaceId: string;
      }>();

      // Exam workspace inherits linked assignment starter files, instructions, and exposes examId!
      const wsRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(wsRes.statusCode).toBe(200);
      const wsDetail = wsRes.json<{
        examId?: string;
        instructionsMarkdown?: string;
        files: Array<{ path: string; content: string }>;
      }>();
      expect(wsDetail.examId).toBe(examId);
      expect(wsDetail.instructionsMarkdown).toContain("Berechne die Summe");
      expect(wsDetail.files.some((f) => f.content === "print(1 + 2)\n")).toBe(true);

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });

      // Grade 10/20 and release.
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 10, pointsMax: 20 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });

      // Simulate 6 consecutive network errors -> attempts 1..5 retryable, attempt 6 permanent!
      let clockMs = Date.now() + 1_000;
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const res = await backend.gradeOutboxWorker.drainDue(new Date(clockMs));
        expect(res, `attempt ${attempt}`).toEqual({
          processed: 1,
          sent: 0,
          retryable: 1,
          permanent: 0,
        });
        // Advance past exponential backoff (cap is 30 min)
        clockMs += 35 * 60_000;
      }
      const finalFail = await backend.gradeOutboxWorker.drainDue(
        new Date(clockMs),
      );
      expect(finalFail).toEqual({
        processed: 1,
        sent: 0,
        retryable: 0,
        permanent: 1,
      });

      // Retry-failed resets it; test POX 200 failure -> permanent.
      mode = "pox_failure";
      const retryFailed1 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(retryFailed1.statusCode).toBe(200);
      expect(retryFailed1.json<{ retriedCount: number }>().retriedCount).toBe(1);

      clockMs += 5_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 1, sent: 0, retryable: 0, permanent: 1 });

      // Test 302 redirect -> rejected permanently (never follows redirects).
      mode = "redirect";
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      clockMs += 5_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 1, sent: 0, retryable: 0, permanent: 1 });

      // Now recover transport & retry-failed -> delivers 0.5!
      mode = "ok";
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      clockMs += 5_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 1, sent: 1, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual(["0.5"]);

      // Re-grading an already-sent attempt resets released_at and does NOT auto-push!
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 15, pointsMax: 20 },
      });
      clockMs += 5_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });

      // Explicit re-release enqueues 15/20 -> hits transient error -> teacher re-grades to 19/20
      // and releases again -> stale 15/20 retry is superseded so ONLY 0.95 is delivered!
      mode = "network_err";
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      clockMs += 5_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 1, sent: 0, retryable: 1, permanent: 0 });

      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 19, pointsMax: 20 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      mode = "ok";
      clockMs += 60_000;
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(clockMs)),
      ).toEqual({ processed: 1, sent: 1, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual(["0.5", "0.95"]);
    });

    it("discards stale failed_permanent and unsent outbox entries on re-grade and blocks retrying or draining stale/unreleased generations", async () => {
      let respond401 = true;
      const sentScores: string[] = [];

      const fakeFetch: typeof fetch = async (_input, init) => {
        if (respond401) {
          return new Response("Unauthorized", { status: 401 });
        }
        const body = typeof init?.body === "string" ? init.body : "";
        const match = /<textString>([^<]+)<\/textString>/.exec(body);
        if (match?.[1] !== undefined) {
          sentScores.push(match[1]);
        }
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-stale",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Stale Outbox Schutz",
          examSlug: "q1/stale-check",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "2468",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-stale",
        role: "Learner",
        resourceLinkId: "rl-stale-1",
        custom: { exam_slug: "q1/stale-check" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-stale-1",
      });

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "2468" },
      });
      const attemptId = enter.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });

      // Gen 1: grade 10/20 -> release -> permanent 401 failure.
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 10, pointsMax: 20 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 1_000)),
      ).toEqual({ processed: 1, sent: 0, retryable: 0, permanent: 1 });

      // Gen 2: teacher re-grades to 15/20 (unreleased). The failed_permanent gen-1 row MUST be deleted!
      respond401 = false;
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 15, pointsMax: 20 },
      });

      const retryFailedAfterRegrade = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(retryFailedAfterRegrade.statusCode).toBe(200);
      expect(retryFailedAfterRegrade.json<{ retriedCount: number }>().retriedCount).toBe(0);

      const detailGen2 = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
      });
      const detailGen2Body = detailGen2.json<{
        attempts: Array<{ lmsPassback?: { outboxStatus?: string } }>;
        ltiSummary: { readyToReleaseCount: number; failedCount: number; sentCount: number };
      }>();
      expect(detailGen2Body.attempts[0]?.lmsPassback?.outboxStatus).toBeUndefined();
      expect(detailGen2Body.ltiSummary).toMatchObject({
        readyToReleaseCount: 1,
        failedCount: 0,
        sentCount: 0,
      });

      // Drain sends nothing while gen 2 is unreleased.
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 5_000)),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual([]);

      // Release gen 2 (15/20) -> succeeds (0.75).
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 10_000)),
      ).toEqual({ processed: 1, sent: 1, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual(["0.75"]);

      // Gen 3: teacher re-grades to 18/20 (unreleased).
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 18, pointsMax: 20 },
      });

      // Old gen-2 `sent` row must NOT masquerade as current gen-3 delivery status!
      const detailGen3 = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
      });
      const detailGen3Body = detailGen3.json<{
        attempts: Array<{ lmsPassback?: { outboxStatus?: string } }>;
        ltiSummary: { readyToReleaseCount: number; sentCount: number };
      }>();
      expect(detailGen3Body.attempts[0]?.lmsPassback?.outboxStatus).toBeUndefined();
      expect(detailGen3Body.ltiSummary).toMatchObject({
        readyToReleaseCount: 1,
        sentCount: 0,
      });

      // Simulate stale leftover rows (e.g. from an in-flight worker race) for old gen 2:
      const { staleFailedId } = backend.dbManager.writeTx((db) => {
        const sentRow = db
          .prepare(
            "SELECT binding_id, user_id, payload_json FROM lms_grade_outbox WHERE exam_attempt_id = ? LIMIT 1",
          )
          .get(Number(attemptId)) as {
          binding_id: number;
          user_id: number;
          payload_json: string;
        };
        const nowIso = new Date().toISOString();
        const insFailed = db
          .prepare(
            `INSERT INTO lms_grade_outbox
               (binding_id, user_id, exam_attempt_id, idempotency_key, payload_json,
                status, attempts, next_retry_at, last_error, created_at)
             VALUES (?, ?, ?, ?, ?, 'failed_permanent', 1, ?, 'old error', ?)`,
          )
          .run(
            sentRow.binding_id,
            sentRow.user_id,
            Number(attemptId),
            `exam:${examId}:attempt:${attemptId}:gen:2:stale-failed`,
            sentRow.payload_json,
            nowIso,
            nowIso,
          );
        db.prepare(
          `INSERT INTO lms_grade_outbox
             (binding_id, user_id, exam_attempt_id, idempotency_key, payload_json,
              status, attempts, next_retry_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        ).run(
          sentRow.binding_id,
          sentRow.user_id,
          Number(attemptId),
          `exam:${examId}:attempt:${attemptId}:gen:2:stale-pending`,
          sentRow.payload_json,
          nowIso,
          nowIso,
        );
        return { staleFailedId: String(insFailed.lastInsertRowid) };
      }, "test:insert-stale-outbox");

      // Single retry rejects stale row with 409; bulk retry-failed skips it; worker purges stale pending without sending!
      const singleRetry = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/${staleFailedId}/retry`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(singleRetry.statusCode).toBe(409);
      expect(singleRetry.json<{ code: string }>().code).toBe("outbox_entry_stale");

      const bulkRetry = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(bulkRetry.json<{ retriedCount: number }>().retriedCount).toBe(0);

      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 20_000)),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual(["0.75"]);

      // Releasing gen 3 sends ONLY the new 18/20 (0.9) and discards the stale failed_permanent row.
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 30_000)),
      ).toEqual({ processed: 1, sent: 1, retryable: 0, permanent: 0 });
      expect(sentScores).toEqual(["0.75", "0.9"]);
    });

    it("freezes writing workspace, clears session lock on grading, and keeps workspace non-writable (423) even after permanent outbox error", async () => {
      const fakeFetch: typeof fetch = async () =>
        new Response("Unauthorized", { status: 401 });

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-freeze",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Freeze Error Test",
          examSlug: "q1/freeze-err",
          moduleKind: "python",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "3579",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-freeze",
        role: "Learner",
        resourceLinkId: "rl-freeze-1",
        custom: { exam_slug: "q1/freeze-err" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-freeze-1",
      });

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "3579" },
      });
      expect(enter.statusCode).toBe(200);
      const { attemptId, workspaceId } = enter.json<{
        attemptId: string;
        workspaceId: string;
      }>();

      // Session is locked while writing.
      const meLocked = await backend.app.inject({
        method: "GET",
        url: "/api/v2/auth/me",
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(
        meLocked.json<{ principal: { examLockAttemptId?: string } }>().principal
          .examLockAttemptId,
      ).toBe(attemptId);

      // Fetch file ID & verify writable while running.
      const wsBefore = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      const file = wsBefore.json<{
        files: Array<{ id: string; version: number }>;
      }>().files[0]!;
      const saveOk = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/workspaces/${workspaceId}/files/${file.id}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: {
          content: "print('draft')\n",
          expectedVersion: file.version,
          clientSessionId: "stu-freeze-sess",
          clientSeq: 1,
        },
      });
      expect(saveOk.statusCode).toBe(200);
      const nextVersion = saveOk.json<{ version: number }>().version;

      // Teacher closes exam directly while attempt is still in `writing`, then grades it.
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "closed" },
      });
      const gradeRes = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 12, pointsMax: 20 },
      });
      expect(gradeRes.statusCode).toBe(200);

      // Workspace MUST now be marked is_readonly = 1 and student session lock cleared.
      const wsRo = backend.dbManager.read((db) =>
        db
          .prepare("SELECT is_readonly FROM workspaces WHERE id = ?")
          .get(Number(workspaceId)) as { is_readonly: number },
      );
      expect(wsRo.is_readonly).toBe(1);

      const meUnlocked = await backend.app.inject({
        method: "GET",
        url: "/api/v2/auth/me",
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(
        meUnlocked.json<{ principal: { examLockAttemptId?: string } }>()
          .principal.examLockAttemptId,
      ).toBeUndefined();

      // Release -> permanent 401 -> exam_attempts.state becomes 'error'.
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 1_000)),
      ).toEqual({ processed: 1, sent: 0, retryable: 0, permanent: 1 });

      const attemptState = backend.dbManager.read((db) =>
        db
          .prepare("SELECT state FROM exam_attempts WHERE id = ?")
          .get(Number(attemptId)) as { state: string },
      );
      expect(attemptState.state).toBe("error");

      // Saving a file MUST fail with 423 (both via is_readonly=1 AND via 'error' in FROZEN_EXAM_STATES).
      const saveAfterError = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/workspaces/${workspaceId}/files/${file.id}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: {
          content: "print('cheat')\n",
          expectedVersion: nextVersion,
          clientSessionId: "stu-freeze-sess",
          clientSeq: 2,
        },
      });
      expect(saveAfterError.statusCode).toBe(423);

      // Even if is_readonly were cleared in DB, 'error' state alone still blocks writes with 423!
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE workspaces SET is_readonly = 0 WHERE id = ?").run(
          Number(workspaceId),
        );
      }, "test:clear-readonly-to-verify-error-freeze");

      const wsErrorState = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(wsErrorState.json<{ frozen: boolean }>().frozen).toBe(true);

      const saveErrorOnly = await backend.app.inject({
        method: "PUT",
        url: `/api/v2/workspaces/${workspaceId}/files/${file.id}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: {
          content: "print('cheat2')\n",
          expectedVersion: nextVersion,
          clientSessionId: "stu-freeze-sess",
          clientSeq: 3,
        },
      });
      expect(saveErrorOnly.statusCode).toBe(423);
    });

    it("clears stale examId and examSlug from dock_bindings metadata when a Moodle activity is reconfigured to a non-exam assignment", async () => {
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-rebind",
        role: "Instructor",
      });

      const examRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Alte Klausur",
          examSlug: "q1/klausur-alt",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "1357",
        },
      });
      const examId = examRes.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const normalAssign = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          slug: "q1/uebung-normal",
          title: "Normale Übung",
          moduleKind: "python",
          preset: "practice",
        },
      });
      const normalAssignmentId = normalAssign.json<{ id: string }>().id;

      // 1. Learner launches rl-rebind pointing at exam q1/klausur-alt.
      const stuExamLaunch = await launchLti11({
        user: "stu-rebind",
        role: "Learner",
        resourceLinkId: "rl-rebind",
        custom: { exam_slug: "q1/klausur-alt" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-rebind-1",
      });
      expect(stuExamLaunch.examId).toBe(examId);

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${stuExamLaunch.accessToken}` },
        payload: { startCode: "1357" },
      });
      const attemptId = enter.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${stuExamLaunch.accessToken}` },
      });

      // 2. Teacher reconfigures the SAME Moodle activity rl-rebind to point at a normal non-exam assignment.
      const stuNormalLaunch = await launchLti11({
        user: "stu-rebind",
        role: "Learner",
        resourceLinkId: "rl-rebind",
        custom: { assignment_slug: "q1/uebung-normal" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-rebind-1",
      });
      expect(stuNormalLaunch.examId).toBeNull();

      // Verify dock_bindings metadata no longer carries stale examId / examSlug!
      const binding = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT target_type, target_id, metadata_json FROM dock_bindings WHERE external_resource = 'rl-rebind'",
          )
          .get() as {
          target_type: string;
          target_id: number;
          metadata_json: string;
        },
      );
      expect(binding.target_type).toBe("assignment");
      expect(String(binding.target_id)).toBe(normalAssignmentId);
      const parsedMeta = JSON.parse(binding.metadata_json) as Record<string, unknown>;
      expect(parsedMeta["examId"]).toBeUndefined();
      expect(parsedMeta["examSlug"]).toBeUndefined();

      // 3. Grading & releasing the old exam MUST NOT enqueue or send grades to the reconfigured activity!
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 17, pointsMax: 20 },
      });
      const rel = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(rel.statusCode).toBe(200);
      expect(rel.json<{ enqueuedCount: number }>()).toMatchObject({
        enqueuedCount: 0,
      });

      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 1_000)),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(fetchCalls).toBe(0);
    });

    it("restricts automated grader exam score recording to course managers and gradable attempt states", async () => {
      const { backend, launchLti11 } = await createHarness();

      const teacher = await launchLti11({
        user: "teacher-grader",
        role: "Instructor",
      });

      const assignRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          slug: "q1/auto-check-exam",
          title: "Auto Check Exam",
          moduleKind: "python",
          preset: "exam",
          starterFiles: [
            { path: "main.py", content: "print(42)\n" },
            {
              path: "hidden_tests/check.json",
              content: JSON.stringify({ expectedStdout: "42\n" }),
              mode: "hidden",
            },
          ],
        },
      });
      expect(assignRes.statusCode).toBe(201);
      const assignmentId = assignRes.json<{ id: string }>().id;

      const examRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Auto Check Exam",
          assignmentId,
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "8642",
        },
      });
      const examId = examRes.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      // Provision a learner + a tutor (teaching assistant) in the same course.
      const student1 = await launchLti11({
        user: "stu-grader-1",
        role: "Learner",
        resourceLinkId: "rl-grader",
        custom: { assignment_slug: "q1/auto-check-exam" },
      });
      const student2 = await launchLti11({
        user: "stu-grader-2",
        role: "Learner",
        resourceLinkId: "rl-grader",
        custom: { assignment_slug: "q1/auto-check-exam" },
      });
      const tutorLaunch = await launchLti11({
        user: "tutor-grader-1",
        role: "Learner",
      });
      // Promote tutorLaunch user to course role 'tutor' (staff, but NOT canManageCourse).
      const tutorMe = await backend.app.inject({
        method: "GET",
        url: "/api/v2/auth/me",
        headers: { host: HOST, authorization: `Bearer ${tutorLaunch.accessToken}` },
      });
      const tutorUserId = Number(
        tutorMe.json<{ principal: { userId: string } }>().principal.userId,
      );
      backend.dbManager.writeTx((db) => {
        db.prepare(
          "UPDATE course_memberships SET role = 'tutor' WHERE course_id = ? AND user_id = ?",
        ).run(Number(teacher.courseId), tutorUserId);
      }, "test:set-tutor-role");

      // Both students enter and submit.
      const enter1 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student1.accessToken}` },
        payload: { startCode: "8642" },
      });
      const { attemptId: attempt1Id, workspaceId: ws1Id } = enter1.json<{
        attemptId: string;
        workspaceId: string;
      }>();
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student1.accessToken}` },
      });

      const enter2 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student2.accessToken}` },
        payload: { startCode: "8642" },
      });
      const { attemptId: attempt2Id, workspaceId: ws2Id } = enter2.json<{
        attemptId: string;
        workspaceId: string;
      }>();
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student2.accessToken}` },
      });

      // Archive student2's attempt to verify non-gradable states are excluded.
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE exam_attempts SET state = 'archived' WHERE id = ?").run(
          Number(attempt2Id),
        );
      }, "test:archive-attempt2");

      // 1. Tutor runs grader on student1's submitted workspace -> 200 OK, MUST NOT write exam_attempts!
      const tutorGrade = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws1Id}/grade`,
        headers: { host: HOST, authorization: `Bearer ${tutorLaunch.accessToken}` },
        payload: {},
      });
      expect(tutorGrade.statusCode).toBe(200);
      const tutorGradeBody = tutorGrade.json<{
        passedTests: number;
        totalTests: number;
      }>();
      expect(tutorGradeBody.totalTests).toBeGreaterThan(0);
      expect(tutorGradeBody.passedTests).toBe(tutorGradeBody.totalTests);

      const attempt1AfterTutor = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT state, result_passed, result_overall, result_points, result_points_max FROM exam_attempts WHERE id = ?",
          )
          .get(Number(attempt1Id)) as {
          state: string;
          result_passed: number | null;
          result_overall: number | null;
          result_points: number | null;
          result_points_max: number | null;
        },
      );
      expect(attempt1AfterTutor).toEqual({
        state: "frozen",
        result_passed: null,
        result_overall: null,
        result_points: null,
        result_points_max: null,
      });

      // 2. Teacher (canManageCourse) runs grader on student1 -> records preliminary points without releasing!
      const teacherGrade1 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws1Id}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(teacherGrade1.statusCode).toBe(200);

      const attempt1AfterTeacher = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT state, result_passed, result_overall, result_points, result_points_max, released_at FROM exam_attempts WHERE id = ?",
          )
          .get(Number(attempt1Id)) as {
          state: string;
          result_passed: number | null;
          result_overall: number | null;
          result_points: number | null;
          result_points_max: number | null;
          released_at: string | null;
        },
      );
      expect(attempt1AfterTeacher).toEqual({
        state: "checked",
        result_passed: tutorGradeBody.passedTests,
        result_overall: tutorGradeBody.totalTests,
        result_points: tutorGradeBody.passedTests,
        result_points_max: tutorGradeBody.totalTests,
        released_at: null,
      });

      // 3. Teacher runs grader on student2's ARCHIVED attempt -> MUST NOT touch exam_attempts!
      const teacherGrade2 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${ws2Id}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(teacherGrade2.statusCode).toBe(200);

      const attempt2AfterTeacher = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT state, result_points, result_points_max FROM exam_attempts WHERE id = ?",
          )
          .get(Number(attempt2Id)) as {
          state: string;
          result_points: number | null;
          result_points_max: number | null;
        },
      );
      expect(attempt2AfterTeacher).toEqual({
        state: "archived",
        result_points: null,
        result_points_max: null,
      });
    }, 30_000);

    it("fails closed when releasing grades with an empty attemptIds array (HTTP 400 and service no-op)", async () => {
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-empty-rel",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Fail-Closed Release Test",
          examSlug: "q1/fail-closed-rel",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 25,
          startCode: "1122",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-empty-rel",
        role: "Learner",
        resourceLinkId: "rl-empty-rel",
        custom: { exam_slug: "q1/fail-closed-rel" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-empty-rel",
      });

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "1122" },
      });
      const attemptId = enter.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 16, pointsMax: 20 },
      });

      // 1. HTTP POST with explicit `{ attemptIds: [] }` MUST be rejected (400), never release all!
      const httpEmpty = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { attemptIds: [] },
      });
      expect(httpEmpty.statusCode).toBe(400);

      // 2. Service-level defense in depth: `releaseExamAttemptGrades` with `attemptIds: []` is a strict no-op!
      const svcEmpty = releaseExamAttemptGrades(backend.dbManager, {
        examId: Number(examId),
        attemptIds: [],
      });
      expect(svcEmpty).toEqual({
        releasedAttemptIds: [],
        enqueuedCount: 0,
        alreadyEnqueuedCount: 0,
        skippedUngradedCount: 0,
        notGradedAttemptIds: [],
      });

      // Verify attempt stays unreleased and outbox remains empty.
      const row = backend.dbManager.read((db) =>
        db
          .prepare("SELECT released_at FROM exam_attempts WHERE id = ?")
          .get(Number(attemptId)) as { released_at: string | null },
      );
      expect(row.released_at).toBeNull();

      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 1_000)),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(fetchCalls).toBe(0);
    });

    it("purges unsent outbox rows when deleting a test exam and drops orphaned exam-grade rows in claimDueRows without sending", async () => {
      let respond503 = true;
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalls += 1;
        if (respond503) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-del-exam",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Löschbarer Test",
          examSlug: "q1/del-test",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 20,
          startCode: "3344",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-del-exam",
        role: "Learner",
        resourceLinkId: "rl-del-exam",
        custom: { exam_slug: "q1/del-test" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-del-exam",
      });

      const enter = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "3344" },
      });
      const attemptId = enter.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 14, pointsMax: 20 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });

      // Capture payload/binding before deletion so we can also test worker orphan protection directly.
      const savedOutbox = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT binding_id, user_id, payload_json FROM lms_grade_outbox WHERE exam_attempt_id = ? LIMIT 1",
          )
          .get(Number(attemptId)) as {
          binding_id: number;
          user_id: number;
          payload_json: string;
        },
      );

      // First drain hits transient 503 -> outbox row sits in failed_retryable.
      const t0 = new Date(Date.now() + 1_000);
      expect(await backend.gradeOutboxWorker.drainDue(t0)).toEqual({
        processed: 1,
        sent: 0,
        retryable: 1,
        permanent: 0,
      });
      expect(fetchCalls).toBe(1);

      // Teacher deletes the test exam!
      respond503 = false;
      const delRes = await backend.app.inject({
        method: "DELETE",
        url: `/api/v2/exams/${examId}`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
      });
      expect(delRes.statusCode).toBe(204);

      // 1. DELETE /exams/:examId already purged the unsent outbox row atomically!
      const remainingAfterDelete = backend.dbManager.read((db) =>
        db
          .prepare("SELECT COUNT(*) AS cnt FROM lms_grade_outbox")
          .get() as { cnt: number },
      );
      expect(remainingAfterDelete.cnt).toBe(0);

      // 2. Worker defense in depth: insert a simulated orphaned `exam-grade:...` row with exam_attempt_id = NULL
      //    (as produced by ON DELETE SET NULL) and verify claimDueRows purges it with ZERO fetch calls!
      backend.dbManager.writeTx((db) => {
        const nowIso = new Date().toISOString();
        db.prepare(
          `INSERT INTO lms_grade_outbox
             (binding_id, user_id, exam_attempt_id, idempotency_key, payload_json,
              status, attempts, next_retry_at, created_at)
           VALUES (?, ?, NULL, ?, ?, 'pending', 0, ?, ?)`,
        ).run(
          savedOutbox.binding_id,
          savedOutbox.user_id,
          `exam-grade:${examId}:attempt:${attemptId}:gen:99`,
          savedOutbox.payload_json,
          nowIso,
          nowIso,
        );
      }, "test:insert-orphaned-exam-outbox");

      expect(
        await backend.gradeOutboxWorker.drainDue(
          new Date(t0.getTime() + 60_000),
        ),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(fetchCalls).toBe(1);

      const remainingAfterDrain = backend.dbManager.read((db) =>
        db
          .prepare("SELECT COUNT(*) AS cnt FROM lms_grade_outbox")
          .get() as { cnt: number },
      );
      expect(remainingAfterDrain.cnt).toBe(0);
    });

    it("never commits hidden tests of a linked assignment into refs/oide/baseline or leaks them via workspace snapshots", async () => {
      const { backend, launchLti11 } = await createHarness();

      const teacher = await launchLti11({
        user: "teacher-hidden-snap",
        role: "Instructor",
      });

      const secretOracle =
        'import org.junit.jupiter.api.Test; class GeheimTest { @Test void secret() { /* TOP_SECRET_EXAM_ORACLE_42 */ } }\n';
      const assignRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          slug: "q2/java-hidden-exam",
          title: "Java Klausur mit Geheimtest",
          moduleKind: "java",
          preset: "exam",
          starterFiles: [
            {
              path: "Main.java",
              content: "public class Main { public static int f() { return 0; } }\n",
              mode: "editable",
            },
            {
              path: "GeheimTest.java",
              content: secretOracle,
              mode: "hidden",
            },
          ],
        },
      });
      expect(assignRes.statusCode).toBe(201);
      const assignmentId = assignRes.json<{ id: string }>().id;

      const examRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Java Klausur mit Geheimtest",
          assignmentId,
          moduleKind: "java",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "5432",
        },
      });
      expect(examRes.statusCode).toBe(201);
      const examId = examRes.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-hidden-snap",
        role: "Learner",
        resourceLinkId: "rl-hidden-snap",
        custom: { assignment_slug: "q2/java-hidden-exam" },
      });

      const enterRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "5432" },
      });
      expect(enterRes.statusCode).toBe(200);
      const { workspaceId } = enterRes.json<{ workspaceId: string }>();

      // 1. Live workspace detail for the learner exposes ONLY Main.java.
      const wsRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(wsRes.statusCode).toBe(200);
      const wsFiles = wsRes.json<{ files: Array<{ path: string }> }>().files;
      expect(wsFiles.map((f) => f.path)).toEqual(["Main.java"]);

      // 2. Snapshot list MUST report fileCount === 1 (NOT 2), never revealing hidden test count.
      const snapListRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}/snapshots`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(snapListRes.statusCode).toBe(200);
      const snapList = snapListRes.json<{
        snapshots: Array<{ id: string; fileCount: number; reason?: string }>;
      }>();
      expect(snapList.snapshots).toHaveLength(1);
      const baselineSnap = snapList.snapshots[0]!;
      expect(baselineSnap.fileCount).toBe(1);

      // 3. Snapshot detail MUST NOT return GeheimTest.java or any hidden test content!
      const snapDetailRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/workspaces/${workspaceId}/snapshots/${baselineSnap.id}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(snapDetailRes.statusCode).toBe(200);
      const snapDetailText = snapDetailRes.body;
      expect(snapDetailText).not.toContain("GeheimTest");
      expect(snapDetailText).not.toContain("TOP_SECRET_EXAM_ORACLE_42");
      const snapDetail = snapDetailRes.json<{
        snapshot: { fileCount: number };
        files: Array<{ path: string; content: string }>;
      }>();
      expect(snapDetail.snapshot.fileCount).toBe(1);
      expect(snapDetail.files.map((f) => f.path)).toEqual(["Main.java"]);
    });

    it("advances signing timestamps and retry backoff across slow sequential outbox deliveries in the same batch", async () => {
      const baseWallMs = 1_767_000_000_000;
      let currentWallMs = baseWallMs;
      const observedOAuthTimestamps: number[] = [];
      let callIndex = 0;

      const fakeFetch: typeof fetch = async (_input, init) => {
        const headers = new Headers(init?.headers);
        const oauthParams = new Map(
          parseOAuthHeader(headers.get("authorization") ?? ""),
        );
        observedOAuthTimestamps.push(
          Number.parseInt(oauthParams.get("oauth_timestamp") ?? "0", 10),
        );
        callIndex += 1;
        if (callIndex === 1) {
          // Simulate a slow 180s delay/timeout on the first row in the batch.
          currentWallMs += 180_000;
          return new Response("Gateway Timeout", { status: 504 });
        }
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-slow-batch",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Slow Batch Clock Test",
          examSlug: "q1/slow-batch",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 20,
          startCode: "6789",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const attemptIds: string[] = [];
      for (const idx of [1, 2]) {
        const stu = await launchLti11({
          user: `stu-slow-${idx}`,
          role: "Learner",
          resourceLinkId: "rl-slow-batch",
          custom: { exam_slug: "q1/slow-batch" },
          outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
          sourcedId: `src-slow-${idx}`,
        });
        const enter = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/enter`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
          payload: { startCode: "6789" },
        });
        const attemptId = enter.json<{ attemptId: string }>().attemptId;
        attemptIds.push(attemptId);
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/submit`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
        });
        await backend.app.inject({
          method: "PUT",
          url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
          headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
          payload: { points: 10 + idx, pointsMax: 20 },
        });
      }

      // Release and ensure both rows are due before baseWallMs.
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE lms_grade_outbox SET next_retry_at = ?").run(
          new Date(baseWallMs - 1_000).toISOString(),
        );
      }, "test:set-due-before-base-wall");

      const dateNowSpy = vi
        .spyOn(Date, "now")
        .mockImplementation(() => currentWallMs);
      try {
        const drain = await backend.gradeOutboxWorker.drainDue(
          new Date(baseWallMs),
        );
        expect(drain).toEqual({
          processed: 2,
          sent: 1,
          retryable: 1,
          permanent: 0,
        });
      } finally {
        dateNowSpy.mockRestore();
      }

      // Row 2 MUST have signed with the advanced wall clock (+180s), NOT the stale batch start!
      expect(observedOAuthTimestamps).toHaveLength(2);
      expect(observedOAuthTimestamps[0]).toBe(Math.floor(baseWallMs / 1000));
      expect(observedOAuthTimestamps[1]).toBe(
        Math.floor(baseWallMs / 1000) + 180,
      );

      // Row 1's next_retry_at MUST be computed from completion time (+180s + 30s backoff), never in the past!
      const retryRow = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT next_retry_at FROM lms_grade_outbox WHERE exam_attempt_id = ?",
          )
          .get(Number(attemptIds[0])) as { next_retry_at: string },
      );
      expect(Date.parse(retryRow.next_retry_at)).toBe(
        baseWallMs + 180_000 + 30_000,
      );
    });

    it("rejects linking an exam to a course assignment whose moduleKind differs (HTTP 400)", async () => {
      const { backend, launchLti11 } = await createHarness();
      const teacher = await launchLti11({
        user: "teacher-mod-mismatch",
        role: "Instructor",
      });

      const pyAssignRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          slug: "q1/python-klausur",
          title: "Python Klausur",
          moduleKind: "python",
          preset: "exam",
        },
      });
      expect(pyAssignRes.statusCode).toBe(201);
      const pyAssignId = pyAssignRes.json<{ id: string }>().id;

      // Mismatch via assignmentId -> 400 assignment_module_mismatch.
      const mismatchById = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Falsche Modulart ID",
          assignmentId: pyAssignId,
          moduleKind: "java",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "1212",
        },
      });
      expect(mismatchById.statusCode).toBe(400);
      expect(mismatchById.json<{ code: string }>().code).toBe(
        "assignment_module_mismatch",
      );

      // Mismatch via assignmentSlug -> 400 assignment_module_mismatch.
      const mismatchBySlug = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Falsche Modulart Slug",
          assignmentSlug: "q1/python-klausur",
          moduleKind: "sql",
          examMode: "test",
          durationMinutes: 30,
          startCode: "1313",
        },
      });
      expect(mismatchBySlug.statusCode).toBe(400);
      expect(mismatchBySlug.json<{ code: string }>().code).toBe(
        "assignment_module_mismatch",
      );

      // Matching moduleKind -> 201 Created.
      const matchingRes = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Korrekte Python Klausur",
          assignmentId: pyAssignId,
          moduleKind: "python",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "1414",
        },
      });
      expect(matchingRes.statusCode).toBe(201);
    });

    it("does not lose immediate drain wakeups when a second grade is released while a first delivery is in flight (pollIntervalMs: 0, autoDrain: true)", async () => {
      const firstStarted = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const deliveredSourcedIds: string[] = [];

      const fakeFetch: typeof fetch = async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        const match = /<sourcedId>([^<]+)<\/sourcedId>/.exec(body);
        const sourcedId = match?.[1] ?? "unknown";
        if (sourcedId === "src-wakeup-1") {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        deliveredSourcedIds.push(sourcedId);
        return new Response(poxResponseXml("success"), { status: 200 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
        pollIntervalMs: 0,
        autoDrain: true,
      });

      const teacher = await launchLti11({
        user: "teacher-wakeup",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Wakeup Test",
          examSlug: "q1/wakeup-test",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 20,
          startCode: "4545",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const attemptIds: string[] = [];
      for (const idx of [1, 2]) {
        const stu = await launchLti11({
          user: `stu-wakeup-${idx}`,
          role: "Learner",
          resourceLinkId: "rl-wakeup",
          custom: { exam_slug: "q1/wakeup-test" },
          outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
          sourcedId: `src-wakeup-${idx}`,
        });
        const enter = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/enter`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
          payload: { startCode: "4545" },
        });
        const attemptId = enter.json<{ attemptId: string }>().attemptId;
        attemptIds.push(attemptId);
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/submit`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
        });
        await backend.app.inject({
          method: "PUT",
          url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
          headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
          payload: { points: 15 + idx, pointsMax: 20 },
        });
      }

      // 1. Release attempt 1 -> starts immediate drain (in-flight on firstStarted).
      const rel1 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { attemptIds: [attemptIds[0]] },
      });
      expect(rel1.statusCode).toBe(200);
      await firstStarted.promise;

      // 2. While attempt 1's HTTP delivery is still in flight, release attempt 2!
      //    With pollIntervalMs: 0, only a follow-up drain from pendingImmediateDrain can deliver it.
      const rel2 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { attemptIds: [attemptIds[1]] },
      });
      expect(rel2.statusCode).toBe(200);

      // 3. Unblock attempt 1 and verify attempt 2 is automatically drained right afterwards!
      releaseFirst.resolve();
      await vi.waitFor(() => {
        expect(deliveredSourcedIds).toEqual(["src-wakeup-1", "src-wakeup-2"]);
      });
    });

    it("routes assigned exam proctors in proctor_user_ids_json to /steuerung while ordinary learners land on /app/pruefung/:examId", async () => {
      const { backend, launchLti11 } = await createHarness();

      const teacher = await launchLti11({
        user: "teacher-proctor-route",
        role: "Instructor",
      });
      const proctorInit = await launchLti11({
        user: "proctor-user-1",
        role: "Learner",
      });
      const plainStudentInit = await launchLti11({
        user: "plain-student-1",
        role: "Learner",
      });

      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Aufsichts-Routing Test",
          examSlug: "q1/proctor-route",
          moduleKind: "python",
          examMode: "klausur",
          durationMinutes: 45,
          startCode: "9876",
        },
      });
      expect(created.statusCode).toBe(201);
      const examId = created.json<{ id: string }>().id;

      // Register proctorInit user as an assigned proctor (without course-manager role).
      backend.dbManager.writeTx((db) => {
        db.prepare(
          "UPDATE exams SET proctor_user_ids_json = ? WHERE id = ?",
        ).run(JSON.stringify([Number(proctorInit.userId)]), Number(examId));
      }, "test:assign-proctor");

      const proctorLaunch = await launchLti11({
        user: "proctor-user-1",
        role: "Learner",
        resourceLinkId: "rl-proctor-route",
        custom: { exam_slug: "q1/proctor-route" },
      });
      expect(proctorLaunch.examId).toBe(examId);
      expect(proctorLaunch.next).toBe(`/app/pruefung/${examId}/steuerung`);
      expect(proctorLaunch.fragment.get("examView")).toBeNull();

      const studentLaunch = await launchLti11({
        user: "plain-student-1",
        role: "Learner",
        resourceLinkId: "rl-proctor-route",
        custom: { exam_slug: "q1/proctor-route" },
      });
      expect(studentLaunch.examId).toBe(examId);
      expect(studentLaunch.next).toBe(`/app/pruefung/${examId}`);
      expect(studentLaunch.fragment.get("examView")).toBeNull();
      expect(plainStudentInit.userId).toBe(studentLaunch.userId);
    });

    it("excludes archived attempts from GET /exams/:examId and readLatestOutboxByAttempt so an archived first attempt never distorts counts or hides an active retake", async () => {
      const fakeFetch: typeof fetch = async () =>
        new Response(poxResponseXml("success"), { status: 200 });

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-arch-filter",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Archivierter Erstversuch",
          examSlug: "q1/arch-filter",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "7788",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const student = await launchLti11({
        user: "stu-arch-filter",
        role: "Learner",
        resourceLinkId: "rl-arch-filter",
        custom: { exam_slug: "q1/arch-filter" },
        outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
        sourcedId: "src-arch-filter",
      });

      // Attempt 1: enter -> submit -> grade 10/20 -> release -> sent.
      const enter1 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "7788" },
      });
      const attempt1Id = enter1.json<{ attemptId: string }>().attemptId;
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/submit`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      await backend.app.inject({
        method: "PUT",
        url: `/api/v2/exams/${examId}/attempts/${attempt1Id}/grade`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { points: 10, pointsMax: 20 },
      });
      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(
        await backend.gradeOutboxWorker.drainDue(new Date(Date.now() + 1_000)),
      ).toEqual({ processed: 1, sent: 1, retryable: 0, permanent: 0 });

      // Archive attempt 1 so the student can start a clean second attempt (retake).
      backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE exam_attempts SET state = 'archived' WHERE id = ?").run(
          Number(attempt1Id),
        );
      }, "test:archive-first-attempt");

      // Attempt 2: student enters fresh retake (ungraded, currently writing).
      const enter2 = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/enter`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
        payload: { startCode: "7788" },
      });
      expect(enter2.statusCode).toBe(200);
      const attempt2Id = enter2.json<{ attemptId: string }>().attemptId;
      expect(attempt2Id).not.toBe(attempt1Id);

      // Teacher GET /exams/:examId sees ONLY active attempt 2 and zero stale counts from archived attempt 1.
      const teacherDetail = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
      });
      expect(teacherDetail.statusCode).toBe(200);
      const teacherBody = teacherDetail.json<{
        attempts: Array<{ attemptId: string; state: string }>;
        ltiSummary: {
          sentCount: number;
          readyToReleaseCount: number;
          pendingCount: number;
          failedCount: number;
        };
      }>();
      expect(teacherBody.attempts.map((a) => a.attemptId)).toEqual([attempt2Id]);
      expect(teacherBody.attempts[0]?.state).toBe("writing");
      expect(teacherBody.ltiSummary).toMatchObject({
        sentCount: 0,
        readyToReleaseCount: 0,
        pendingCount: 0,
        failedCount: 0,
      });

      // Learner GET /exams/:examId sees ONLY active attempt 2 (archived attempt 1 never shadows it!).
      const studentDetail = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}`,
        headers: { host: HOST, authorization: `Bearer ${student.accessToken}` },
      });
      expect(studentDetail.statusCode).toBe(200);
      const studentBody = studentDetail.json<{
        attempts: Array<{ attemptId: string; state: string }>;
      }>();
      expect(studentBody.attempts.map((a) => a.attemptId)).toEqual([attempt2Id]);
      expect(studentBody.attempts[0]?.state).toBe("writing");
    });

    it("never drains or retries outbox entries (failed_retryable or failed_permanent) belonging to archived attempts", async () => {
      let fetchCalls = 0;
      let allowSuccess = false;
      const fakeFetch: typeof fetch = async (_input, init) => {
        fetchCalls += 1;
        if (allowSuccess) {
          return new Response(poxResponseXml("success"), { status: 200 });
        }
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes("src-arch-retry")) {
          return new Response("Temporary Unavailable", { status: 503 });
        }
        return new Response("Unauthorized", { status: 401 });
      };

      const { backend, launchLti11 } = await createHarness({
        fetchImpl: fakeFetch,
      });

      const teacher = await launchLti11({
        user: "teacher-arch-outbox",
        role: "Instructor",
      });
      const created = await backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${teacher.courseId}/exams`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {
          title: "Archivierte Outbox-Sperre",
          examSlug: "q1/arch-outbox",
          moduleKind: "python",
          examMode: "test",
          durationMinutes: 30,
          startCode: "5151",
        },
      });
      const examId = created.json<{ id: string }>().id;

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/state`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: { state: "running" },
      });

      const attemptIds: string[] = [];
      for (const [user, sourcedId] of [
        ["stu-arch-retry", "src-arch-retry"],
        ["stu-arch-perm", "src-arch-perm"],
      ] as const) {
        const stu = await launchLti11({
          user,
          role: "Learner",
          resourceLinkId: "rl-arch-outbox",
          custom: { exam_slug: "q1/arch-outbox" },
          outcomeServiceUrl: `${ISSUER}/mod/lti/service.php`,
          sourcedId,
        });
        const enter = await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/enter`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
          payload: { startCode: "5151" },
        });
        const attemptId = enter.json<{ attemptId: string }>().attemptId;
        attemptIds.push(attemptId);
        await backend.app.inject({
          method: "POST",
          url: `/api/v2/exams/${examId}/submit`,
          headers: { host: HOST, authorization: `Bearer ${stu.accessToken}` },
        });
        await backend.app.inject({
          method: "PUT",
          url: `/api/v2/exams/${examId}/attempts/${attemptId}/grade`,
          headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
          payload: { points: 14, pointsMax: 20 },
        });
      }

      await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/release`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });

      // Drain 1 -> attempt 1 gets 503 (failed_retryable), attempt 2 gets 401 (failed_permanent).
      const t0 = new Date(Date.now() + 1_000);
      expect(await backend.gradeOutboxWorker.drainDue(t0)).toEqual({
        processed: 2,
        sent: 0,
        retryable: 1,
        permanent: 1,
      });
      expect(fetchCalls).toBe(2);

      const permOutbox = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT id FROM lms_grade_outbox WHERE exam_attempt_id = ? LIMIT 1",
          )
          .get(Number(attemptIds[1])) as { id: number },
      );

      // Archive BOTH attempts!
      allowSuccess = true;
      backend.dbManager.writeTx((db) => {
        db.prepare(
          "UPDATE exam_attempts SET state = 'archived' WHERE id IN (?, ?)",
        ).run(Number(attemptIds[0]), Number(attemptIds[1]));
      }, "test:archive-failed-attempts");

      // 1. Single retry on archived failed_permanent row -> 409 outbox_entry_stale!
      const singleRetry = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/${permOutbox.id}/retry`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(singleRetry.statusCode).toBe(409);
      expect(singleRetry.json<{ code: string }>().code).toBe("outbox_entry_stale");

      // 2. Bulk retry-failed skips archived attempts completely (retriedCount === 0)!
      const bulkRetry = await backend.app.inject({
        method: "POST",
        url: `/api/v2/exams/${examId}/grades/outbox/retry-failed`,
        headers: { host: HOST, authorization: `Bearer ${teacher.accessToken}` },
        payload: {},
      });
      expect(bulkRetry.statusCode).toBe(200);
      expect(bulkRetry.json<{ retriedCount: number }>().retriedCount).toBe(0);

      // 3. Advancing past backoff and draining purges the archived failed_retryable row with ZERO fetch calls!
      expect(
        await backend.gradeOutboxWorker.drainDue(
          new Date(t0.getTime() + 60_000),
        ),
      ).toEqual({ processed: 0, sent: 0, retryable: 0, permanent: 0 });
      expect(fetchCalls).toBe(2);

      const remainingRetryable = backend.dbManager.read((db) =>
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM lms_grade_outbox WHERE exam_attempt_id = ?",
          )
          .get(Number(attemptIds[0])) as { cnt: number },
      );
      expect(remainingRetryable.cnt).toBe(0);
    });
  });
});
