import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  CanonicalSlugSchema,
  CourseRoleSchema,
  OIDE_API_PREFIX,
  OIDE_PROTOCOL_VERSION,
  SchoolRoleSchema,
  ZoneIdSchema,
} from "./index.js";

describe("@oide/contracts foundational constants and schemas", () => {
  it("exports expected API prefix and protocol version constants", () => {
    expect(OIDE_API_PREFIX).toBe("/api/v2");
    expect(OIDE_PROTOCOL_VERSION).toBe(1);
  });

  it("validates ZoneIdSchema", () => {
    for (const valid of ["ide", "control", "embed", "sandbox"]) {
      expect(Value.Check(ZoneIdSchema, valid)).toBe(true);
    }
    for (const invalid of ["", "admin", "IDE", "worker", null, 42]) {
      expect(Value.Check(ZoneIdSchema, invalid)).toBe(false);
    }
  });

  it("validates CanonicalSlugSchema (2+ slash-separated segments)", () => {
    const validSlugs = [
      "q1-db/instahub",
      "2026-27/if-q1-gk1",
      "nrw-q1/binary-search-tree",
      "ef/hello-world",
      "a/b",
      "kl6-blockly/turtle-01",
      "school123/task-42-v2",
      "q1-lds/b2-queue/warteschlange-drucker",
      "q1-lds/b2-queue/einstieg",
      "a/b/c/d",
    ];
    for (const slug of validSlugs) {
      expect(Value.Check(CanonicalSlugSchema, slug), `valid: ${slug}`).toBe(true);
    }

    const invalidSlugs = [
      "",
      "foo",
      "no-slash",
      "/a/b",
      "a/b/",
      "a//b",
      "a/-b/c",
      "a/b-/c",
      "/leading-slash",
      "trailing-slash/",
      "Upper/case",
      "nrw_q1/underscore",
      "-leading-hyphen/slug",
      "ns/trailing-hyphen-",
      "ns/space in slug",
      "123",
      null,
      123,
    ];
    for (const slug of invalidSlugs) {
      expect(Value.Check(CanonicalSlugSchema, slug), `invalid: ${String(slug)}`).toBe(false);
    }
  });

  it("validates SchoolRoleSchema", () => {
    for (const valid of ["student", "teacher", "school_admin", "system_admin"]) {
      expect(Value.Check(SchoolRoleSchema, valid)).toBe(true);
    }
    for (const invalid of ["", "admin", "tutor", "co_teacher", "guest", undefined]) {
      expect(Value.Check(SchoolRoleSchema, invalid)).toBe(false);
    }
  });

  it("validates CourseRoleSchema", () => {
    for (const valid of ["student", "tutor", "co_teacher", "teacher", "substitute"]) {
      expect(Value.Check(CourseRoleSchema, valid)).toBe(true);
    }
    for (const invalid of ["", "school_admin", "system_admin", "owner", 0]) {
      expect(Value.Check(CourseRoleSchema, invalid)).toBe(false);
    }
  });
});
