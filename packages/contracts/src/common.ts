import { Type, type Static, type TSchema } from "typebox";

/**
 * Base URL prefix for all v2 HTTP and SSE API endpoints.
 */
export const OIDE_API_PREFIX = "/api/v2" as const;

/**
 * Wire protocol version shared across client, backend, and native thin shells.
 */
export const OIDE_PROTOCOL_VERSION = 1 as const;

/**
 * Token, cookie, and identifier prefixes and patterns shared across zones.
 */
export const SESSION_COOKIE_NAME = "__Host-oide_sid" as const;
export const BEARER_SESSION_PREFIX = "oides_" as const;
export const BEAMER_TOKEN_PREFIX = "oideb_" as const;
export const AGENT_KEY_PREFIX = "oidea2_" as const;
export const SUBMISSION_ID_PREFIX = "sub_" as const;
export const BUG_PUBLIC_ID_PATTERN = "^BR-[0-9]{4}-[0-9]{4,}$" as const;

export const TokenPrefix = {
  SESSION_COOKIE_NAME,
  BEARER_SESSION_PREFIX,
  BEAMER_TOKEN_PREFIX,
  AGENT_KEY_PREFIX,
  SUBMISSION_ID_PREFIX,
  BUG_PUBLIC_ID_PATTERN,
} as const;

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

/**
 * All seven instructional workbench modules supported across grades 6 through Q2.
 */
export const ModuleKindSchema = Type.Union([
  Type.Literal("java"),
  Type.Literal("sql"),
  Type.Literal("struktogramm"),
  Type.Literal("automata"),
  Type.Literal("python"),
  Type.Literal("web"),
  Type.Literal("blocks"),
]);
export type ModuleKind = Static<typeof ModuleKindSchema>;

/**
 * Canonical order of all seven workbench modules used for deterministic normalization.
 */
export const ALL_MODULE_KINDS: readonly ModuleKind[] = [
  "java",
  "python",
  "sql",
  "blocks",
  "web",
  "automata",
  "struktogramm",
] as const;

const MODULE_KIND_SET: ReadonlySet<string> = new Set(ALL_MODULE_KINDS);

/**
 * Runtime type guard checking whether a value is a valid `ModuleKind`.
 */
export function isModuleKind(value: unknown): value is ModuleKind {
  return typeof value === "string" && MODULE_KIND_SET.has(value);
}

/**
 * Upper bound on raw `allowedModules` arrays before deduplication.
 */
export const MAX_ALLOWED_MODULES_ITEMS = 16 as const;

/**
 * Optional list of workshop modules permitted while working on an assignment or task (#162).
 */
export const AllowedModulesSchema = Type.Array(ModuleKindSchema, {
  maxItems: MAX_ALLOWED_MODULES_ITEMS,
});
export type AllowedModules = Static<typeof AllowedModulesSchema>;

/**
 * Normalizes a task's `allowedModules` list:
 * - Always places `primaryModule` first (even if `raw` is omitted, empty, or omits `primaryModule`).
 * - Strips invalid entries and duplicates.
 * - Orders additional allowed modules deterministically in canonical `ALL_MODULE_KINDS` order.
 */
export function normalizeAllowedModules(
  primaryModule: ModuleKind,
  raw?: readonly ModuleKind[] | readonly unknown[] | null,
): ModuleKind[] {
  const extras = new Set<ModuleKind>();
  if (raw !== undefined && raw !== null) {
    for (const entry of raw) {
      if (isModuleKind(entry) && entry !== primaryModule) {
        extras.add(entry);
      }
    }
  }
  const orderedExtras = ALL_MODULE_KINDS.filter((kind) => extras.has(kind));
  return [primaryModule, ...orderedExtras];
}

/**
 * Template kinds include all seven workbench modules plus standalone SQL database seeds.
 */
export const TemplateKindSchema = Type.Union([
  Type.Literal("java"),
  Type.Literal("sql"),
  Type.Literal("struktogramm"),
  Type.Literal("automata"),
  Type.Literal("python"),
  Type.Literal("web"),
  Type.Literal("blocks"),
  Type.Literal("database"),
]);
export type TemplateKind = Static<typeof TemplateKindSchema>;

/**
 * Declarative age-appropriate UI profiles for the unified 5-zone workbench.
 */
export const UiProfileIdSchema = Type.Union([
  Type.Literal("explorer"),
  Type.Literal("workshop"),
  Type.Literal("sek2"),
]);
export type UiProfileId = Static<typeof UiProfileIdSchema>;

/**
 * Pedagogical execution and assistance presets.
 */
export const PedagogicalPresetSchema = Type.Union([
  Type.Literal("practice"),
  Type.Literal("abitur_training"),
  Type.Literal("exam"),
]);
export type PedagogicalPreset = Static<typeof PedagogicalPresetSchema>;

/**
 * Built-in visual themes including high-contrast accessibility variants.
 */
export const ThemeIdSchema = Type.Union([
  Type.Literal("light"),
  Type.Literal("dark"),
  Type.Literal("hc-light"),
  Type.Literal("hc-dark"),
]);
export type ThemeId = Static<typeof ThemeIdSchema>;

/**
 * Lowercase 64-character hex SHA-256 digest used for content-addressed storage.
 */
export const SHA256_HEX_PATTERN = "^[0-9a-f]{64}$" as const;
export const Sha256HexSchema = Type.String({
  pattern: SHA256_HEX_PATTERN,
  minLength: 64,
  maxLength: 64,
});
export type Sha256Hex = Static<typeof Sha256HexSchema>;

/**
 * Lowercase 40-character hex Git SHA-1 object ID.
 */
export const GIT_OID_HEX_PATTERN = "^[0-9a-f]{40}$" as const;
export const GitOidHexSchema = Type.String({
  pattern: GIT_OID_HEX_PATTERN,
  minLength: 40,
  maxLength: 40,
});
export type GitOidHex = Static<typeof GitOidHexSchema>;

/**
 * Strict UTC ISO-8601 timestamp string (e.g. `2026-12-12T00:00:00Z` or with fractional seconds).
 */
export const ISO_UTC_TIMESTAMP_PATTERN =
  "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?Z$" as const;
export const IsoUtcTimestampSchema = Type.String({
  pattern: ISO_UTC_TIMESTAMP_PATTERN,
});
export type IsoUtcTimestamp = Static<typeof IsoUtcTimestampSchema>;

/**
 * Public identifier for a filed bug report (e.g. `BR-2026-0042`).
 */
export const BugPublicIdSchema = Type.String({
  pattern: BUG_PUBLIC_ID_PATTERN,
});
export type BugPublicId = Static<typeof BugPublicIdSchema>;

/**
 * Standardized JSON error envelope returned by all HTTP endpoints.
 */
export const ApiErrorSchema = Type.Object({
  code: Type.String({ minLength: 1 }),
  message: Type.String({ minLength: 1 }),
  details: Type.Optional(Type.Unknown()),
  requestId: Type.Optional(Type.String({ minLength: 1 })),
});
export type ApiError = Static<typeof ApiErrorSchema>;

/**
 * Structural prompt-injection framing wrapper for untrusted student or external payloads.
 */
export function UntrustedSchema<T extends TSchema>(inner: T) {
  return Type.Object(
    {
      untrusted: inner,
    },
    { additionalProperties: false },
  );
}

export interface Untrusted<T> {
  readonly untrusted: T;
}
