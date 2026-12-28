import { describe, expect, it } from "vitest";
import { buildSchoolLoginHref, describeLoginError } from "./school-login.js";

describe("school login link", () => {
  it("names the way back and asks to stay signed in only on personal devices", () => {
    const returnTo = "/app/workspace/7?collab=help";
    const read = (href: string) => {
      const url = new URL(href, "https://ide.example.org");
      expect(url.pathname).toBe("/api/v2/auth/oidc/login");
      return Object.fromEntries(url.searchParams);
    };
    expect(read(buildSchoolLoginHref({ returnTo, sharedDevice: false }))).toEqual({
      redirectTo: returnTo,
    });
    expect(read(buildSchoolLoginHref({ returnTo, sharedDevice: true }))).toEqual({
      redirectTo: returnTo,
      sharedDevice: "true",
    });
    expect(
      read(buildSchoolLoginHref({ returnTo, sharedDevice: false, inNativeApp: true })),
    ).toEqual({ redirectTo: returnTo, mode: "bearer" });
  });

  it("explains failed logins without showing anything from the address", () => {
    expect(describeLoginError("")).toBeNull();
    expect(describeLoginError("#code=abc")).toBeNull();
    expect(describeLoginError("#login_error=cancelled")).toContain("abgebrochen");
    expect(describeLoginError("#login_error=<b>x</b>")).toBe(
      describeLoginError("#login_error=failed"),
    );
  });
});
