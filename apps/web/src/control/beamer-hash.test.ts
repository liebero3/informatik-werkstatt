import { describe, expect, it } from "vitest";
import { buildBeamerUrl, parseBeamerFragment } from "./beamer-hash.js";

describe("beamer-hash", () => {
  const validToken = "oideb_0123456789abcdef_roompair";
  const validTopic = "beamer:sess-abc-123";

  it("builds a /beamer URL with credentials ONLY in the fragment and NEVER in query params", () => {
    const built = buildBeamerUrl(validToken, validTopic, "https://ide.school.example");
    const url = new URL(built);

    expect(url.pathname).toBe("/beamer");
    expect(url.search).toBe("");
    expect(url.searchParams.toString()).toBe("");
    expect(url.hash).toContain("token=");
    expect(url.hash).toContain("topic=");

    const parsed = parseBeamerFragment(url.hash);
    expect(parsed).toEqual({
      token: validToken,
      topic: validTopic,
    });
  });

  it("supports relative URLs when origin is omitted", () => {
    const built = buildBeamerUrl(validToken, validTopic);
    expect(built.startsWith("/beamer#")).toBe(true);
    expect(built.includes("?")).toBe(false);

    const hashIndex = built.indexOf("#");
    expect(parseBeamerFragment(built.slice(hashIndex))).toEqual({
      token: validToken,
      topic: validTopic,
    });
  });

  it("fails closed on missing, empty, or malformed fragments", () => {
    expect(parseBeamerFragment("")).toBeNull();
    expect(parseBeamerFragment("#")).toBeNull();
    expect(parseBeamerFragment(`#token=${validToken}`)).toBeNull();
    expect(parseBeamerFragment(`#topic=${validTopic}`)).toBeNull();
    expect(parseBeamerFragment("#token=short&topic=beamer:abc")).toBeNull();
    expect(parseBeamerFragment("#token=oides_0123456789abcdef&topic=beamer:abc")).toBeNull();
    expect(parseBeamerFragment("#token=oidea2_0123456789abcdef&topic=beamer:abc")).toBeNull();
    expect(parseBeamerFragment(`#token=${validToken}&topic=course:1`)).toBeNull();
    expect(parseBeamerFragment(`#token=${validToken}&topic=beamer:${validToken}`)).toBeNull();
  });

  it("rejects invalid inputs in buildBeamerUrl", () => {
    expect(() => buildBeamerUrl("oides_not_a_beamer_token", validTopic)).toThrow();
    expect(() => buildBeamerUrl(validToken, "course:42")).toThrow();
    expect(() => buildBeamerUrl(validToken, `beamer:${validToken}`)).toThrow();
  });
});
