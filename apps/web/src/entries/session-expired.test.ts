import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_ID, listenToOtherTabs, tellOtherTabs } from "../account-tabs.js";
import { buildSchoolLoginLink, readLoginWindow } from "./session-expired.js";

const at = (address: string) => new URL(address, "https://ide.example.org");
const readReturn = (href: string) => at(href).searchParams.get("redirectTo")!;

describe("school login in a window of its own", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens one only while the page holds something that would get lost", () => {
    const returnTo = "/app/werkstatt/python";
    const plain = buildSchoolLoginLink({ returnTo, sharedDevice: false, keepsPageOpen: false, asksWho: false });
    expect(plain).not.toHaveProperty("target");
    expect(readReturn(plain.href)).toBe(returnTo);

    const apart = buildSchoolLoginLink({ returnTo, sharedDevice: true, keepsPageOpen: true, asksWho: true });
    expect(apart).toMatchObject({ target: "_blank", rel: "opener" });
    expect(at(apart.href).searchParams.get("sharedDevice")).toBe("true");
    expect(at(plain.href).searchParams.has("prompt")).toBe(false);
    expect(at(apart.href).searchParams.get("prompt")).toBe("login");
    expect(readLoginWindow(at(readReturn(apart.href)))).toEqual({
      pageId: PAGE_ID,
      code: null,
      fragment: "",
    });
  });

  it("finds the one-time code and errors that a login leaves behind", () => {
    const next = encodeURIComponent("/app/login-window?for=page-1");
    expect(readLoginWindow(at(`/app/dock-handoff#code=c1&next=${next}`))).toMatchObject({
      pageId: "page-1",
      code: "c1",
    });
    expect(
      readLoginWindow(at("/app/login-window?for=page-1#login_error=cancelled")),
    ).toMatchObject({ pageId: "page-1", code: null, fragment: "#login_error=cancelled" });
  });

  it("stays in this window where the browser refuses to connect the tabs", () => {
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        constructor() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        }
      },
    );
    const returnTo = "/app/werkstatt/python";
    const link = buildSchoolLoginLink({
      returnTo,
      sharedDevice: false,
      keepsPageOpen: true,
      asksWho: false,
    });
    expect(link).not.toHaveProperty("target");
    expect(readReturn(link.href)).toBe(returnTo);
    expect(() => tellOtherTabs({ kind: "signed-out", isWipe: true })).not.toThrow();
    expect(() => listenToOtherTabs(() => {})()).not.toThrow();
  });

  it("leaves ordinary pages alone", () => {
    for (const address of [
      "/app",
      "/app/werkstatt/java",
      "/app/dock-handoff#code=c1&next=/app",
      "/app/dock-handoff#code=c1&next=https://evil.example/app/login-window",
    ]) {
      expect(readLoginWindow(at(address))).toBeNull();
    }
  });
});
