import {
  CANONICAL_SLUG_PATTERN,
  type CourseRole,
  type ModuleKind,
  type SchoolRole,
} from "@oide/contracts";
import { isWorkshopModuleKind } from "./ide-router.js";

/** Limit of `title` in `POST /courses/:courseId/assignments`. */
export const MAX_ASSIGNMENT_TITLE_LENGTH = 200;

const MAX_SLUG_LENGTH = 255;
/** 60 characters plus the ellipsis added by the backend. */
const MAX_SHOWN_BAD_SLUG_LENGTH = 61;
const CANONICAL_SLUG_RE = new RegExp(CANONICAL_SLUG_PATTERN);
/** Characters that can remain after the backend normalized a slug from an LTI launch. */
const LAUNCH_SLUG_RE = /^[a-z0-9._/-]+$/;
/** Control characters and bidirectional overrides, which could disguise the visible text. */
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;

/** Values from an LTI launch that prefill the form for creating a missing assignment. */
export interface AssignmentSuggestions {
  readonly title: string;
  readonly moduleKind: ModuleKind | null;
  readonly templateSlug: string | null;
  readonly continueFromSlug: string | null;
}

export const NO_ASSIGNMENT_SUGGESTIONS: AssignmentSuggestions = {
  title: "",
  moduleKind: null,
  templateSlug: null,
  continueFromSlug: null,
};

export function isCanonicalSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG_LENGTH && CANONICAL_SLUG_RE.test(slug);
}

/** Returns the slug if it is safe to show to a teacher, or `null` for arbitrary address text. */
export function displayableSlug(slug: string): string | null {
  return slug.length <= MAX_SLUG_LENGTH && LAUNCH_SLUG_RE.test(slug) ? slug : null;
}

function toPlainLine(raw: string | null, maxLength: number): string {
  return (raw ?? "").replace(UNSAFE_TEXT_RE, " ").trim().slice(0, maxLength);
}

/** An LTI launch whose link names an assignment by something that cannot be a slug. */
export interface UnusableLink {
  readonly courseId: string;
  /** Shortened raw value from the link, only sent to teachers. Untrusted: show as text only. */
  readonly shownSlug: string | null;
}

export function parseUnusableLink(params: URLSearchParams): UnusableLink | null {
  const courseId = params.get("course") ?? "";
  if (params.get("badLink") !== "1" || !/^\d+$/.test(courseId)) {
    return null;
  }
  const shownSlug = toPlainLine(params.get("badSlug"), MAX_SHOWN_BAD_SLUG_LENGTH);
  return { courseId, shownSlug: shownSlug.length > 0 ? shownSlug : null };
}

/** Reads and validates the suggestions from the handoff fragment; anything odd is dropped. */
export function parseAssignmentSuggestions(params: URLSearchParams): AssignmentSuggestions {
  const slugParam = (key: string): string | null => {
    const value = params.get(key);
    return value !== null && isCanonicalSlug(value) ? value : null;
  };
  const kind = params.get("kind") ?? "";
  return {
    title: toPlainLine(params.get("title"), MAX_ASSIGNMENT_TITLE_LENGTH),
    moduleKind: isWorkshopModuleKind(kind) ? kind : null,
    templateSlug: slugParam("template"),
    continueFromSlug: slugParam("continueFrom"),
  };
}

/** Mirrors the backend's `canManageCourse`, which has the final say. */
export function canCreateAssignments(courseRole: CourseRole, schoolRole: SchoolRole): boolean {
  return (
    schoolRole === "school_admin" ||
    schoolRole === "system_admin" ||
    courseRole === "teacher" ||
    courseRole === "co_teacher" ||
    courseRole === "substitute"
  );
}
