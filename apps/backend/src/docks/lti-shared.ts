import { randomBytes } from "node:crypto";
import type { CourseRole, ModuleKind } from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { SessionService } from "../auth/session-service.js";

const VALID_MODULE_KINDS: ReadonlySet<string> = new Set<ModuleKind>([
  "java",
  "sql",
  "struktogramm",
  "automata",
  "python",
  "web",
  "blocks",
]);

/**
 * Normalizes any external slug, custom parameter, or title into a clean
 * canonical `<namespace>/<slug>` or `<slug>` string (never a numeric LMS ID).
 */
export function normalizeCanonicalSlug(
  raw: string | undefined | null,
  fallbackNamespace = "lti",
): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  // Reject bare numeric LMS IDs so ID drift can never enter canonical slug fields.
  if (/^\d+$/.test(trimmed)) {
    return null;
  }

  const segments = trimmed
    .split("/")
    .map((seg) =>
      seg
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");

  if (segments.length === 0) {
    return null;
  }
  if (segments.length === 1) {
    return `${fallbackNamespace}/${segments[0]!}`;
  }
  return segments.slice(0, 3).join("/");
}

type LaunchCourseRole = Extract<CourseRole, "teacher" | "tutor" | "student">;

/**
 * Context roles of LTI 1.3 (appendix A.2.3) and LTI 1.1 (appendix A.2.3), written as LTI 1.1
 * handles `<principal role>[/<sub-role>]`. Technical staff and observers of a course get no
 * teaching rights.
 */
const CONTEXT_ROLES: Readonly<Record<LaunchCourseRole, readonly string[]>> = {
  teacher: [
    "Administrator",
    "Administrator/Administrator",
    "Instructor",
    "Instructor/ExternalInstructor",
    "Instructor/GuestInstructor",
    "Instructor/Lecturer",
    "Instructor/PrimaryInstructor",
    "Instructor/SecondaryInstructor",
  ],
  tutor: [
    "ContentDeveloper",
    "ContentDeveloper/ContentDeveloper",
    "ContentDeveloper/ContentExpert",
    "ContentDeveloper/ExternalContentExpert",
    "ContentDeveloper/Librarian",
    "Mentor",
    "Mentor/ExternalLearningFacilitator",
    "Mentor/ExternalMentor",
    "Mentor/ExternalTutor",
    "Mentor/LearningFacilitator",
    "Mentor/Mentor",
    "Mentor/Tutor",
    "TeachingAssistant",
    // A sub-role of TeachingAssistant in LTI 1.1 and of Instructor in LTI 1.3.
    ...["TeachingAssistant", "Instructor"].flatMap((principal) => [
      `${principal}/Grader`,
      `${principal}/TeachingAssistant`,
      `${principal}/TeachingAssistantGroup`,
      `${principal}/TeachingAssistantOffering`,
      `${principal}/TeachingAssistantSection`,
      `${principal}/TeachingAssistantSectionAssociation`,
      `${principal}/TeachingAssistantTemplate`,
    ]),
  ],
  student: [
    "Administrator/Developer",
    "Administrator/ExternalDeveloper",
    "Administrator/ExternalSupport",
    "Administrator/ExternalSystemAdministrator",
    "Administrator/Support",
    "Administrator/SystemAdministrator",
    "Learner",
    "Learner/ExternalLearner",
    "Learner/GuestLearner",
    "Learner/Instructor",
    "Learner/Learner",
    "Learner/NonCreditLearner",
    "Manager",
    "Manager/AreaManager",
    "Manager/CourseCoordinator",
    "Manager/ExternalObserver",
    "Manager/Manager",
    "Manager/Observer",
    "Member",
    "Member/Member",
    "Mentor/Advisor",
    "Mentor/Auditor",
    "Mentor/ExternalAdvisor",
    "Mentor/ExternalAuditor",
    "Mentor/ExternalReviewer",
    "Mentor/Reviewer",
    "Officer",
    "Officer/Chair",
    "Officer/Communications",
    "Officer/Secretary",
    "Officer/Treasurer",
    "Officer/Vice-Chair",
  ],
};

const COURSE_ROLE_BY_HANDLE: ReadonlyMap<string, LaunchCourseRole> = new Map(
  (["teacher", "tutor", "student"] as const).flatMap((role) =>
    CONTEXT_ROLES[role].map((handle) => [handle.toLowerCase(), role] as const),
  ),
);

/** `…/membership#Instructor`, `…/membership/Instructor#Lecturer` (LTI 1.3) */
const MEMBERSHIP_URI =
  /^https?:\/\/purl\.imsglobal\.org\/vocab\/lis\/v2\/membership(?:#|\/(?=[^#]+#))([^#/]+)(?:#([^#/]+))?$/;
/** `Instructor`, `Instructor/Lecturer`, `urn:lti:role:ims/lis/Instructor/Lecturer` (LTI 1.1) */
const CONTEXT_HANDLE = /^(?:urn:lti:role:ims\/lis\/)?([^:/#]+)(?:\/([^:/#]+))?$/;

/**
 * Maps the roles of a launch to the course-local `course_memberships.role`, or `null` if none of
 * them says anything about the course.
 *
 * Only context roles count. Roles in the institution or the whole LMS (`institution/person`,
 * `system/person`, `urn:lti:instrole`, `urn:lti:sysrole`) describe the person, not the course.
 * A sub-role replaces its principal role, which platforms should send along with it. Otherwise
 * the strongest role counts.
 *
 * HARD INVARIANT: `users.school_role` is NEVER promoted from an LTI launch.
 */
export function mapLtiRolesToCourseRole(roles: readonly string[]): LaunchCourseRole | null {
  const handles = new Set<string>();
  for (const raw of roles) {
    const role = raw.trim().toLowerCase();
    const match = MEMBERSHIP_URI.exec(role) ?? CONTEXT_HANDLE.exec(role);
    if (match === null) {
      continue;
    }
    const handle = match[2] === undefined ? match[1]! : `${match[1]!}/${match[2]}`;
    if (COURSE_ROLE_BY_HANDLE.has(handle)) {
      handles.add(handle);
    }
  }
  for (const handle of [...handles]) {
    const [principal, subRole] = handle.split("/");
    if (subRole !== undefined) {
      handles.delete(principal!);
    }
  }
  const granted = new Set([...handles].map((handle) => COURSE_ROLE_BY_HANDLE.get(handle)));
  return (["teacher", "tutor", "student"] as const).find((role) => granted.has(role)) ?? null;
}

export function normalizeModuleKind(raw: string | undefined | null): ModuleKind {
  if (raw === undefined || raw === null) {
    return "java";
  }
  const normalized = raw.trim().toLowerCase();
  if (VALID_MODULE_KINDS.has(normalized)) {
    return normalized as ModuleKind;
  }
  if (normalized === "js" || normalized === "html" || normalized === "htmlcss") {
    return "web";
  }
  if (normalized === "py") {
    return "python";
  }
  if (normalized === "blockly" || normalized === "scratch") {
    return "blocks";
  }
  if (normalized === "nsd" || normalized === "structogram") {
    return "struktogramm";
  }
  if (normalized === "fsm" || normalized === "dea" || normalized === "nea") {
    return "automata";
  }
  return "java";
}

export interface LtiPlatformRow {
  readonly id: number;
  readonly school_id: number;
  readonly dock_kind: "lti13" | "lti11";
  readonly name: string;
  readonly issuer: string;
  readonly client_id: string;
  readonly deployment_id: string;
  readonly config_json: string;
  readonly secret_enc: string | null;
  readonly trusted_federation: number;
  readonly enabled: number;
}

export class UserLockedError extends Error {
  readonly userId: number;

  constructor(userId: number) {
    super(`User account ${userId} is locked`);
    this.name = "UserLockedError";
    this.userId = userId;
  }
}

export interface LtiLaunchResolutionInput {
  readonly platform: LtiPlatformRow;
  readonly dockKind: "lti13" | "lti11";
  readonly externalSubject: string;
  readonly externalUsername?: string;
  readonly displayName?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly rawRoles: readonly string[];
  readonly contextId: string;
  readonly contextTitle?: string;
  readonly contextLabel?: string;
  readonly resourceLinkId?: string;
  readonly resourceLinkTitle?: string;
  readonly assignmentSlug?: string;
  readonly templateSlug?: string;
  readonly continueFromSlug?: string;
  readonly moduleKind?: string;
  readonly claimsJson?: Record<string, unknown>;
}

export interface LtiLaunchResolutionResult {
  readonly userId: number;
  readonly courseId: number;
  readonly assignmentId: number | null;
  readonly courseRole: CourseRole;
  readonly exchangeCode: string;
  readonly handoffUrl: string;
}

function currentSchoolYear(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const startYear = month >= 8 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, "0");
  return `${startYear}/${endShort}`;
}

/**
 * Resolves user identity (takeover-safe, NEVER promoting `users.school_role`),
 * course & assignment via `dock_bindings` + canonical slugs (0 LMS columns in core tables),
 * and mints a 30s Safari-ITP-safe one-time handoff code.
 */
export function resolveLtiLaunchIdentityAndBindings(
  dbManager: DatabaseManager,
  sessionService: SessionService,
  input: LtiLaunchResolutionInput,
): LtiLaunchResolutionResult {
  const statedRole = mapLtiRolesToCourseRole(input.rawRoles);
  const schoolId = input.platform.school_id;
  const nowIso = new Date().toISOString();

  const resolved = dbManager.writeTx((db) => {
    // 1. Takeover-safe user resolution (Stage 1: exact external_identities match).
    let userId: number | null = null;
    const existingIdentity = db
      .prepare(
        `SELECT ei.user_id, u.is_locked
           FROM external_identities ei
           JOIN users u ON u.id = ei.user_id
          WHERE ei.provider = ? AND ei.issuer = ? AND ei.external_subject = ?`,
      )
      .get(input.dockKind, input.platform.issuer, input.externalSubject) as
      | { user_id: number; is_locked: number }
      | undefined;

    if (existingIdentity !== undefined) {
      if (existingIdentity.is_locked === 1) {
        throw new UserLockedError(existingIdentity.user_id);
      }
      userId = existingIdentity.user_id;
      db.prepare(
        `UPDATE external_identities
            SET last_login_at = ?, claims_json = ?
          WHERE provider = ? AND issuer = ? AND external_subject = ?`,
      ).run(
        nowIso,
        JSON.stringify(input.claimsJson ?? {}),
        input.dockKind,
        input.platform.issuer,
        input.externalSubject,
      );
    }

    // Stage 3: Link to a school account by email, only if the operator allowed it for this
    // platform. The account must come from the school sign-on: an address known only from another
    // launch proves nothing. If several school accounts share the address, or another user of the
    // same LMS already claims the address or the account, nobody can tell who is meant, so
    // nothing is linked. (LTI 1.1 and 1.3 of one LMS share its user ids.)
    const email = input.email?.trim() ?? "";
    if (
      userId === null &&
      input.platform.trusted_federation === 1 &&
      input.emailVerified !== false &&
      email.length > 0
    ) {
      const matches = db
        .prepare(
          `SELECT DISTINCT u.id, u.is_ephemeral, u.is_locked
             FROM users u
             JOIN external_identities oidc
               ON oidc.user_id = u.id AND oidc.provider = 'oidc' AND oidc.trusted_for_link = 1
            WHERE u.school_id = ? AND oidc.email = ? COLLATE NOCASE`,
        )
        .all(schoolId, email) as Array<{ id: number; is_ephemeral: number; is_locked: number }>;
      const match = matches.length === 1 ? matches[0] : undefined;
      const claimedByOther =
        match !== undefined &&
        db
          .prepare(
            `SELECT 1 FROM external_identities
              WHERE provider <> 'oidc' AND issuer = ? AND external_subject <> ?
                AND (user_id = ? OR email = ? COLLATE NOCASE)`,
          )
          .get(input.platform.issuer, input.externalSubject, match.id, email) !== undefined;
      if (match !== undefined && match.is_ephemeral === 0 && !claimedByOther) {
        if (match.is_locked === 1) {
          // A separate account would get around the lock and stay separate after it is lifted.
          throw new UserLockedError(match.id);
        }
        userId = match.id;
        db.prepare(
          `INSERT INTO external_identities (
             user_id, provider, issuer, external_subject, external_username,
             email, trusted_for_link, claims_json, last_login_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        ).run(
          userId,
          input.dockKind,
          input.platform.issuer,
          input.externalSubject,
          input.externalUsername ?? null,
          email,
          JSON.stringify(input.claimsJson ?? {}),
          nowIso,
        );
      }
    }

    // Stage 4: Create new isolated user with school_role = 'student' (NEVER 'teacher' from LTI!).
    if (userId === null) {
      const baseUsername = (
        input.externalUsername?.trim() ||
        `${input.dockKind}_${input.externalSubject.replace(/[^A-Za-z0-9._-]+/g, "_")}`
      ).slice(0, 48);

      let candidateUsername = baseUsername;
      const clash = db
        .prepare("SELECT id FROM users WHERE school_id = ? AND username = ?")
        .get(schoolId, candidateUsername) as { id: number } | undefined;
      if (clash !== undefined) {
        candidateUsername = `${baseUsername.slice(0, 38)}_${randomBytes(4).toString("hex")}`;
      }

      const displayName =
        input.displayName?.trim() ||
        [input.firstName?.trim(), input.lastName?.trim()]
          .filter((s): s is string => s !== undefined && s.length > 0)
          .join(" ") ||
        candidateUsername;

      const userRes = db
        .prepare(
          `INSERT INTO users (
             school_id, username, display_name, first_name, last_name, email, school_role, last_login_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'student', ?)`,
        )
        .run(
          schoolId,
          candidateUsername,
          displayName,
          input.firstName?.trim() ?? "",
          input.lastName?.trim() ?? "",
          input.email?.trim() ?? null,
          nowIso,
        );
      userId = Number(userRes.lastInsertRowid);

      db.prepare(
        `INSERT INTO external_identities (
           user_id, provider, issuer, external_subject, external_username,
           email, trusted_for_link, claims_json, last_login_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        userId,
        input.dockKind,
        input.platform.issuer,
        input.externalSubject,
        input.externalUsername ?? null,
        input.email?.trim() ?? null,
        JSON.stringify(input.claimsJson ?? {}),
        nowIso,
      );
    }

    // 2. Resolve or provision course via dock_bindings (0 LMS columns in courses!).
    const courseBinding = db
      .prepare(
        `SELECT target_id FROM dock_bindings
          WHERE school_id = ? AND dock_kind = ? AND platform_id = ?
            AND target_type = 'course' AND external_context = ? AND external_resource = ''`,
      )
      .get(schoolId, input.dockKind, input.platform.id, input.contextId) as
      | { target_id: number }
      | undefined;

    let courseId: number;
    if (courseBinding !== undefined) {
      courseId = courseBinding.target_id;
    } else {
      const courseTitle =
        input.contextTitle?.trim() ||
        input.contextLabel?.trim() ||
        `LTI Course ${input.contextId}`;
      const baseCourseSlug =
        normalizeCanonicalSlug(
          input.contextLabel || input.contextTitle || `ctx-${input.contextId}`,
          "lti",
        ) ?? `lti/course-${randomBytes(4).toString("hex")}`;

      let courseSlug = baseCourseSlug;
      const slugClash = db
        .prepare("SELECT id FROM courses WHERE school_id = ? AND slug = ?")
        .get(schoolId, courseSlug) as { id: number } | undefined;
      if (slugClash !== undefined) {
        courseSlug = `${baseCourseSlug}-${randomBytes(3).toString("hex")}`;
      }

      const courseRes = db
        .prepare(
          `INSERT INTO courses (school_id, slug, title, school_year, standalone_mode)
           VALUES (?, ?, ?, ?, 'companion')`,
        )
        .run(schoolId, courseSlug, courseTitle, currentSchoolYear());
      courseId = Number(courseRes.lastInsertRowid);

      db.prepare(
        `INSERT INTO dock_bindings (
           school_id, platform_id, dock_kind, target_type, target_id,
           external_context, external_resource, metadata_json
         ) VALUES (?, ?, ?, 'course', ?, ?, '', ?)`,
      ).run(
        schoolId,
        input.platform.id,
        input.dockKind,
        courseId,
        input.contextId,
        JSON.stringify({ contextLabel: input.contextLabel ?? null }),
      );
    }

    // 3. Upsert course-local membership (strictly course-local role). A launch without a course
    // role, e.g. by a site administrator who is not enrolled, may enter with the fewest rights
    // but neither grants nor takes away a role the person already has here.
    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role, source, updated_at)
       VALUES (?, ?, ?, 'lti_launch', ?)
       ON CONFLICT(course_id, user_id) DO UPDATE SET
         role = excluded.role,
         source = 'lti_launch',
         updated_at = excluded.updated_at
       WHERE ? = 1`,
    ).run(courseId, userId, statedRole ?? "student", nowIso, statedRole === null ? 0 : 1);
    const { role: courseRole } = db
      .prepare("SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?")
      .get(courseId, userId) as { role: CourseRole };

    // 4. Resolve assignment strictly via dock_bindings or canonical slugs (NEVER numeric LMS IDs!).
    const canonicalAssignmentSlug = normalizeCanonicalSlug(input.assignmentSlug);
    const canonicalTemplateSlug = normalizeCanonicalSlug(input.templateSlug);
    const canonicalContinueFromSlug = normalizeCanonicalSlug(
      input.continueFromSlug,
    );
    const canonicalTitleSlug = normalizeCanonicalSlug(input.resourceLinkTitle);
    const preferredSlug =
      canonicalAssignmentSlug ?? canonicalTemplateSlug ?? canonicalTitleSlug;

    let assignmentId: number | null = null;

    if (
      input.resourceLinkId !== undefined &&
      input.resourceLinkId.trim().length > 0
    ) {
      const assignBinding = db
        .prepare(
          `SELECT target_id FROM dock_bindings
            WHERE school_id = ? AND dock_kind = ? AND platform_id = ?
              AND target_type = 'assignment' AND external_context = ? AND external_resource = ?`,
        )
        .get(
          schoolId,
          input.dockKind,
          input.platform.id,
          input.contextId,
          input.resourceLinkId.trim(),
        ) as { target_id: number } | undefined;
      if (assignBinding !== undefined) {
        assignmentId = assignBinding.target_id;
      }
    }

    // Self-healing slug resolution (resilient to LMS backup/restore ID drift!).
    if (assignmentId === null && preferredSlug !== null) {
      const slugCandidates = [
        canonicalAssignmentSlug,
        canonicalTemplateSlug,
        canonicalTitleSlug,
      ].filter((s): s is string => s !== null);

      for (const candidate of slugCandidates) {
        const found = db
          .prepare(
            `SELECT id FROM assignments
              WHERE course_id = ? AND (slug = ? OR template_slug_ref = ?)
              LIMIT 1`,
          )
          .get(courseId, candidate, candidate) as { id: number } | undefined;
        if (found !== undefined) {
          assignmentId = found.id;
          break;
        }
      }

      if (assignmentId === null) {
        const title =
          input.resourceLinkTitle?.trim() || preferredSlug.split("/").pop() || preferredSlug;
        const kind = normalizeModuleKind(input.moduleKind);
        const assignRes = db
          .prepare(
            `INSERT INTO assignments (
               school_id, course_id, slug, title, kind,
               template_slug_ref, continue_from_slug
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            schoolId,
            courseId,
            preferredSlug,
            title,
            kind,
            canonicalTemplateSlug,
            canonicalContinueFromSlug,
          );
        assignmentId = Number(assignRes.lastInsertRowid);
      }

      if (
        input.resourceLinkId !== undefined &&
        input.resourceLinkId.trim().length > 0
      ) {
        db.prepare(
          `INSERT OR REPLACE INTO dock_bindings (
             school_id, platform_id, dock_kind, target_type, target_id,
             external_context, external_resource, metadata_json, updated_at
           ) VALUES (?, ?, ?, 'assignment', ?, ?, ?, ?, ?)`,
        ).run(
          schoolId,
          input.platform.id,
          input.dockKind,
          assignmentId,
          input.contextId,
          input.resourceLinkId.trim(),
          JSON.stringify({
            assignmentSlug: canonicalAssignmentSlug,
            templateSlug: canonicalTemplateSlug,
            continueFromSlug: canonicalContinueFromSlug,
          }),
          nowIso,
        );
      }
    }

    db.prepare("UPDATE dock_platforms SET last_used_at = ? WHERE id = ?").run(
      nowIso,
      input.platform.id,
    );

    // Address of the assignment in the web app; the web shell opens it after the code exchange.
    const target =
      assignmentId === null
        ? undefined
        : (db
            .prepare(
              `SELECT c.slug AS course_slug, a.slug AS assignment_slug
                 FROM assignments a JOIN courses c ON c.id = a.course_id
                WHERE a.id = ?`,
            )
            .get(assignmentId) as
            | { course_slug: string; assignment_slug: string }
            | undefined);

    return { userId, courseId, courseRole, assignmentId, preferredSlug, target };
  }, "lti:resolve-launch");

  // 5. Mint 30-second one-time handoff code (Safari-ITP safe: zero third-party cookies!).
  const { code } = sessionService.createExchangeCode({
    userId: resolved.userId,
    purpose: "lti_launch",
    authMethod: input.dockKind,
    ttlSeconds: 30,
  });

  const fragmentParts = [
    `code=${encodeURIComponent(code)}`,
    `course=${encodeURIComponent(String(resolved.courseId))}`,
  ];
  if (resolved.assignmentId !== null) {
    fragmentParts.push(
      `assignment=${encodeURIComponent(String(resolved.assignmentId))}`,
    );
  }
  if (resolved.preferredSlug !== null) {
    fragmentParts.push(`slug=${encodeURIComponent(resolved.preferredSlug)}`);
  }

  if (resolved.target !== undefined) {
    // Same shape as `formatIdeRoute` in the web shell: one encoded segment per slug. The variant
    // with an `/aufgabe/` separator is ambiguous for course slugs such as `lti/aufgabe`.
    const next = `/app/kurs/${encodeURIComponent(resolved.target.course_slug)}/${encodeURIComponent(resolved.target.assignment_slug)}`;
    fragmentParts.push(`next=${encodeURIComponent(next)}`);
  }

  return {
    userId: resolved.userId,
    courseId: resolved.courseId,
    assignmentId: resolved.assignmentId,
    courseRole: resolved.courseRole,
    exchangeCode: code,
    handoffUrl: `/app/dock-handoff#${fragmentParts.join("&")}`,
  };
}
