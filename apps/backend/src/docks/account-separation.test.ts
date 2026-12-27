import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { computeOAuth1aSignature } from "./lti11/lti11-dock.js";

const HOST = "ide.example.org";
const SSO = "https://sso.example.org/realms/school";
const MOODLE = "https://moodle.example.org";
const TEACHER_EMAIL = "teacher@example.org";
const CLAIM = "https://purl.imsglobal.org/spec/lti/claim";

interface Person {
  readonly sub: string;
  readonly username?: string;
  readonly email?: string;
  /** Roles as the LMS sends them; a learner of the course by default. */
  readonly roles?: readonly string[];
  /** Slug of the assignment the link names; none by default. */
  readonly assignment?: string;
}

interface Account {
  readonly userId: string;
  readonly username: string;
  readonly schoolRole: string;
}

type LtiVersion = "lti11" | "lti13";

const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

/** One backend with school sign-on and a Moodle that may link accounts by email. */
async function makeSchool(defaultVersion: LtiVersion) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({
    keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }],
  });
  const sign = (claims: Record<string, unknown>, issuer: string, audience: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-accounts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let ssoClaims: Record<string, unknown> = {};
  const backend = createApp(
    loadConfigFromEnv({
      OIDE_DATA_DIR: dir,
      OIDE_IDE_HOST: HOST,
      OIDE_IDE_ORIGIN: `https://${HOST}`,
      OIDE_LOG_LEVEL: "silent",
      OIDE_OIDC_ISSUER: SSO,
      OIDE_OIDC_CLIENT_ID: "werkstatt",
      OIDE_OIDC_TEACHER_GROUPS: "/Teachers",
    }),
    {
      oidcJwks: jwks,
      lti13JwksResolver: () => jwks,
      oidcTokenExchanger: async () => ({ id_token: await sign(ssoClaims, SSO, "werkstatt") }),
    },
  );
  cleanups.push(() => backend.close());
  await backend.app.ready();
  const schoolId = backend.sessionService.ensureDefaultSchool();
  backend.dbManager.writeTx((db) => {
    for (const kind of ["lti11", "lti13"]) {
      db.prepare(
        `INSERT INTO dock_platforms (
           school_id, dock_kind, name, issuer, client_id, deployment_id, config_json, secret_enc,
           trusted_federation
         ) VALUES (?, ?, 'Moodle', ?, 'key', '1', ?, 'secret', 1)`,
      ).run(
        schoolId,
        kind,
        MOODLE,
        JSON.stringify({ authEndpoint: `${MOODLE}/auth`, jwksUri: `${MOODLE}/jwks` }),
      );
    }
  });

  const post = (url: string, fields: Record<string, string>) =>
    backend.app.inject({
      method: "POST",
      url,
      headers: { host: HOST, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(fields).toString(),
    });
  const redeem = async (location: unknown): Promise<Account> => {
    const code = new URLSearchParams(String(location).split("#")[1]).get("code");
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/exchange",
      headers: { host: HOST },
      payload: { exchangeToken: code },
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ principal: Account }>().principal;
  };

  const sendLaunch = async (person: Person, ltiVersion = defaultVersion) => {
    if (ltiVersion === "lti13") {
      const login = await post("/dock/lti13/login", {
        iss: MOODLE,
        client_id: "key",
        login_hint: "h",
      });
      const auth = new URL(String(login.headers.location));
      const idToken = await sign(
        {
          sub: person.sub,
          nonce: auth.searchParams.get("nonce"),
          preferred_username: person.username,
          email: person.email,
          [`${CLAIM}/message_type`]: "LtiResourceLinkRequest",
          [`${CLAIM}/version`]: "1.3.0",
          [`${CLAIM}/deployment_id`]: "1",
          [`${CLAIM}/roles`]: person.roles ?? [
            "http://purl.imsglobal.org/vocab/lis/v2/membership#Learner",
          ],
          [`${CLAIM}/context`]: { id: "course-1" },
          [`${CLAIM}/custom`]:
            person.assignment !== undefined
              ? { assignment_slug: person.assignment, module_kind: "java" }
              : undefined,
        },
        MOODLE,
        "key",
      );
      return post("/dock/lti13/launch", {
        id_token: idToken,
        state: auth.searchParams.get("state")!,
      });
    }
    const params: Record<string, string> = {
      lti_message_type: "basic-lti-launch-request",
      lti_version: "LTI-1p0",
      oauth_consumer_key: "key",
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_nonce: crypto.randomUUID(),
      user_id: person.sub,
      roles: (person.roles ?? ["Learner"]).join(","),
      context_id: "course-1",
      ...(person.assignment !== undefined
        ? { custom_assignment_slug: person.assignment, custom_module_kind: "java" }
        : {}),
      ...(person.username !== undefined ? { ext_user_username: person.username } : {}),
      ...(person.email !== undefined ? { lis_person_contact_email_primary: person.email } : {}),
    };
    const url = `https://${HOST}/dock/lti11/launch`;
    return post("/dock/lti11/launch", {
      ...params,
      oauth_signature: computeOAuth1aSignature("POST", url, params, "secret"),
    });
  };

  return {
    backend,
    schoolId,
    signOn: async (person: Person, role: "teacher" | "student"): Promise<Account> => {
      const login = await backend.app.inject({
        url: "/api/v2/auth/oidc/login",
        headers: { host: HOST },
      });
      const auth = new URL(String(login.headers.location));
      ssoClaims = {
        sub: person.sub,
        nonce: auth.searchParams.get("nonce"),
        preferred_username: person.username,
        email: person.email,
        groups: role === "teacher" ? ["/Teachers"] : [],
      };
      const callback = await backend.app.inject({
        url: `/api/v2/auth/oidc/callback?code=c&state=${auth.searchParams.get("state")}`,
        headers: { host: HOST },
      });
      expect(callback.statusCode).toBe(303);
      return redeem(callback.headers.location);
    },
    sendLaunch,
    launch: async (person: Person, ltiVersion?: LtiVersion): Promise<Account> => {
      const res = await sendLaunch(person, ltiVersion);
      expect(res.statusCode).toBe(303);
      return redeem(res.headers.location);
    },
  };
}

describe.each(["lti13", "lti11"] as const)("accounts from Moodle and school sign-on (%s)", (version) => {
  it("links a Moodle user to the one school account with the same email", async () => {
    const school = await makeSchool(version);
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    const launched = await school.launch({ sub: "10", email: TEACHER_EMAIL.toUpperCase() });
    expect(launched.userId).toBe(teacher.userId);
    expect((await school.launch({ sub: "10" })).userId).toBe(teacher.userId);
  });

  it("never puts two Moodle users with the same email into one account", async () => {
    const school = await makeSchool(version);
    const first = await school.launch({ sub: "10", email: "same@example.org" });
    const second = await school.launch({ sub: "11", email: "same@example.org" });
    expect(second.userId).not.toBe(first.userId);

    // The same holds when the first of them is linked to a school account.
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    expect((await school.launch({ sub: "20", email: TEACHER_EMAIL })).userId).toBe(teacher.userId);
    const other = await school.launch({ sub: "21", email: TEACHER_EMAIL });
    expect(other.userId).not.toBe(teacher.userId);
    expect(other.schoolRole).toBe("student");

    // Both LTI versions of one Moodle share its user ids: same id, same person.
    const otherVersion = version === "lti13" ? "lti11" : "lti13";
    const viaOther = await school.launch({ sub: "22", email: TEACHER_EMAIL }, otherVersion);
    expect(viaOther.userId).not.toBe(teacher.userId);
  });

  it("links the same Moodle user again after a change of the LTI version", async () => {
    const school = await makeSchool(version);
    const person = { sub: "10", email: TEACHER_EMAIL };
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    expect((await school.launch(person)).userId).toBe(teacher.userId);
    const otherVersion = version === "lti13" ? "lti11" : "lti13";
    expect((await school.launch(person, otherVersion)).userId).toBe(teacher.userId);
  });

  it("rejects the launch while the matching school account is locked, and links it afterwards", async () => {
    const school = await makeSchool(version);
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    const setLocked = (locked: 0 | 1) =>
      school.backend.dbManager.writeTx((db) =>
        db.prepare("UPDATE users SET is_locked = ? WHERE id = ?").run(locked, Number(teacher.userId)),
      );
    const person = { sub: "10", email: TEACHER_EMAIL };
    setLocked(1);
    const rejected = await school.sendLaunch(person);
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json<{ code: string }>().code).toBe("account_locked");
    // Nothing is left behind that would keep the person apart from the school account.
    setLocked(0);
    expect((await school.launch(person)).userId).toBe(teacher.userId);
  });

  it("does not link when several school accounts share the email", async () => {
    const school = await makeSchool(version);
    const a = await school.signOn({ sub: "a", username: "a", email: "office@example.org" }, "teacher");
    // One of them is already linked; that must not make the other one look unambiguous.
    expect((await school.launch({ sub: "9", email: "office@example.org" })).userId).toBe(a.userId);
    school.backend.dbManager.writeTx((db) =>
      db.prepare("UPDATE external_identities SET email = NULL WHERE external_subject = '9'").run(),
    );
    const b = await school.signOn({ sub: "b", username: "b", email: "office@example.org" }, "teacher");
    const launched = await school.launch({ sub: "10", email: "office@example.org" });
    expect([a.userId, b.userId]).not.toContain(launched.userId);
  });

  it("keeps accounts apart when a launch uses the email and username before the first sign-on", async () => {
    const school = await makeSchool(version);
    const person = { username: "Teacher", email: TEACHER_EMAIL };
    const learner = await school.launch({ sub: "10", ...person });
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    expect(teacher.userId).not.toBe(learner.userId);
    expect(teacher.schoolRole).toBe("teacher");
    // The name belongs to the school account from now on.
    expect(teacher.username).toBe("teacher");

    const again = await school.launch({ sub: "10", ...person });
    expect(again.userId).toBe(learner.userId);
    expect(again.schoolRole).toBe("student");
    expect(again.username).toMatch(/^Teacher_[0-9a-f]{8}$/);
    expect((await school.signOn({ sub: "t", username: "teacher" }, "teacher")).userId).toBe(teacher.userId);

    // Two Moodle users claimed this address, so nobody can tell which one is the teacher.
    const third = await school.launch({ sub: "11", email: TEACHER_EMAIL });
    expect([teacher.userId, learner.userId]).not.toContain(third.userId);
  });

  it("still hands an imported account without any login to its school sign-on", async () => {
    const school = await makeSchool(version);
    const importedId = school.backend.dbManager.writeTx((db) =>
      Number(
        db
          .prepare("INSERT INTO users (school_id, username, email) VALUES (?, 'teacher', ?)")
          .run(school.schoolId, TEACHER_EMAIL).lastInsertRowid,
      ),
    );
    const learner = await school.launch({ sub: "10", username: "teacher", email: TEACHER_EMAIL });
    expect(learner.userId).not.toBe(String(importedId));
    const teacher = await school.signOn({ sub: "t", username: "teacher", email: TEACHER_EMAIL }, "teacher");
    expect(teacher.userId).toBe(String(importedId));
    // A linked school account survives a change of the sign-on identity as before.
    expect((await school.signOn({ sub: "t2", username: "teacher" }, "teacher")).userId).toBe(teacher.userId);
  });
});

const ROLES = {
  lti13: {
    learner: "http://purl.imsglobal.org/vocab/lis/v2/membership#Learner",
    instructor: "http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor",
    assistant: "http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant",
    schoolInstructor: "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Instructor",
    siteAdmin: [
      "http://purl.imsglobal.org/vocab/lis/v2/institution/person#Administrator",
      "http://purl.imsglobal.org/vocab/lis/v2/system/person#Administrator",
    ],
  },
  lti11: {
    learner: "Learner",
    instructor: "urn:lti:role:ims/lis/Instructor",
    assistant: "urn:lti:role:ims/lis/TeachingAssistant",
    schoolInstructor: "urn:lti:instrole:ims/lis/Instructor",
    siteAdmin: ["urn:lti:sysrole:ims/lis/Administrator", "urn:lti:instrole:ims/lis/Administrator"],
  },
} as const;

describe.each(["lti13", "lti11"] as const)("role in the course after a signed launch (%s)", (version) => {
  it("follows the course role only and never changes on a launch without one", async () => {
    const school = await makeSchool(version);
    const roles = ROLES[version];
    const roleAfter = async (sub: string, sent: readonly string[]): Promise<string> => {
      const account = await school.launch({ sub, roles: sent });
      expect(account.schoolRole).toBe("student");
      const row = school.backend.dbManager.read((db) =>
        db
          .prepare("SELECT role FROM course_memberships WHERE user_id = ?")
          .get(Number(account.userId)),
      ) as { role: string };
      return row.role;
    };

    expect(await roleAfter("1", [roles.learner, roles.schoolInstructor])).toBe("student");
    expect(await roleAfter("2", [roles.assistant])).toBe("tutor");
    // Site administrator with a course role, then without one.
    expect(await roleAfter("3", [roles.instructor, ...roles.siteAdmin])).toBe("teacher");
    expect(await roleAfter("3", roles.siteAdmin)).toBe("teacher");
    expect(await roleAfter("3", [])).toBe("teacher");
    // A stated course role still takes rights away.
    expect(await roleAfter("3", [roles.learner, ...roles.siteAdmin])).toBe("student");
    // Without a course role from the start: may enter, gets no rights.
    expect(await roleAfter("4", roles.siteAdmin)).toBe("student");
    expect(await roleAfter("5", [])).toBe("student");
  });
});

describe.each(["lti13", "lti11"] as const)("help with a broken assignment link (%s)", (version) => {
  it("goes to everyone who may manage the course, and to nobody else", async () => {
    const school = await makeSchool(version);
    const { userId } = await school.launch({ sub: "1", roles: [] });
    const helpFor = async (courseRole: string, schoolRole: string) => {
      school.backend.dbManager.writeTx((db) => {
        db.prepare("UPDATE course_memberships SET role = ? WHERE user_id = ?").run(courseRole, Number(userId));
        db.prepare("UPDATE users SET school_role = ? WHERE id = ?").run(schoolRole, Number(userId));
      });
      const fragment = async (assignment: string) => {
        // Without a course role in the launch, the role entered in the course stays.
        const res = await school.sendLaunch({ sub: "1", roles: [], assignment });
        expect(res.statusCode).toBe(303);
        return new URLSearchParams(String(res.headers.location).split("#")[1]);
      };
      return {
        shownSlug: (await fragment("4711")).get("badSlug"),
        suggestedKind: (await fragment("q1-fehlt")).get("kind"),
      };
    };

    const help = { shownSlug: "4711", suggestedKind: "java" };
    const none = { shownSlug: null, suggestedKind: null };
    for (const role of ["teacher", "co_teacher", "substitute"]) {
      expect.soft(await helpFor(role, "student"), role).toEqual(help);
    }
    for (const role of ["tutor", "student"]) {
      expect.soft(await helpFor(role, "student"), role).toEqual(none);
      // A teacher elsewhere in the school does not manage this course, an administrator does.
      expect.soft(await helpFor(role, "teacher"), `${role}, teacher`).toEqual(none);
      expect.soft(await helpFor(role, "school_admin"), `${role}, school_admin`).toEqual(help);
      expect.soft(await helpFor(role, "system_admin"), `${role}, system_admin`).toEqual(help);
    }
  });
});
