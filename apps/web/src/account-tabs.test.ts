import { describe, expect, it, vi } from "vitest";
import { AuthClient } from "@oide/client-core";
import type { Principal } from "@oide/contracts";
import { followCookieLogin, type TabMessage } from "./account-tabs.js";

const OWN: Principal = {
  userId: "7",
  schoolId: "1",
  username: "muster",
  displayName: "Frau Muster",
  schoolRole: "teacher",
  authMethod: "oidc",
  sharedDevice: false,
  deviceKind: "web",
  sessionScope: { kind: "full" },
};

describe("followCookieLogin", () => {
  const follow = async (message: TabMessage, cookieUserId = "7") => {
    const fetchMe = vi.fn(async () =>
      Response.json({ principal: { ...OWN, userId: cookieUserId }, csrfToken: "token" }),
    );
    const authClient = new AuthClient({ fetch: fetchMe, initialPrincipal: OWN });
    followCookieLogin(authClient, message);
    const { sessionEnd: atOnce } = authClient.getState();
    await new Promise((resolve) => setTimeout(resolve));
    return { asked: fetchMe.mock.calls.length, atOnce, after: authClient.getState().sessionEnd };
  };
  const finished = (fragment: string): TabMessage => ({
    kind: "login-finished",
    pageId: "other",
    code: null,
    fragment,
  });

  it("stops at once for another account and goes on if the cookie is the own one after all", async () => {
    expect(await follow({ kind: "signed-in", userId: "8" }, "8")).toEqual({
      asked: 1,
      atOnce: "other_account",
      after: "other_account",
    });
    expect(await follow({ kind: "signed-in", userId: "8" })).toMatchObject({ asked: 1, after: null });
  });

  it("asks who has signed in in a login window, unless that login failed", async () => {
    expect(await follow(finished(""), "8")).toMatchObject({ asked: 1, after: "other_account" });
    expect(await follow(finished("#login_error=cancelled"))).toMatchObject({ asked: 0, after: null });
    expect(await follow({ kind: "signed-in", userId: "7" })).toMatchObject({ asked: 0, after: null });
  });
});
