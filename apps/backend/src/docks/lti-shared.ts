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
  return segments.join("/");
}

/**
 * Maps LTI 1.3 URI roles or LTI 1.1 short/URN roles strictly to a course-local
 * `course_memberships.role`.
 *
 * HARD INVARIANT:
 * - `users.school_role` is NEVER promoted to `teacher` from an LTI launch.
 * - `TeachingAssistant` and `ContentDeveloper` ALWAYS map to course-local `tutor`,
 *   NEVER to `teacher`.
 */
export function mapLtiRolesToCourseRole(roles: readonly string[]): CourseRole {
  let hasInstructor = false;
  let hasTutor = false;

  for (const rawRole of roles) {
    const trimmed = rawRole.trim();
    if (trimmed.length === 0) {
      continue;
    }
    // Extract trailing token after '#' or ':' or '/' (e.g. ".../membership#TeachingAssistant").
    const hashIdx = trimmed.lastIndexOf("#");
    const slashIdx = trimmed.lastIndexOf("/");
    const colonIdx = trimmed.lastIndexOf(":");
    const splitIdx = Math.max(hashIdx, slashIdx, colonIdx);
    const token = (splitIdx >= 0 ? trimmed.slice(splitIdx + 1) : trimmed)
      .trim()
      .toLowerCase();

    if (token === "instructor" || token === "administrator") {
      hasInstructor = true;
    } else if (
      token === "teachingassistant" ||
      token === "teaching_assistant" ||
      token === "contentdeveloper" ||
      token === "content_developer" ||
      token === "mentor" ||
      token === "ta"
    ) {
      hasTutor = true;
    }
  }

  if (hasInstructor) {
    return "teacher";
  }
  if (hasTutor) {
    return "tutor";
  }
  return "student";
}

/** Maps a module kind or a known alias; returns `null` rather than guessing for unknown values. */
export function normalizeModuleKind(raw: string | undefined | null): ModuleKind | null {
  if (raw === undefined || raw === null) {
    return null;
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
  return null;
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

/** Limit of `CanonicalSlugSchema`; longer slugs can neither be created nor addressed. */
const MAX_SLUG_LENGTH = 255;

function normalizeAssignmentReference(raw: string | undefined): string | null {
  const slug = normalizeCanonicalSlug(raw);
  return slug !== null && slug.length <= MAX_SLUG_LENGTH ? slug : null;
}

const MAX_SHOWN_BAD_SLUG_LENGTH = 60;

/** Shortens an unusable slug for display; the web shell treats it as plain, untrusted text. */
function shortenForDisplay(raw: string): string {
  const chars = Array.from(raw.toWellFormed());
  return chars.length > MAX_SHOWN_BAD_SLUG_LENGTH
    ? `${chars.slice(0, MAX_SHOWN_BAD_SLUG_LENGTH).join("")}…`
    : chars.join("");
}

/** Matches the title limit of `POST /courses/:courseId/assignments`. */
const MAX_SUGGESTED_TITLE_LENGTH = 200;

/** Fragment parameters that prefill the web shell's form for creating a missing assignment. */
function createFormSuggestions(
  input: LtiLaunchResolutionInput,
  resolved: {
    readonly templateSlug: string | null;
    readonly continueFromSlug: string | null;
  },
): string[] {
  const suggestions: Array<readonly [string, string | null | undefined]> = [
    // `toWellFormed`: cutting may split a surrogate pair, which `encodeURIComponent` rejects.
    [
      "title",
      input.resourceLinkTitle?.trim().slice(0, MAX_SUGGESTED_TITLE_LENGTH).toWellFormed(),
    ],
    ["kind", normalizeModuleKind(input.moduleKind)],
    ["template", resolved.templateSlug],
    ["continueFrom", resolved.continueFromSlug],
  ];
  return suggestions
    .filter(([, value]) => value !== null && value !== undefined && value.length > 0)
    .map(([key, value]) => `${key}=${encodeURIComponent(value!)}`);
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
  const courseRole = mapLtiRolesToCourseRole(input.rawRoles);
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

    // 3. Upsert course-local membership (strictly course-local role).
    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role, source, updated_at)
       VALUES (?, ?, ?, 'lti_launch', ?)
       ON CONFLICT(course_id, user_id) DO UPDATE SET
         role = excluded.role,
         source = 'lti_launch',
         updated_at = excluded.updated_at`,
    ).run(courseId, userId, courseRole, nowIso);

    // 4. Resolve assignment strictly via dock_bindings or canonical slugs (NEVER numeric LMS IDs!).
    const canonicalAssignmentSlug = normalizeAssignmentReference(input.assignmentSlug);
    const canonicalTemplateSlug = normalizeAssignmentReference(input.templateSlug);
    const canonicalContinueFromSlug = normalizeAssignmentReference(input.continueFromSlug);

    // Only custom parameters name an assignment on purpose, and `assignment_slug` outranks the
    // template. Every LMS link has a title, so without a custom parameter a title may find an
    // existing assignment, but it never counts as a reference to a missing one.
    const rawAssignmentSlug = input.assignmentSlug?.trim() ?? "";
    const hasAssignmentSlug = rawAssignmentSlug.length > 0;
    const rawReference = hasAssignmentSlug ? rawAssignmentSlug : (input.templateSlug?.trim() ?? "");
    const explicitSlug = hasAssignmentSlug ? canonicalAssignmentSlug : canonicalTemplateSlug;
    const lookupSlug =
      explicitSlug ??
      (rawReference.length > 0 ? null : normalizeAssignmentReference(input.resourceLinkTitle));

    const resourceLinkId = input.resourceLinkId?.trim() ?? "";
    // `bound_slug` is the `assignment_slug` the link had when it was bound.
    const binding =
      resourceLinkId.length === 0
        ? undefined
        : (db
            .prepare(
              `SELECT b.target_id, json_extract(b.metadata_json, '$.assignmentSlug') AS bound_slug
                 FROM dock_bindings b
                 JOIN assignments a ON a.id = b.target_id AND a.course_id = ?
                WHERE b.school_id = ? AND b.dock_kind = ? AND b.platform_id = ?
                  AND b.target_type = 'assignment' AND b.external_context = ? AND b.external_resource = ?`,
            )
            .get(
              courseId,
              schoolId,
              input.dockKind,
              input.platform.id,
              input.contextId,
              resourceLinkId,
            ) as { target_id: number; bound_slug: string | null } | undefined);

    // Slug resolution is resilient to LMS backup/restore ID drift.
    const found =
      lookupSlug === null
        ? undefined
        : (db
            .prepare(
              `SELECT id, slug = ? AS is_exact FROM assignments
                WHERE course_id = ? AND (slug = ? OR template_slug_ref = ?)
                ORDER BY is_exact DESC, (id = ?) DESC, id ASC
                LIMIT 1`,
            )
            .get(lookupSlug, courseId, lookupSlug, lookupSlug, binding?.target_id ?? 0) as
            | { id: number; is_exact: number }
            | undefined);

    // A launch never creates assignments (#182): learners would get an empty one, and the slug
    // would be taken. A teacher creates it on purpose from the web shell instead.
    let assignmentId: number | null;
    if (!hasAssignmentSlug) {
      assignmentId = binding?.target_id ?? found?.id ?? null;
    } else if (found?.is_exact === 1) {
      // The link names this assignment, even if it used to be bound to another one.
      assignmentId = found.id;
    } else if (binding !== undefined && binding.bound_slug === canonicalAssignmentSlug) {
      // Unchanged link: older versions bound it although the slug matched nothing.
      assignmentId = binding.target_id;
    } else {
      assignmentId = found?.id ?? null;
    }

    const bindingOutdated =
      binding === undefined ||
      binding.target_id !== assignmentId ||
      (hasAssignmentSlug && binding.bound_slug !== canonicalAssignmentSlug);
    if (assignmentId !== null && resourceLinkId.length > 0 && bindingOutdated) {
      // Never REPLACE: that would delete the row and, by cascade, its waiting grades.
      db.prepare(
        `INSERT INTO dock_bindings (
           school_id, platform_id, dock_kind, target_type, target_id,
           external_context, external_resource, metadata_json, updated_at
         ) VALUES (?, ?, ?, 'assignment', ?, ?, ?, ?, ?)
         ON CONFLICT(school_id, dock_kind, platform_id, external_context, external_resource)
         DO UPDATE SET
           target_type = excluded.target_type,
           target_id = excluded.target_id,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      ).run(
        schoolId,
        input.platform.id,
        input.dockKind,
        assignmentId,
        input.contextId,
        resourceLinkId,
        JSON.stringify({
          assignmentSlug: canonicalAssignmentSlug,
          templateSlug: canonicalTemplateSlug,
          continueFromSlug: canonicalContinueFromSlug,
        }),
        nowIso,
      );
    }

    db.prepare("UPDATE dock_platforms SET last_used_at = ? WHERE id = ?").run(
      nowIso,
      input.platform.id,
    );

    const { slug: courseSlug } = db
      .prepare("SELECT slug FROM courses WHERE id = ?")
      .get(courseId) as { slug: string };
    // Address in the web app, opened after the code exchange. For a missing assignment the web
    // shell shows a notice there and lets teachers create it.
    const targetSlug =
      assignmentId === null
        ? explicitSlug
        : (
            db.prepare("SELECT slug FROM assignments WHERE id = ?").get(assignmentId) as {
              slug: string;
            }
          ).slug;

    return {
      userId,
      courseId,
      courseSlug,
      assignmentId,
      lookupSlug,
      targetSlug,
      // The link names an assignment, but its value cannot be a slug (e.g. a numeric LMS ID).
      unusableReference:
        assignmentId === null && explicitSlug === null && rawReference.length > 0
          ? rawReference
          : null,
      templateSlug: canonicalTemplateSlug,
      continueFromSlug: canonicalContinueFromSlug,
    };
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
  if (resolved.lookupSlug !== null) {
    fragmentParts.push(`slug=${encodeURIComponent(resolved.lookupSlug)}`);
  }
  if (resolved.unusableReference !== null) {
    // There is no address for such a link, so the web shell explains it on the start page.
    fragmentParts.push("badLink=1");
    if (courseRole === "teacher") {
      fragmentParts.push(
        `badSlug=${encodeURIComponent(shortenForDisplay(resolved.unusableReference))}`,
      );
    }
  }

  if (resolved.targetSlug !== null) {
    // Same shape as `formatIdeRoute` in the web shell: one encoded segment per slug. The variant
    // with an `/aufgabe/` separator is ambiguous for course slugs such as `lti/aufgabe`.
    const next = `/app/kurs/${encodeURIComponent(resolved.courseSlug)}/${encodeURIComponent(resolved.targetSlug)}`;
    fragmentParts.push(`next=${encodeURIComponent(next)}`);

    if (resolved.assignmentId === null && courseRole === "teacher") {
      fragmentParts.push(...createFormSuggestions(input, resolved));
    }
  }

  return {
    userId: resolved.userId,
    courseId: resolved.courseId,
    assignmentId: resolved.assignmentId,
    courseRole,
    exchangeCode: code,
    handoffUrl: `/app/dock-handoff#${fragmentParts.join("&")}`,
  };
}
