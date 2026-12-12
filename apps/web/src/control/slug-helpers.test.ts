import { describe, expect, it } from "vitest";
import { CANONICAL_SLUG_PATTERN } from "@oide/contracts";
import {
  buildAssignmentCanonicalSlug,
  buildCourseCanonicalSlug,
  sanitizeCanonicalSlug,
} from "./slug-helpers.js";

const CANONICAL_RE = new RegExp(CANONICAL_SLUG_PATTERN);

describe("slug-helpers", () => {
  it("generates valid 2-segment canonical course slugs from schoolYear and title", () => {
    const slug = buildCourseCanonicalSlug("2026/27", "EF Informatik Kurs 1");
    expect(slug).toBe("2026-27/ef-informatik-kurs-1");
    expect(CANONICAL_RE.test(slug)).toBe(true);
  });

  it("generates valid 2-segment canonical assignment slugs from course slug tail and title", () => {
    const slug = buildAssignmentCanonicalSlug("2026-27/ef-inf-1", "Vorzeichen prüfen");
    expect(slug).toBe("ef-inf-1/vorzeichen-pruefen");
    expect(CANONICAL_RE.test(slug)).toBe(true);
  });

  it("preserves slash separators when sanitizing manual multi-segment slugs", () => {
    expect(sanitizeCanonicalSlug("  2026-27 / EF Inf 1  ")).toBe("2026-27/ef-inf-1");
    expect(buildCourseCanonicalSlug("2026/27", "Ignored", "2026-27/ef-inf-1")).toBe(
      "2026-27/ef-inf-1",
    );
    expect(buildCourseCanonicalSlug("2026/27", "Ignored", "ef-inf-1")).toBe(
      "2026-27/ef-inf-1",
    );
    expect(
      buildAssignmentCanonicalSlug("2026-27/ef-inf-1", "Ignored", "q1/uebung-1"),
    ).toBe("q1/uebung-1");
    expect(
      buildAssignmentCanonicalSlug("2026-27/ef-inf-1", "Ignored", "vorzeichen-pruefen"),
    ).toBe("ef-inf-1/vorzeichen-pruefen");
  });
});
