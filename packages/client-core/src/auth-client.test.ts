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

/** Stands for a request that finds the session of this page ended. */
const refuse = async () => new Response(null, { status: 401 });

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

    const result = await client.signIn(
      client.redeemOneTimeCode("onetime_code_abcdefghijklmnop", "embed"),
    );

    expect(result).toBe("signed_in");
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

  it("keeps showing the account on 401 from fetchMe, but wipes unconditionally on logout", async () => {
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
    // Text that is open here may still be waiting to be saved.
    expect(client.getState()).toMatchObject({ principal: SAMPLE_PRINCIPAL, sessionEnd: "expired" });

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

    it("asks only once for the token when several requests are refused at the same time", async () => {
      const { session, fetchSession } = makeBrowser();
      const fetchMock = vi.fn<FetchLike>(fetchSession);
      const client = new AuthClient({ fetch: fetchMock });
      await client.fetchMe();
      session.csrfToken = "second";
      const save = async () => {
        const isCurrent = client.buildAuthHeaders()["X-CSRF-Token"] === session.csrfToken;
        await new Promise((resolve) => setTimeout(resolve));
        return new Response(null, { status: isCurrent ? 200 : 403 });
      };
      fetchMock.mockClear();
      const responses = await Promise.all(Array.from({ length: 10 }, () => client.send(save)));
      expect(responses.map(({ status }) => status)).toEqual(Array(10).fill(200));
      // Once more for those that were refused while the first answer was on its way.
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
      expect(client.getState().csrfToken).toBe("second");
    });

    it("sends a refused request again once, and only if a newer token exists", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      const sent: Array<string | undefined> = [];
      let isPermitted = true;
      const save = () =>
        client.send(async () => {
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
      expect(client.getState()).toMatchObject({
        csrfToken: "second",
        principal: { userId: "usr_42" },
      });
    });

    it("notices that nobody is signed in any more when it asks for the newer token", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      session.isOpen = false;
      const response = await client.send(async () => new Response(null, { status: 403 }));
      expect(response.status).toBe(403);
      expect(client.getState().sessionEnd).toBe("expired");
    });

    it("does not repeat a refused request under another account that signed in meanwhile", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const send = vi.fn(() => answered.then(() => new Response(null, { status: 403 })));
      const late = client.send(send);
      // Another request learns the new token first, then somebody else takes over the browser.
      session.csrfToken = "second";
      expect(await client.signIn(null)).toBe("signed_in");
      client.reportOtherAccount();
      answer();
      await late;
      expect(send).toHaveBeenCalledOnce();
    });

    it("notices another account and sends nothing until the first one is back", async () => {
      const { session, client } = makeBrowser();
      await client.fetchMe();
      const send = vi.fn(async () => new Response(null, { status: 200 }));

      Object.assign(session, { userId: "usr_43", csrfToken: "second" });
      await client.send(async () => new Response(null, { status: 403 }));
      expect(client.getState()).toMatchObject({
        sessionEnd: "other_account",
        principal: { userId: "usr_42" },
      });
      expect((await client.send(send)).status).toBe(401);
      expect(await client.signIn(null)).toBe("other_account");
      expect(client.getState().sessionEnd).toBe("other_account");
      expect(send).not.toHaveBeenCalled();

      Object.assign(session, { userId: "usr_42", csrfToken: "third" });
      expect(await client.signIn(null)).toBe("signed_in");
      expect(client.getState()).toMatchObject({ sessionEnd: null, csrfToken: "third" });
      expect((await client.send(send)).status).toBe(200);
    });

    it("sends nothing either after the session has expired, and a late answer hides no other account", async () => {
      const { client } = makeBrowser();
      await client.fetchMe();
      const send = vi.fn(async () => new Response(null, { status: 200 }));
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const late = client.send(() => answered.then(refuse));
      await client.send(refuse);
      expect(client.getState().sessionEnd).toBe("expired");
      expect((await client.send(send)).status).toBe(401);
      expect(send).not.toHaveBeenCalled();

      client.reportOtherAccount();
      answer();
      await late;
      expect(client.getState().sessionEnd).toBe("other_account");
      // The cookie still belongs to this account after all.
      expect(await client.signIn(null)).toBe("signed_in");
      expect(client.getState().sessionEnd).toBeNull();
    });

    /** Like `makeBrowser`, but every answer about the session waits for `answer(index)`. */
    const makeSlowBrowser = async () => {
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
      await client.fetchMe();
      isSlow = true;
      const answer = async (index: number) => {
        await vi.waitFor(() => expect(answers.length).toBeGreaterThan(index));
        answers[index]!();
        await new Promise((resolve) => setTimeout(resolve));
      };
      return { session, client, answer };
    };

    it("only the latest answer about the cookie counts, and all who asked get it", async () => {
      const { session, client, answer } = await makeSlowBrowser();
      client.reportOtherAccount();
      // The first question meets the own account, but another one signs in before the answer.
      const first = client.signIn(null);
      session.userId = "usr_43";
      const second = client.signIn(null);
      await answer(0);
      expect(client.getState().sessionEnd).toBe("other_account");
      await answer(1);
      expect(await Promise.all([first, second])).toEqual(["other_account", "other_account"]);
    });

    it("never takes the own account for another one when two tabs ask at the same time", async () => {
      const { client, answer } = await makeSlowBrowser();
      await client.endOwnSession();
      const login = client.signIn(null);
      // The other tab was faster and says that the same account is signed in.
      const echo = client.signIn(null);
      await answer(0);
      await answer(1);
      expect(await Promise.all([login, echo])).toEqual(["signed_in", "signed_in"]);
      expect(client.getState().sessionEnd).toBeNull();
    });

    it("does not come back when somebody signed out here in the meantime", async () => {
      const { client, answer } = await makeSlowBrowser();
      client.reportOtherAccount();
      const late = client.signIn(null);
      await client.endOwnSession();
      await answer(0);
      await answer(1);
      expect(await late).toBe("superseded");
      expect(client.getState().sessionEnd).toBe("expired");

      const again = client.signIn(null);
      await client.followLogout();
      await answer(2);
      await answer(3);
      expect(await again).toBe("superseded");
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
    expect(new AuthClient({ fetch: fetchMock }).handOffSession()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const client = new AuthClient({
      fetch: fetchMock,
      initialAccessToken: "oides_token_1234567890",
    });
    const code = client.handOffSession();
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(client.handOffSession()).not.toBe(code);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/v2/auth/handoff");
    expect(init).toMatchObject({ method: "POST", keepalive: true });
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer oides_token_1234567890");
    expect(JSON.parse(String(init?.body))).toEqual({ exchangeToken: code });

    // A code that the server never hears of would only end in an error on the next page.
    const own = new AuthClient({
      fetch: fetchMock,
      initialAccessToken: "oides_token_1234567890",
      initialPrincipal: SAMPLE_PRINCIPAL,
    });
    await own.endOwnSession();
    fetchMock.mockClear();
    expect(own.handOffSession()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes a refused beamer token for what it is", async () => {
    const client = new AuthClient({
      initialAccessToken: "oides_token_1234567890",
      initialPrincipal: SAMPLE_PRINCIPAL,
    });
    const refuseWith = (code: string) => () =>
      client.send(async () => Response.json({ code }, { status: 401 }));
    const response = await refuseWith("invalid_beamer_token")();
    expect(await response.json()).toEqual({ code: "invalid_beamer_token" });
    expect(client.getState().sessionEnd).toBeNull();
    await refuseWith("unauthorized")();
    expect(client.getState().sessionEnd).toBe("expired");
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
      const exchanged = client.signIn(client.redeemOneTimeCode("code_1234567890123456"));
      await vi.runAllTimersAsync();
      await exchanged;
      expect(client.getState().status).toBe("authenticated");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("when the session has ended", () => {
    const loginOf = async (userId: string): Promise<TokenExchangeResponse> => ({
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
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const send = vi.fn(async () => new Response(null, { status: 200 }));
      send.mockImplementationOnce(() => answered.then(refuse));
      const late = client.send(send);
      await client.send(refuse);
      expect(client.getState()).toMatchObject({
        status: "authenticated",
        sessionEnd: "expired",
      });

      // Nobody uses the session of the other account, so it must not stay open.
      expect(await client.signIn(loginOf("usr_43"))).toBe("other_account");
      expect(client.getPrincipal()?.userId).toBe("usr_42");
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("/api/v2/auth/logout");
      expect(init?.credentials).toBe("omit");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer oides_new_token_of_usr_43",
      );

      expect(await client.signIn(loginOf("usr_42"))).toBe("signed_in");
      expect(client.getState().sessionEnd).toBeNull();
      expect(client.getAccessToken()).toBe("oides_new_token_of_usr_42");
      // A late answer to the old session.
      answer();
      expect((await late).status).toBe(200);
      expect(send).toHaveBeenCalledTimes(2);
      expect(client.getState().sessionEnd).toBeNull();
    });

    it("lets another account in only if the person agrees", async () => {
      const client = new AuthClient({
        fetch: async () => new Response(null, { status: 204 }),
        initialAccessToken: "oides_ended_token_123456",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });
      const mayReplace = vi.fn(() => true);
      expect(await client.signIn(loginOf("usr_42"), mayReplace)).toBe("signed_in");
      expect(mayReplace).not.toHaveBeenCalled();
      expect(await client.signIn(loginOf("usr_43"), mayReplace)).toBe("signed_in");
      expect(mayReplace).toHaveBeenCalledWith("usr_43");
      expect(client.getAccessToken()).toBe("oides_new_token_of_usr_43");
    });

    it.each([
      { page: "a guest's page", initialPrincipal: undefined },
      { page: "the page of the account", initialPrincipal: SAMPLE_PRINCIPAL },
    ])("signs nobody in on $page that was emptied meanwhile", async ({ initialPrincipal }) => {
      const revoked: (string | null)[] = [];
      let hasRevoked = () => {};
      const isTold = new Promise<void>((resolve) => (hasRevoked = resolve));
      const client = new AuthClient({
        fetch: async (_url, init) => {
          revoked.push(new Headers(init?.headers).get("Authorization"));
          await isTold;
          return new Response(null, { status: 204 });
        },
        ...(initialPrincipal !== undefined
          ? { initialPrincipal, initialAccessToken: "oides_own_token_1234567" }
          : {}),
      });
      const states: AuthState[] = [];
      client.onAuthChange((state) => states.push(state));
      let arrive = () => {};
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const early = client.signIn(arrived.then(() => loginOf("usr_42")));

      // The session arrives while the last requests are still being sent.
      let finish = () => {};
      const wiped = client.followLogout(new Promise<void>((resolve) => (finish = resolve)));
      const late = client.signIn(loginOf("usr_42"));
      hasRevoked();
      expect(await late).toBe("superseded");
      finish();
      await wiped;
      arrive();
      expect(await early).toBe("superseded");
      expect(client.getState()).toMatchObject({ status: "anonymous", hasBearerToken: false });
      expect(states.map(({ status }) => status)).toEqual(["anonymous"]);
      expect(
        revoked.filter((token) => token === "Bearer oides_new_token_of_usr_42"),
      ).toHaveLength(2);
      // Whoever comes next can sign in.
      expect(await client.signIn(loginOf("usr_43"))).toBe("signed_in");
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
      vi.restoreAllMocks();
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

      await client.send(refuse);
      fetchMock
        .mockRejectedValueOnce(new TypeError("network down"))
        .mockResolvedValueOnce(Response.json(me));
      const again = client.signIn(null).catch(() => null);
      await vi.runAllTimersAsync();
      expect(await again).toBe("signed_in");

      fetchMock.mockRejectedValue(new TypeError("network down"));
      const code = client.redeemOneTimeCode("code_1234567890123456").catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(isConnectionError(await code)).toBe(true);
      const cookie = client.signIn(null).catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(isConnectionError(await cookie)).toBe(true);
      // Nothing is known about the account, so it stays.
      expect(client.getState().status).toBe("authenticated");
    });

    it("gives up a code exchange that is never answered", async () => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
        return controller.signal;
      });
      const fetchMock = vi.fn<FetchLike>(
        (_url, init) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          ),
      );
      const client = new AuthClient({ fetch: fetchMock });
      let failure: unknown = null;
      void client
        .signIn(client.redeemOneTimeCode("code_1234567890123456"))
        .catch((err: unknown) => (failure = err));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(failure).not.toBeNull();
      expect(isConnectionError(failure)).toBe(true);
    });

    it("tells a refused code from a lost connection", async () => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn<FetchLike>(async () => new Response(null, { status: 401 }))
        // The server took the code, only the answer got lost.
        .mockRejectedValueOnce(new TypeError("network down"));
      const client = new AuthClient({ fetch: fetchMock });
      const code = client
        .signIn(client.redeemOneTimeCode("code_1234567890123456"))
        .catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(isConnectionError(await code)).toBe(false);
      expect(client.getState().status).toBe("anonymous");
    });
  });

  it("throws AuthClientError on failed code exchange", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 400 }));
    const client = new AuthClient({ fetch: fetchMock });

    await expect(
      client.signIn(client.redeemOneTimeCode("bad_code_1234567890")),
    ).rejects.toBeInstanceOf(AuthClientError);
  });

  describe("refreshMe()", () => {
    it("updates examLockAttemptId on exam entry and clears it after submission, notifying subscribers", async () => {
      let currentPrincipal: Principal = { ...SAMPLE_PRINCIPAL };
      const fetchMock = vi.fn<FetchLike>(async () =>
        Response.json({
          principal: currentPrincipal,
          protocolVersion: 1,
          serverTime: "2026-12-29T10:00:00.000Z",
          csrfToken: "csrf_1",
        } satisfies AuthMeResponse),
      );

      const client = new AuthClient({
        fetch: fetchMock,
        initialAccessToken: "oides_exam_bearer_token_1234",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });

      const observedLocks: Array<string | undefined> = [];
      client.onAuthChange((state) => {
        observedLocks.push(state.principal?.examLockAttemptId);
      });

      // Server locks session on exam entry.
      currentPrincipal = { ...SAMPLE_PRINCIPAL, examLockAttemptId: "99" };

      // Regular fetchMe() keeps existing principal untouched, while refreshMe() applies the update.
      await client.fetchMe();
      expect(client.getPrincipal()?.examLockAttemptId).toBeUndefined();

      const afterEnter = await client.refreshMe();
      expect(afterEnter?.principal.examLockAttemptId).toBe("99");
      expect(client.getPrincipal()?.examLockAttemptId).toBe("99");

      // Server clears examLockAttemptId on exam submission.
      currentPrincipal = { ...SAMPLE_PRINCIPAL };
      const afterSubmit = await client.refreshMe();
      expect(afterSubmit?.principal.examLockAttemptId).toBeUndefined();
      expect(client.getPrincipal()?.examLockAttemptId).toBeUndefined();

      expect(observedLocks).toEqual(["99", undefined]);
    });

    it("ignores an in-flight refreshMe response if logout occurs meanwhile or another userId answers", async () => {
      let releaseRefresh = () => {};
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let serverUserId = SAMPLE_PRINCIPAL.userId;

      const fetchMock = vi.fn<FetchLike>(async (url) => {
        if (String(url).endsWith("/auth/logout")) {
          return new Response(null, { status: 204 });
        }
        await refreshGate;
        return Response.json({
          principal: {
            ...SAMPLE_PRINCIPAL,
            userId: serverUserId,
            examLockAttemptId: "77",
          },
          protocolVersion: 1,
          serverTime: "2026-12-29T10:00:00.000Z",
        } satisfies AuthMeResponse);
      });

      const client = new AuthClient({
        fetch: fetchMock,
        initialAccessToken: "oides_exam_bearer_token_5678",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });

      const inFlight = client.refreshMe();
      await client.logout();
      releaseRefresh();

      expect(await inFlight).toBeNull();
      expect(client.getState().status).toBe("anonymous");
      expect(client.getPrincipal()).toBeNull();

      // Different userId in /auth/me must never overwrite the signed-in principal.
      const otherClient = new AuthClient({
        fetch: async () =>
          Response.json({
            principal: {
              ...SAMPLE_PRINCIPAL,
              userId: "usr_999",
              examLockAttemptId: "88",
            },
            protocolVersion: 1,
            serverTime: "2026-12-29T10:00:00.000Z",
          } satisfies AuthMeResponse),
        initialAccessToken: "oides_exam_bearer_token_9012",
        initialPrincipal: SAMPLE_PRINCIPAL,
      });
      serverUserId = "usr_999";
      expect(await otherClient.refreshMe()).toBeNull();
      expect(otherClient.getPrincipal()?.userId).toBe(SAMPLE_PRINCIPAL.userId);
      expect(otherClient.getPrincipal()?.examLockAttemptId).toBeUndefined();
    });
  });
});
