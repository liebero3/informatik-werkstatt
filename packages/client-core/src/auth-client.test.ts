import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthMeResponse, Principal, TokenExchangeResponse } from "@oide/contracts";
import {
  AuthClient,
  AuthClientError,
  isConnectionError,
  type AuthState,
  type FetchLike,
} from "./auth-client.js";

const SAMPLE_PRINCIPAL: Principal = {
  userId: "usr_42",
  schoolId: "sch_luisen",
  username: "m.muster",
  displayName: "Max Mustermann",
  schoolRole: "student",
  authMethod: "qr_card",
  sharedDevice: true,
  deviceKind: "embed",
  sessionScope: { kind: "full" },
};

describe("AuthClient", () => {
  it("exchanges a one-time code for an in-RAM Bearer token with credentials='omit' and notifies subscribers", async () => {
    const exchangeResponse: TokenExchangeResponse = {
      accessToken: "oides_secret_ram_token_1234567890",
      tokenType: "Bearer",
      expiresAt: "2026-12-12T12:00:00Z",
      principal: SAMPLE_PRINCIPAL,
    };

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(exchangeResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const client = new AuthClient({
      baseUrl: "https://ide.example.test/",
      fetch: fetchMock,
    });

    const states: AuthState[] = [];
    const unsub = client.onAuthChange((state) => states.push(state));

    const result = await client.exchangeOneTimeCode(
      "onetime_code_abcdefghijklmnop",
      "embed",
    );

    expect(result.accessToken).toBe(exchangeResponse.accessToken);
    expect(client.getAccessToken()).toBe(exchangeResponse.accessToken);
    expect(client.isSharedDevice()).toBe(true);
    expect(client.getCredentialsMode()).toBe("omit");
    expect(client.buildAuthHeaders()).toEqual({
      Authorization: `Bearer ${exchangeResponse.accessToken}`,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://ide.example.test/api/v2/auth/exchange",
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
      }),
    );

    expect(states).toHaveLength(1);
    expect(states[0]?.status).toBe("authenticated");
    expect(states[0]?.hasBearerToken).toBe(true);
    expect(states[0]?.sharedDevice).toBe(true);

    unsub();
  });

  it("supports cookie-backed standalone mode with CSRF header attachment", async () => {
    const meResponse: AuthMeResponse = {
      principal: { ...SAMPLE_PRINCIPAL, sharedDevice: false, deviceKind: "web" },
      protocolVersion: 1,
      serverTime: "2026-12-12T08:00:00Z",
      csrfToken: "csrf_token_xyz",
    };

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(meResponse), { status: 200 }),
    );

    const client = new AuthClient({ fetch: fetchMock });
    const me = await client.fetchMe();

    expect(me?.principal.userId).toBe("usr_42");
    expect(client.getCredentialsMode()).toBe("include");
    expect(client.buildAuthHeaders({ includeCsrf: true })).toEqual({
      "X-CSRF-Token": "csrf_token_xyz",
    });
    expect(client.buildAuthHeaders({ includeCsrf: false })).toEqual({});
  });

  it("clears in-RAM state on 401 from fetchMe and unconditionally wipes on logout", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new Error("network down"));

    const client = new AuthClient({
      fetch: fetchMock,
      initialAccessToken: "oides_initial_token_123456",
      initialPrincipal: SAMPLE_PRINCIPAL,
    });

    const me = await client.fetchMe();
    expect(me).toBeNull();
    expect(client.getAccessToken()).toBeNull();
    expect(client.getPrincipal()).toBeNull();

    client.setAccessToken("oides_second_token_123456");
    await expect(client.logout()).rejects.toThrow("network down");
    // Even though network failed, RAM token must be cleared.
    expect(client.getAccessToken()).toBeNull();
    expect(client.getState().status).toBe("anonymous");
  });

  describe("when another tab signed in again", () => {
    /** The cookie session of the browser; every tab reads its CSRF token once. */
    const makeBrowser = () => {
      const session = { userId: "usr_42", csrfToken: "first", isOpen: true };
      const fetchSession = async (url: string | URL | Request, init?: RequestInit) => {
        if (!session.isOpen) {
          return new Response(null, { status: 401 });
        }
        if (String(url).endsWith("/auth/me")) {
          return Response.json({
            principal: { ...SAMPLE_PRINCIPAL, userId: session.userId, sharedDevice: false },
            csrfToken: session.csrfToken,
          });
        }
        if (new Headers(init?.headers).get("X-CSRF-Token") !== session.csrfToken) {
          return new Response(null, { status: 403 });
        }
        session.isOpen = false;
        return new Response(null, { status: 204 });
      };
      return { session, fetchSession, client: new AuthClient({ fetch: fetchSession }) };
    };

    it("renews the CSRF token only for the same account", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      expect(await client.renewCsrfToken("first")).toBe(false);

      session.csrfToken = "second";
      expect(await client.renewCsrfToken("first")).toBe(true);
      expect(client.getState().csrfToken).toBe("second");
      // For another request that was still refused with the first one.
      expect(await client.renewCsrfToken("first")).toBe(true);

      Object.assign(session, { userId: "usr_43", csrfToken: "third" });
      expect(await client.renewCsrfToken("second")).toBe(false);
      expect(client.getState().csrfToken).toBe("second");
      expect(client.getPrincipal()?.userId).toBe("usr_42");
    });

    it("sends a refused request again once, and only if a newer token exists", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      const sent: Array<string | undefined> = [];
      let isPermitted = true;
      const save = () =>
        client.sendWithCurrentCsrfToken(async () => {
          const token = client.buildAuthHeaders()["X-CSRF-Token"];
          sent.push(token);
          return new Response(null, {
            status: isPermitted && token === session.csrfToken ? 200 : 403,
          });
        });

      session.csrfToken = "second";
      expect((await save()).status).toBe(200);
      expect(sent.splice(0)).toEqual(["first", "second"]);

      // The account lacks the permission; the token is current.
      isPermitted = false;
      expect((await save()).status).toBe(403);
      expect(sent.splice(0)).toEqual(["second"]);

      // Never in the name of somebody else who took over the browser.
      isPermitted = true;
      Object.assign(session, { userId: "usr_43", csrfToken: "third" });
      expect((await save()).status).toBe(403);
      expect(sent).toEqual(["second"]);
    });

    it("notices another account and sends nothing until the first one is back", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      const send = vi.fn(async () => new Response(null, { status: 200 }));

      Object.assign(session, { userId: "usr_43", csrfToken: "second" });
      expect(await client.renewCsrfToken("first")).toBe(false);
      expect(client.getState()).toMatchObject({
        sessionEnd: "other_account",
        principal: { userId: "usr_42" },
      });
      expect((await client.sendWithCurrentCsrfToken(send)).status).toBe(401);
      expect(await client.signInAgain(null)).toBe(false);
      expect(client.getState().sessionEnd).toBe("other_account");
      expect(send).not.toHaveBeenCalled();

      Object.assign(session, { userId: "usr_42", csrfToken: "third" });
      expect(await client.signInAgain(null)).toBe(true);
      expect(client.getState()).toMatchObject({ sessionEnd: null, csrfToken: "third" });
      expect((await client.sendWithCurrentCsrfToken(send)).status).toBe(200);
    });

    it("sends nothing either after the session has expired, and a late answer hides no other account", async () => {
      const { client } = makeBrowser();
      await client.fetchMe();
      const send = vi.fn(async () => new Response(null, { status: 200 }));
      client.reportUnauthorized(client.getPrincipal());
      expect((await client.sendWithCurrentCsrfToken(send)).status).toBe(401);
      expect(send).not.toHaveBeenCalled();

      client.reportOtherAccount();
      client.reportUnauthorized(client.getPrincipal());
      expect(client.getState().sessionEnd).toBe("other_account");
      // The cookie still belongs to this account after all.
      expect(await client.signInAgain(null)).toBe(true);
      expect(client.getState().sessionEnd).toBeNull();
    });

    it("only the last question about the cookie counts", async () => {
      const { session, fetchSession } = makeBrowser();
      const answers: (() => void)[] = [];
      let isSlow = false;
      const client = new AuthClient({
        fetch: async (url, init) => {
          const response = await fetchSession(url, init);
          if (isSlow) {
            await new Promise<void>((resolve) => answers.push(resolve));
          }
          return response;
        },
      });
      const asked = (count: number) => vi.waitFor(() => expect(answers).toHaveLength(count));
      await client.fetchMe();
      isSlow = true;

      // Three questions meet the own account, but before the answers another one has signed in.
      const questions = [
        client.signInAgain(null),
        client.fetchMe(),
        client.renewCsrfToken(session.csrfToken),
      ];
      await asked(3);
      session.userId = "usr_43";
      client.reportOtherAccount();
      const other = client.signInAgain(null);
      await asked(4);
      for (const answer of answers.slice(0, 3)) {
        answer();
      }
      await Promise.all(questions);
      expect(client.getState().sessionEnd).toBe("other_account");

      // The other way round: the own account is back before the answer about the other one.
      session.userId = "usr_42";
      const own = client.signInAgain(null);
      await asked(5);
      answers[4]!();
      expect(await own).toBe(true);
      answers[3]!();
      expect(await other).toBe(true);
      expect(client.getState().sessionEnd).toBeNull();

      const late = client.signInAgain(null);
      await asked(6);
      await client.endOwnSession();
      answers[5]!();
      expect(await late).toBe(false);
      expect(client.getState().sessionEnd).toBe("expired");
    });

    it("does not come back when somebody signed out here in the meantime", async () => {
      const { client } = makeBrowser();
      await client.fetchMe();
      const again = client.signInAgain(null);
      client.clearSession();
      expect(await again).toBe(false);
      expect(client.getState().status).toBe("anonymous");
    });

    it("still signs the browser out", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      session.csrfToken = "second";
      await client.logout();
      expect(session.isOpen).toBe(false);
      expect(client.getState().status).toBe("anonymous");
    });
  });

  it("reports a logout that leaves the session cookie valid", async () => {
    let logoutStatus = 500;
    const client = new AuthClient({
      fetch: async (url) =>
        String(url).endsWith("/auth/me")
          ? Response.json({ principal: SAMPLE_PRINCIPAL, csrfToken: "csrf" })
          : new Response(null, { status: logoutStatus }),
    });
    await client.fetchMe();
    await expect(client.logout()).rejects.toMatchObject({ code: "logout_failed", status: 500 });
    expect(client.getState().status).toBe("anonymous");

    // The session is gone already.
    logoutStatus = 401;
    await client.fetchMe();
    await expect(client.logout()).resolves.toBeUndefined();
  });

  it("signs out the browser's cookie session, too, when the own token has ended", async () => {
    const cookie = { isOpen: true };
    const client = new AuthClient({
      initialAccessToken: "oides_ended_token_123456",
      initialPrincipal: SAMPLE_PRINCIPAL,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (headers.has("Authorization") || init?.credentials !== "include" || !cookie.isOpen) {
          return new Response(null, { status: 401 });
        }
        if (String(url).endsWith("/auth/me")) {
          return Response.json({ principal: SAMPLE_PRINCIPAL, csrfToken: "csrf" });
        }
        cookie.isOpen = headers.get("X-CSRF-Token") !== "csrf";
        return new Response(null, { status: cookie.isOpen ? 403 : 204 });
      },
    });
    await client.logout();
    expect(cookie.isOpen).toBe(false);
    expect(client.getState().status).toBe("anonymous");
  });

  it.each([
    { logout: 401, me: 500, result: "logout_failed" },
    { logout: 403, me: 401, result: "done" },
  ])("judges a logout refused with $logout by the session left ($me)", async (status) => {
    const client = new AuthClient({
      initialAccessToken: "oides_ended_token_123456",
      fetch: async (url) =>
        new Response(null, { status: String(url).endsWith("/me") ? status.me : status.logout }),
    });
    const result = await client.logout().then(() => "done", (err: AuthClientError) => err.code);
    expect(result).toBe(status.result);
  });

  it("hands over a Bearer session with a code of its own, and never a cookie session", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
    const client = new AuthClient({ fetch: fetchMock });
    expect(client.handOffSession()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    client.setAccessToken("oides_token_1234567890");
    const code = client.handOffSession();
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(client.handOffSession()).not.toBe(code);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/v2/auth/handoff");
    expect(init).toMatchObject({ method: "POST", keepalive: true });
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer oides_token_1234567890");
    expect(JSON.parse(String(init?.body))).toEqual({ exchangeToken: code });
  });

  it("tries a code again that the opening page was still registering", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(
          Response.json({
            accessToken: "oides_token_1234567890",
            tokenType: "Bearer",
            expiresAt: "2026-12-28T20:00:00.000Z",
            principal: SAMPLE_PRINCIPAL,
          }),
        );
      const client = new AuthClient({ fetch: fetchMock });
      const exchanged = client.exchangeOneTimeCode("code_1234567890123456");
      await vi.runAllTimersAsync();
      await exchanged;
      expect(client.getState().status).toBe("authenticated");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("when the session has ended", () => {
    const loginOf = (userId: string): TokenExchangeResponse => ({
      accessToken: `oides_new_token_of_${userId}`,
      tokenType: "Bearer",
      expiresAt: "2026-12-28T20:00:00.000Z",
      principal: { ...SAMPLE_PRINCIPAL, userId },
    });

    it("keeps the account and takes back only the same one", async () => {
      const fetchMock = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
      const client = new AuthClient({
        fetch: fetchMock,
        initialAccessToken: "oides_ended_token_123456",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });
      client.reportUnauthorized(client.getPrincipal());
      expect(client.getState()).toMatchObject({
        status: "authenticated",
        sessionEnd: "expired",
      });

      // Nobody uses the session of the other account, so it must not stay open.
      expect(await client.signInAgain(loginOf("usr_43"))).toBe(false);
      expect(client.getPrincipal()?.userId).toBe("usr_42");
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("/api/v2/auth/logout");
      expect(init?.credentials).toBe("omit");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer oides_new_token_of_usr_43",
      );

      const sentBefore = client.getPrincipal();
      expect(await client.signInAgain(loginOf("usr_42"))).toBe(true);
      expect(client.getState().sessionEnd).toBeNull();
      expect(client.getAccessToken()).toBe("oides_new_token_of_usr_42");
      // A late answer to the old session.
      client.reportUnauthorized(sentBefore);
      expect(client.getState().sessionEnd).toBeNull();
    });

    it("ends its own session without touching the cookie", async () => {
      const fetchMock = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
      const client = new AuthClient({
        fetch: fetchMock,
        initialAccessToken: "oides_own_token_1234567",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });
      await client.endOwnSession();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "POST", credentials: "omit" });
      expect(client.getState()).toMatchObject({ status: "authenticated", sessionEnd: "expired" });

      await client.followLogout();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: "POST", credentials: "omit" });
      expect(client.getState().status).toBe("anonymous");
    });

    it("says so if the session may still be open after following a logout", async () => {
      const client = new AuthClient({
        fetch: async () => new Response(null, { status: 500 }),
        initialAccessToken: "oides_own_token_1234567",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });
      await expect(client.followLogout()).rejects.toThrow(AuthClientError);
      expect(client.getState().status).toBe("anonymous");
    });
  });

  describe("during an outage", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("asks again before it gives up", async () => {
      vi.useFakeTimers();
      const me = { principal: SAMPLE_PRINCIPAL, protocolVersion: 1, serverTime: "" };
      const fetchMock = vi
        .fn<FetchLike>()
        .mockRejectedValueOnce(new TypeError("network down"))
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(Response.json(me));
      const client = new AuthClient({ fetch: fetchMock });
      const asked = client.fetchMe();
      await vi.runAllTimersAsync();
      expect((await asked)?.principal.userId).toBe("usr_42");

      client.reportUnauthorized(client.getPrincipal());
      fetchMock
        .mockRejectedValueOnce(new TypeError("network down"))
        .mockResolvedValueOnce(Response.json(me));
      const again = client.signInAgain(null).catch(() => false);
      await vi.runAllTimersAsync();
      expect(await again).toBe(true);

      fetchMock.mockRejectedValue(new TypeError("network down"));
      const code = client.redeemOneTimeCode("code_1234567890123456").catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(isConnectionError(await code)).toBe(true);
      // Nothing is known about the account, so it stays.
      expect(client.getState().status).toBe("authenticated");
    });

    it("tells a refused code from a lost connection", async () => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn<FetchLike>(async () => new Response(null, { status: 401 }))
        // The server took the code, only the answer got lost.
        .mockRejectedValueOnce(new TypeError("network down"));
      const client = new AuthClient({ fetch: fetchMock });
      const code = client.exchangeOneTimeCode("code_1234567890123456").catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(isConnectionError(await code)).toBe(false);
      expect(client.getState().status).toBe("anonymous");
    });
  });

  it("throws AuthClientError on failed code exchange", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 400 }));
    const client = new AuthClient({ fetch: fetchMock });

    await expect(client.exchangeOneTimeCode("bad_code_1234567890")).rejects.toBeInstanceOf(
      AuthClientError,
    );
  });
});
