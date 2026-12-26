import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { computeOAuth1aSignature } from "./lti11/lti11-dock.js";

type DockKind = "lti11" | "lti13";
type LaunchRole = "Instructor" | "Learner" | "TeachingAssistant";

interface LaunchOptions {
  readonly user: string;
  readonly role: LaunchRole;
  readonly resourceLinkId?: string;
  readonly title?: string;
  /** Dock-neutral custom parameters, e.g. `assignment_slug`. */
  readonly custom?: Readonly<Record<string, string>>;
}

interface LaunchResult {
  readonly fragment: URLSearchParams;
  readonly next: string | null;
  readonly courseId: string;
  readonly userId: string;
  readonly schoolRole: string;
  readonly accessToken: string;
}

interface DockHarness {
  readonly backend: BackendApp;
  readonly launch: (options: LaunchOptions) => Promise<LaunchResult>;
}

const HOST = "ide.test.local";
const ISSUER = "https://lms.test.local";
const CLIENT_ID = "test-client";
const LTI11_SECRET = "test-only-secret";
const COURSE_PATH = "/app/kurs/lti%2Fif-q1";
const FORM_HEADERS = {
  host: HOST,
  "content-type": "application/x-www-form-urlencoded",
};

describe.each<DockKind>(["lti11", "lti13"])(
  "launch of an assignment that does not exist yet (%s)",
  (dockKind) => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
    });

    async function createHarness(): Promise<DockHarness> {
      const dir = mkdtempSync(path.join(os.tmpdir(), "oide-lti-missing-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const { publicKey, privateKey } = await generateKeyPair("RS256");
      const jwks = createLocalJWKSet({
        keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" }],
      });
      const backend = createApp(
        loadConfigFromEnv({
          OIDE_DATA_DIR: dir,
          OIDE_IDE_HOST: HOST,
          OIDE_IDE_ORIGIN: `https://${HOST}`,
          OIDE_EMBED_HOST: "embed.test.local",
          OIDE_SANDBOX_HOST: "sandbox.test.local",
          OIDE_LOG_LEVEL: "silent",
          OIDE_DOCK_LTI11: "1",
        }),
        { lti13JwksResolver: () => jwks },
      );
      cleanups.push(() => backend.close());
      await backend.app.ready();

      const schoolId = backend.sessionService.ensureDefaultSchool();
      backend.dbManager.writeTx((db) => {
        db.prepare(
          `INSERT INTO dock_platforms (
             school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, secret_enc, enabled
           ) VALUES (?, ?, 'Test LMS', ?, ?, ?, ?, ?, 1)`,
        ).run(
          schoolId,
          dockKind,
          ISSUER,
          CLIENT_ID,
          dockKind === "lti13" ? "dep-1" : "",
          JSON.stringify({ authEndpoint: `${ISSUER}/auth`, jwksUri: `${ISSUER}/jwks` }),
          dockKind === "lti11" ? LTI11_SECRET : null,
        );
      }, "test:seed-platform");

      const launchLti11 = async (options: LaunchOptions) => {
        const params: Record<string, string> = {
          lti_message_type: "basic-lti-launch-request",
          lti_version: "LTI-1p0",
          oauth_consumer_key: CLIENT_ID,
          oauth_signature_method: "HMAC-SHA1",
          oauth_timestamp: String(Math.floor(Date.now() / 1000)),
          oauth_nonce: randomUUID(),
          oauth_version: "1.0",
          user_id: options.user,
          roles: options.role,
          context_id: "ctx-1",
          context_label: "IF-Q1",
          context_title: "Informatik Q1",
          ...(options.resourceLinkId !== undefined
            ? { resource_link_id: options.resourceLinkId }
            : {}),
          ...(options.title !== undefined ? { resource_link_title: options.title } : {}),
          ...Object.fromEntries(
            Object.entries(options.custom ?? {}).map(([key, value]) => [`custom_${key}`, value]),
          ),
        };
        const signature = computeOAuth1aSignature(
          "POST",
          `https://${HOST}/dock/lti11/launch`,
          params,
          LTI11_SECRET,
        );
        return backend.app.inject({
          method: "POST",
          url: "/dock/lti11/launch",
          headers: FORM_HEADERS,
          payload: new URLSearchParams({ ...params, oauth_signature: signature }).toString(),
        });
      };

      const launchLti13 = async (options: LaunchOptions) => {
        const login = await backend.app.inject({
          method: "GET",
          url: `/dock/lti13/login?iss=${encodeURIComponent(ISSUER)}&client_id=${CLIENT_ID}&login_hint=h`,
          headers: { host: HOST },
        });
        const authUrl = new URL(String(login.headers.location));
        const claim = (name: string) => `https://purl.imsglobal.org/spec/lti/claim/${name}`;
        const idToken = await new SignJWT({
          nonce: authUrl.searchParams.get("nonce")!,
          [claim("message_type")]: "LtiResourceLinkRequest",
          [claim("version")]: "1.3.0",
          [claim("deployment_id")]: "dep-1",
          [claim("roles")]: [
            `http://purl.imsglobal.org/vocab/lis/v2/membership#${options.role}`,
          ],
          [claim("context")]: { id: "ctx-1", label: "IF-Q1", title: "Informatik Q1" },
          [claim("resource_link")]: {
            ...(options.resourceLinkId !== undefined ? { id: options.resourceLinkId } : {}),
            ...(options.title !== undefined ? { title: options.title } : {}),
          },
          [claim("custom")]: { ...options.custom },
        })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(ISSUER)
          .setSubject(options.user)
          .setAudience(CLIENT_ID)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return backend.app.inject({
          method: "POST",
          url: "/dock/lti13/launch",
          headers: FORM_HEADERS,
          payload: new URLSearchParams({
            id_token: idToken,
            state: authUrl.searchParams.get("state")!,
          }).toString(),
        });
      };

      const launch = async (options: LaunchOptions): Promise<LaunchResult> => {
        const res = await (dockKind === "lti11" ? launchLti11(options) : launchLti13(options));
        expect(res.statusCode, res.body).toBe(303);
        const fragment = new URLSearchParams(String(res.headers.location).split("#")[1]!);
        const exchange = await backend.app.inject({
          method: "POST",
          url: "/api/v2/auth/exchange",
          headers: { host: HOST },
          payload: { exchangeToken: fragment.get("code")! },
        });
        expect(exchange.statusCode).toBe(200);
        const session = exchange.json<{
          accessToken: string;
          principal: { userId: string; schoolRole: string };
        }>();
        return {
          fragment,
          next: fragment.get("next"),
          courseId: fragment.get("course")!,
          userId: session.principal.userId,
          schoolRole: session.principal.schoolRole,
          accessToken: session.accessToken,
        };
      };

      return { backend, launch };
    }

    function countRows(backend: BackendApp, sql: string): number {
      return backend.dbManager.read(
        (db) => (db.prepare(sql).get() as { n: number }).n,
      );
    }
    const countAssignments = (backend: BackendApp) =>
      countRows(backend, "SELECT count(*) AS n FROM assignments");
    const countAssignmentBindings = (backend: BackendApp) =>
      countRows(
        backend,
        "SELECT count(*) AS n FROM dock_bindings WHERE target_type = 'assignment'",
      );

    function createAssignment(
      backend: BackendApp,
      session: LaunchResult,
      body: Record<string, unknown>,
    ) {
      return backend.app.inject({
        method: "POST",
        url: `/api/v2/courses/${session.courseId}/assignments`,
        headers: { host: HOST, authorization: `Bearer ${session.accessToken}` },
        payload: body,
      });
    }

    it.each<LaunchRole>(["Learner", "TeachingAssistant", "Instructor"])(
      "creates neither assignment nor binding for %s, but course and membership",
      async (role) => {
        const { backend, launch } = await createHarness();
        const result = await launch({
          user: "u1",
          role,
          resourceLinkId: "rl-1",
          title: "Listen üben",
          custom: { assignment_slug: "q1-java/listen", module_kind: "python" },
        });

        expect(countAssignments(backend)).toBe(0);
        expect(countAssignmentBindings(backend)).toBe(0);
        expect(result.fragment.get("assignment")).toBeNull();
        // The web shell shows its "not available yet" view at the regular assignment address.
        expect(result.next).toBe(`${COURSE_PATH}/q1-java%2Flisten`);

        const membership = backend.dbManager.read((db) =>
          db
            .prepare("SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?")
            .get(Number(result.courseId), Number(result.userId)),
        ) as { role: string } | undefined;
        expect(membership?.role).toBe(
          role === "Instructor" ? "teacher" : role === "Learner" ? "student" : "tutor",
        );

        // Suggestions for the create form are only sent to people who may create the assignment.
        const isTeacher = role === "Instructor";
        expect(result.fragment.get("title")).toBe(isTeacher ? "Listen üben" : null);
        expect(result.fragment.get("kind")).toBe(isTeacher ? "python" : null);
      },
    );

    it("lets an LTI teacher create the assignment; afterwards the same link opens it for everyone", async () => {
      const { backend, launch } = await createHarness();
      const link = {
        resourceLinkId: "rl-1",
        title: "Listen üben",
        custom: { assignment_slug: "q1-java/listen" },
      };
      const student = await launch({ user: "student-1", role: "Learner", ...link });
      const teacher = await launch({ user: "teacher-1", role: "Instructor", ...link });
      // LTI never grants the school-wide teacher role; the course role alone has to suffice.
      expect(teacher.schoolRole).toBe("student");

      const body = { slug: "q1-java/listen", title: "Listen üben", moduleKind: "java" };
      expect((await createAssignment(backend, student, body)).statusCode).toBe(403);
      expect(countAssignments(backend)).toBe(0);

      const created = await createAssignment(backend, teacher, body);
      expect(created.statusCode, created.body).toBe(201);
      const assignmentId = created.json<{ id: string }>().id;

      for (const [user, role] of [
        ["student-1", "Learner"],
        ["student-2", "Learner"],
        ["teacher-1", "Instructor"],
      ] as const) {
        const again = await launch({ user, role, ...link });
        expect(again.fragment.get("assignment")).toBe(assignmentId);
        expect(again.next).toBe(`${COURSE_PATH}/q1-java%2Flisten`);
        expect(again.fragment.get("title")).toBeNull();
        const opened = await backend.app.inject({
          method: "POST",
          url: `/api/v2/assignments/${assignmentId}/open`,
          headers: { host: HOST, authorization: `Bearer ${again.accessToken}` },
        });
        expect([200, 201]).toContain(opened.statusCode);
      }
      expect(countAssignments(backend)).toBe(1);
      expect(countAssignmentBindings(backend)).toBe(1);
    });

    it("denies creation to tutors and to teachers of another course", async () => {
      const { backend, launch } = await createHarness();
      const tutor = await launch({ user: "tutor-1", role: "TeachingAssistant" });
      const teacher = await launch({ user: "teacher-1", role: "Instructor" });
      const body = { slug: "q1-java/listen", title: "Listen", moduleKind: "java" };
      expect((await createAssignment(backend, tutor, body)).statusCode).toBe(403);

      const otherCourseId = backend.dbManager.writeTx((db) => {
        const res = db
          .prepare(
            `INSERT INTO courses (school_id, slug, title, school_year)
             SELECT school_id, 'other/course', 'Other', school_year FROM courses LIMIT 1`,
          )
          .run();
        return String(res.lastInsertRowid);
      }, "test:other-course");
      const denied = await createAssignment(
        backend,
        { ...teacher, courseId: otherCourseId },
        body,
      );
      expect(denied.statusCode).toBe(403);
      expect(countAssignments(backend)).toBe(0);
    });

    it("treats an activity title without a match as no assignment reference", async () => {
      const { backend, launch } = await createHarness();
      for (const role of ["Learner", "Instructor"] as const) {
        const result = await launch({
          user: `u-${role}`,
          role,
          resourceLinkId: "rl-general",
          title: "Zur Informatik-Werkstatt",
        });
        expect(result.next).toBeNull();
      }
      expect(countAssignments(backend)).toBe(0);
      expect(countAssignmentBindings(backend)).toBe(0);
    });

    it("still resolves an existing assignment by the activity title", async () => {
      const { backend, launch } = await createHarness();
      const teacher = await launch({ user: "teacher-1", role: "Instructor" });
      await createAssignment(backend, teacher, {
        slug: "lti/listen-uben",
        title: "Listen üben",
        moduleKind: "java",
      });
      const student = await launch({
        user: "s1",
        role: "Learner",
        resourceLinkId: "rl-1",
        title: "Listen üben",
      });
      expect(student.next).toBe(`${COURSE_PATH}/lti%2Flisten-uben`);
    });

    it("reports a mistyped slug instead of opening another assignment with the same template or title", async () => {
      const { backend, launch } = await createHarness();
      const teacher = await launch({ user: "teacher-1", role: "Instructor" });
      for (const body of [
        { slug: "q1-java/listen", templateSlug: "vorlagen/listen" },
        { slug: "lti/listen-uben" },
      ]) {
        const res = await createAssignment(backend, teacher, {
          ...body,
          title: "Listen üben",
          moduleKind: "java",
        });
        expect(res.statusCode).toBe(201);
      }
      const result = await launch({
        user: "s1",
        role: "Learner",
        resourceLinkId: "rl-1",
        title: "Listen üben",
        custom: { assignment_slug: "q1-java/lisen", template_slug: "vorlagen/listen" },
      });
      expect(result.next).toBe(`${COURSE_PATH}/q1-java%2Flisen`);
      expect(countAssignmentBindings(backend)).toBe(0);
    });

    it("ignores a binding whose assignment was deleted", async () => {
      const { backend, launch } = await createHarness();
      const link = { resourceLinkId: "rl-1", custom: { assignment_slug: "q1-java/listen" } };
      const teacher = await launch({ user: "teacher-1", role: "Instructor", ...link });
      const body = { slug: "q1-java/listen", title: "Listen", moduleKind: "java" };
      expect((await createAssignment(backend, teacher, body)).statusCode).toBe(201);
      await launch({ user: "s1", role: "Learner", ...link });
      backend.dbManager.writeTx((db) => {
        db.prepare("DELETE FROM assignments").run();
      }, "test:delete-assignment");

      const missing = await launch({ user: "s1", role: "Learner", ...link });
      expect(missing.fragment.get("assignment")).toBeNull();
      expect(missing.next).toBe(`${COURSE_PATH}/q1-java%2Flisten`);

      const recreated = await createAssignment(backend, teacher, body);
      const again = await launch({ user: "s1", role: "Learner", ...link });
      expect(again.fragment.get("assignment")).toBe(recreated.json<{ id: string }>().id);
    });

    it("limits the suggested title and passes template and predecessor on to the teacher", async () => {
      const { launch } = await createHarness();
      const result = await launch({
        user: "teacher-1",
        role: "Instructor",
        // The emoji straddles the length limit; cutting it in half must not break the redirect.
        title: `${"a".repeat(199)}\u{1F600} <script>&next=https://evil.example`,
        custom: {
          template_slug: "vorlagen/listen",
          continue_from_slug: "q1-java/felder",
        },
      });
      expect(result.next).toBe(`${COURSE_PATH}/vorlagen%2Flisten`);
      expect(result.fragment.getAll("next")).toHaveLength(1);
      expect(result.fragment.get("title")!.length).toBeLessThanOrEqual(200);
      expect(result.fragment.get("template")).toBe("vorlagen/listen");
      expect(result.fragment.get("continueFrom")).toBe("q1-java/felder");
      expect(result.fragment.get("kind")).toBeNull();
    });
  },
);
