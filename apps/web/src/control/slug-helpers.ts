import { CANONICAL_SLUG_PATTERN } from "@oide/contracts";

const CANONICAL_SLUG_RE = new RegExp(CANONICAL_SLUG_PATTERN);

/**
 * Sanitizes a single canonical slug segment to lowercase `[a-z0-9-]`, max 63 chars.
 */
export function sanitizeSlugSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 63).replace(/-+$/, "");
}

/**
 * Sanitizes a slash-separated canonical slug segment-by-segment while preserving `/`.
 */
export function sanitizeCanonicalSlug(raw: string): string {
  return raw
    .split("/")
    .map((segment) => sanitizeSlugSegment(segment))
    .filter((segment) => segment.length > 0)
    .join("/");
}

/**
 * Builds a valid 2+ segment canonical course slug matching `CANONICAL_SLUG_PATTERN`
 * (e.g. `2026-27/ef-inf-1`).
 */
export function buildCourseCanonicalSlug(
  schoolYear: string,
  title: string,
  manualSlug?: string,
): string {
  const yearSeg = sanitizeSlugSegment(schoolYear) || "2026-27";
  const titleSeg = sanitizeSlugSegment(title) || "kurs";

  if (manualSlug !== undefined && manualSlug.trim().length > 0) {
    const sanitized = sanitizeCanonicalSlug(manualSlug);
    if (CANONICAL_SLUG_RE.test(sanitized)) {
      return sanitized;
    }
    const single = sanitizeSlugSegment(manualSlug);
    if (single.length > 0) {
      return `${yearSeg}/${single}`;
    }
  }

  return `${yearSeg}/${titleSeg}`;
}

/**
 * Builds a valid 2+ segment canonical assignment slug matching `CANONICAL_SLUG_PATTERN`
 * (e.g. `ef-inf-1/vorzeichen-pruefen`).
 */
export function buildAssignmentCanonicalSlug(
  courseSlug: string,
  title: string,
  manualSlug?: string,
): string {
  const courseSegments = courseSlug
    .split("/")
    .map((s) => sanitizeSlugSegment(s))
    .filter((s) => s.length > 0);
  const courseTail = courseSegments[courseSegments.length - 1] ?? "kurs";
  const titleSeg = sanitizeSlugSegment(title) || "aufgabe";

  if (manualSlug !== undefined && manualSlug.trim().length > 0) {
    const sanitized = sanitizeCanonicalSlug(manualSlug);
    if (CANONICAL_SLUG_RE.test(sanitized)) {
      return sanitized;
    }
    const single = sanitizeSlugSegment(manualSlug);
    if (single.length > 0) {
      return `${courseTail}/${single}`;
    }
  }

  return `${courseTail}/${titleSeg}`;
}
