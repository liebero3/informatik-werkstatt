import { Type, type Static } from "typebox";

/**
 * Base URL prefix for all v2 HTTP and SSE API endpoints.
 */
export const OIDE_API_PREFIX = "/api/v2" as const;

/**
 * Wire protocol version shared across client, backend, and native thin shells.
 */
export const OIDE_PROTOCOL_VERSION = 1 as const;

/**
 * The four security isolation zones of the web application.
 */
export const ZoneIdSchema = Type.Union([
  Type.Literal("ide"),
  Type.Literal("control"),
  Type.Literal("embed"),
  Type.Literal("sandbox"),
]);
export type ZoneId = Static<typeof ZoneIdSchema>;

/**
 * Canonical cross-system identifier with two or more slash-separated lowercase
 * segments (e.g. `q1-db/instahub` or `q1-lds/b2-queue/warteschlange-drucker`).
 * External LMS/dock references must resolve via canonical slugs rather than
 * numeric LMS IDs.
 */
export const CANONICAL_SLUG_PATTERN =
  "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$";

export const CanonicalSlugSchema = Type.String({
  pattern: CANONICAL_SLUG_PATTERN,
  minLength: 3,
  maxLength: 255,
});
export type CanonicalSlug = Static<typeof CanonicalSlugSchema>;

/**
 * School-wide identity roles.
 */
export const SchoolRoleSchema = Type.Union([
  Type.Literal("student"),
  Type.Literal("teacher"),
  Type.Literal("school_admin"),
  Type.Literal("system_admin"),
]);
export type SchoolRole = Static<typeof SchoolRoleSchema>;

/**
 * Course-scoped membership roles.
 */
export const CourseRoleSchema = Type.Union([
  Type.Literal("student"),
  Type.Literal("tutor"),
  Type.Literal("co_teacher"),
  Type.Literal("teacher"),
  Type.Literal("substitute"),
]);
export type CourseRole = Static<typeof CourseRoleSchema>;
