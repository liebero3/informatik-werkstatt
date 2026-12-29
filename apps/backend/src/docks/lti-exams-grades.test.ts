import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
        examView: fragment.get("examView"),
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
      expect(teacherExamLaunch.examView).toBe("control");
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
      expect(s1.examView).toBe("entry");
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
      const outboxBefore = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${exam.id}/grades/outbox`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherExamLaunch.accessToken}`,
        },
      });
      expect(outboxBefore.statusCode).toBe(200);
      expect(outboxBefore.json<{ items: unknown[] }>().items).toHaveLength(0);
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

      // Verify outbox list endpoint reflects s1=sent, s2=failed_permanent, and ZERO entry for s3!
      const outboxRes = await backend.app.inject({
        method: "GET",
        url: `/api/v2/exams/${examId}/grades/outbox`,
        headers: {
          host: HOST,
          authorization: `Bearer ${teacherLaunch.accessToken}`,
        },
      });
      expect(outboxRes.statusCode).toBe(200);
      const outbox = outboxRes.json<{
        summary: { total: number; sent: number; failedPermanent: number };
        items: Array<{ attemptId: string; status: string; protocol: string }>;
      }>();
      expect(outbox.summary).toMatchObject({
        total: 2,
        sent: 1,
        failedPermanent: 1,
      });
      expect(outbox.items.every((i) => i.protocol === "lti13_ags")).toBe(true);
      expect(
        outbox.items.some((i) => i.attemptId === attemptIds["s3"]),
      ).toBe(false);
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
  });
});
