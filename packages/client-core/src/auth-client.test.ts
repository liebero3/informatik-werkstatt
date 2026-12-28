import { describe, expect, it, vi } from "vitest";
import type { AuthMeResponse, Principal, TokenExchangeResponse } from "@oide/contracts";
import { AuthClient, AuthClientError, type AuthState } from "./auth-client.js";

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
      return { session, client: new AuthClient({ fetch: fetchSession }) };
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

  it("throws AuthClientError on failed code exchange", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 400 }));
    const client = new AuthClient({ fetch: fetchMock });

    await expect(client.exchangeOneTimeCode("bad_code_1234567890")).rejects.toBeInstanceOf(
      AuthClientError,
    );
  });
});
