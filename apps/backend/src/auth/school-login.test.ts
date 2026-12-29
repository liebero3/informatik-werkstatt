import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT } from "jose";
import { SESSION_COOKIE_NAME } from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";

const ISSUER = "https://sso.example.org";
const HOST = "localhost";

interface Reply {
  readonly status: number;
  readonly location: string;
  /** Cookies the browser holds after this reply, by name. */
  readonly setCookies: readonly string[];
  readonly body: string;
}

/** A browser with its own cookies against a server whose sign-on server is replaced. */
async function makeSchool() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-school-login-"));
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  let nonce = "";
  let person = "teacher";
  const backend: BackendApp = createApp(
    {
      ...loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_IDE_HOST: HOST,
        OIDE_LOG_LEVEL: "silent",
        OIDE_OIDC_ISSUER: ISSUER,
        OIDE_OIDC_CLIENT_ID: "werkstatt",
      }),
    },
    {
      oidcJwks: createLocalJWKSet({ keys: [jwk] }),
      oidcTokenExchanger: async () => ({
        id_token: await new SignJWT({ nonce, preferred_username: person, groups: ["/AlleL"] })
          .setProtectedHeader({ alg: "RS256", kid: "k" })
          .setSubject(person)
          .setIssuer(ISSUER)
          .setAudience("werkstatt")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey),
      }),
    },
  );
  await backend.app.ready();

  const makeBrowser = () => {
    const jar = new Map<string, string>();
    const send = async (
      url: string,
      init: { method?: "GET" | "POST"; headers?: Record<string, string>; payload?: object } = {},
    ): Promise<Reply> => {
      const res = await backend.app.inject({
        method: init.method ?? "GET",
        url,
        headers: {
          host: HOST,
          ...(jar.size > 0
            ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") }
            : {}),
          ...init.headers,
        },
        ...(init.payload !== undefined ? { payload: init.payload } : {}),
      });
      const setCookies = [res.headers["set-cookie"] ?? []].flat();
      for (const header of setCookies) {
        const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(header) ?? [];
        if (/max-age=0/i.test(header)) {
          jar.delete(name);
        } else {
          jar.set(name, value);
        }
      }
      return {
        status: res.statusCode,
        location: String(res.headers.location ?? ""),
        setCookies,
        body: res.body,
      };
    };
    const startLogin = async (query: string): Promise<string> => {
      const res = await send(`/api/v2/auth/oidc/login?${query}`);
      expect(res.status).toBe(302);
      const authorization = new URL(res.location).searchParams;
      // On a shared device the sign-on server must not just let the previous person in again.
      expect(authorization.get("prompt")).toBe(
        /sharedDevice=true|prompt=login/.test(query) ? "login" : null,
      );
      nonce = authorization.get("nonce")!;
      return authorization.get("state")!;
    };
    const finishLogin = (state: string) =>
      send(`/api/v2/auth/oidc/callback?code=c&state=${encodeURIComponent(state)}`);
    return {
      jar,
      send,
      startLogin,
      finishLogin,
      logIn: async (query: string, username = "teacher"): Promise<Reply> => {
        const state = await startLogin(query);
        person = username;
        return finishLogin(state);
      },
      me: async () => {
        const res = await send("/api/v2/auth/me");
        return res.status === 200
          ? (JSON.parse(res.body) as {
              principal: { username: string; sharedDevice: boolean };
              csrfToken: string;
            })
          : null;
      },
    };
  };

  return {
    backend,
    makeBrowser,
    close: async () => {
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function fragmentOf(location: string): URLSearchParams {
  return new URLSearchParams(location.split("#")[1] ?? "");
}

describe("school login", () => {
  const schools: Array<{ close: () => Promise<void> }> = [];
  const open = async () => {
    const school = await makeSchool();
    schools.push(school);
    return school;
  };
  afterEach(async () => {
    for (const school of schools.splice(0)) {
      await school.close();
    }
  });

  it("returns to the page it was started from and stays signed in with a cookie", async () => {
    const browser = (await open()).makeBrowser();
    for (const target of [
      "/cockpit",
      "/app?focus=1&allow=sql",
      "/app/werkstatt/sql?focus=1",
      "/app/kurs/q1/listen",
      "/app/workspace/7?collab=help",
    ]) {
      const done = await browser.logIn(`redirectTo=${encodeURIComponent(target)}`);
      expect(done.status).toBe(303);
      expect(done.location).toBe(target);
      expect((await browser.me())?.principal).toMatchObject({
        username: "teacher",
        sharedDevice: false,
      });
    }

    const session = (await browser.logIn("redirectTo=/cockpit")).setCookies.find((header) =>
      header.startsWith(`${SESSION_COOKIE_NAME}=oides_`),
    );
    expect(session).toContain("; HttpOnly; Secure; SameSite=Lax");
    // It ends with the browser session.
    expect(session).not.toMatch(/expires|max-age/i);
    expect([...browser.jar.keys()]).toEqual([SESSION_COOKIE_NAME]);
  });

  it("keeps nothing on a shared device and ends the session that was still open there", async () => {
    const browser = (await open()).makeBrowser();
    await browser.logIn("redirectTo=/cockpit", "first");
    const firstCookie = browser.jar.get(SESSION_COOKIE_NAME)!;

    const done = await browser.logIn("redirectTo=/cockpit&sharedDevice=true", "second");
    expect(done.location).toMatch(/^\/cockpit#code=/);
    expect([...browser.jar.keys()]).toEqual([]);
    const stolen = await browser.send("/api/v2/auth/me", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${firstCookie}` },
    });
    expect(stolen.status).toBe(401);

    const payload = { exchangeToken: fragmentOf(done.location).get("code")! };
    const exchanged = await browser.send("/api/v2/auth/exchange", { method: "POST", payload });
    expect(exchanged.status).toBe(200);
    expect(exchanged.setCookies).toEqual([]);
    expect(JSON.parse(exchanged.body)).toMatchObject({
      principal: { username: "second", sharedDevice: true },
    });
    // The code works once.
    const again = await browser.send("/api/v2/auth/exchange", { method: "POST", payload });
    expect(again.status).toBe(401);
  });

  it("hands over a one-time code where no cookie can be kept", async () => {
    const school = await open();
    // The app asks for a token of its own, because it also saves while the page sleeps.
    const app = school.makeBrowser();
    const inApp = await app.logIn("redirectTo=/app/kurs/q1/listen&mode=bearer");
    expect(inApp.location).toMatch(/^\/app\/dock-handoff#code=/);
    expect(fragmentOf(inApp.location).get("next")).toBe("/app/kurs/q1/listen");
    expect(app.jar.size).toBe(0);

    // Focused home links keep their ?focus=1&allow=... query parameters across bearer handoff (#162).
    const focusedHome = await app.logIn(
      `redirectTo=${encodeURIComponent("/app?focus=1&allow=sql")}&mode=bearer`,
    );
    expect(focusedHome.location).toMatch(/^\/app\/dock-handoff#code=/);
    expect(fragmentOf(focusedHome.location).get("next")).toBe("/app?focus=1&allow=sql");
    expect(app.jar.size).toBe(0);

    // A page that needs its account back has the sign-on server ask, but still stays signed in.
    const again = school.makeBrowser();
    await again.logIn("redirectTo=/app/login-window&prompt=login");
    expect(again.jar.size).toBe(1);

    // A frame without cookies, or somebody else's login link: only the page itself is signed in.
    const state = await school.makeBrowser().startLogin("redirectTo=/cockpit");
    const other = school.makeBrowser();
    const done = await other.finishLogin(state);
    expect(done.location).toMatch(/^\/cockpit#code=/);
    expect(other.jar.size).toBe(0);
  });

  it("ends the cookie session when the app signs in with a token of its own or signs out", async () => {
    const browser = (await open()).makeBrowser();
    const signIn = async () => {
      await browser.logIn("redirectTo=/cockpit", "window");
      return browser.jar.get(SESSION_COOKIE_NAME)!;
    };
    const isValid = async (cookie: string) =>
      (await browser.send("/api/v2/auth/me", { headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } }))
        .status === 200;

    const first = await signIn();
    const done = await browser.logIn("redirectTo=/cockpit&mode=bearer", "app");
    expect(browser.jar.size).toBe(0);
    expect(await isValid(first)).toBe(false);

    const exchanged = await browser.send("/api/v2/auth/exchange", {
      method: "POST",
      payload: { exchangeToken: fragmentOf(done.location).get("code")! },
    });
    const { accessToken } = JSON.parse(exchanged.body) as { accessToken: string };
    const second = await signIn();
    const logout = await browser.send("/api/v2/auth/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(logout.status).toBe(204);
    expect(browser.jar.size).toBe(0);
    expect(await isValid(second)).toBe(false);
  });

  it("hands a Bearer session to the next page, which shares it until one of them signs out", async () => {
    const school = await open();
    const browser = school.makeBrowser();
    const done = await browser.logIn("redirectTo=/cockpit&sharedDevice=true");
    const exchange = (exchangeToken: string) =>
      browser.send("/api/v2/auth/exchange", { method: "POST", payload: { exchangeToken } });
    const first = JSON.parse((await exchange(fragmentOf(done.location).get("code")!)).body) as {
      accessToken: string;
      expiresAt: string;
    };
    const authorization = `Bearer ${first.accessToken}`;
    const handOff = (exchangeToken: string, headers: Record<string, string> = { authorization }) =>
      browser.send("/api/v2/auth/handoff", { method: "POST", headers, payload: { exchangeToken } });

    const code = "handoff-code_".padEnd(32, "x");
    expect((await handOff(code)).status).toBe(204);
    expect((await handOff(code)).status).toBe(409);
    expect((await handOff("guessable")).status).toBe(400);
    const stored = school.backend.dbManager.read((db) =>
      JSON.stringify(db.prepare("SELECT * FROM ephemeral_tokens").all()),
    );
    expect(stored).not.toContain(first.accessToken);
    expect(stored).not.toContain(code);

    expect(JSON.parse((await exchange(code)).body)).toMatchObject({
      accessToken: first.accessToken,
      expiresAt: first.expiresAt,
      principal: { username: "teacher", sharedDevice: true },
    });
    expect((await exchange(code)).status).toBe(401);

    // Signing out also ends what was not used yet.
    const unused = "unused-code_".padEnd(32, "x");
    expect((await handOff(unused)).status).toBe(204);
    await browser.send("/api/v2/auth/logout", { method: "POST", headers: { authorization } });
    expect((await exchange(unused)).status).toBe(401);
    expect((await handOff(unused)).status).toBe(401);

    // The cookie stays out of reach for scripts.
    await browser.logIn("redirectTo=/cockpit");
    const { csrfToken } = (await browser.me())!;
    expect((await handOff(unused, { "x-csrf-token": csrfToken })).status).toBe(400);
  });

  it("returns only to the IDE or the cockpit and never keeps a foreign fragment", async () => {
    const browser = (await open()).makeBrowser();
    for (const target of [
      "https://evil.example/cockpit",
      "//evil.example/app",
      "/\\evil.example",
      "/cockpit.evil.example",
      "/cockpit/../api/v2/auth/oidc/login",
      "/application",
      "/app/..//evil.example",
      "/app/..//",
      "/",
    ]) {
      const done = await browser.logIn(`redirectTo=${encodeURIComponent(target)}`);
      expect(done.location, target).toBe("/app");
    }
    const planted = await browser.logIn(
      `redirectTo=${encodeURIComponent("/app/werkstatt/java#code=foreign")}`,
    );
    expect(planted.location).toBe("/app/werkstatt/java");
    const plantedFocusedHome = await browser.logIn(
      `redirectTo=${encodeURIComponent("/app?focus=1&allow=sql#code=foreign")}`,
    );
    expect(plantedFocusedHome.location).toBe("/app?focus=1&allow=sql");
  });

  it("returns with a reason instead of raw JSON when the login fails", async () => {
    const browser = (await open()).makeBrowser();
    const state = await browser.startLogin("redirectTo=/cockpit");
    const cancelled = await browser.send(
      `/api/v2/auth/oidc/callback?error=access_denied&error_description=x&state=${state}`,
    );
    expect(cancelled.status).toBe(303);
    expect(cancelled.location).toBe("/cockpit#login_error=cancelled");

    // Used up, as after the browser's back button.
    const used = await browser.startLogin("redirectTo=/app/kurs/q1/listen");
    await browser.finishLogin(used);
    const again = await browser.finishLogin(used);
    expect(again.status).toBe(303);
    expect(again.location).toBe("/app/kurs/q1/listen#login_error=failed");
    expect(await browser.me()).not.toBeNull();

    for (const query of ["", "?code=c", "?code=c&state=unknown", "?error=temporarily_unavailable"]) {
      const failed = await browser.send(`/api/v2/auth/oidc/callback${query}`);
      expect(failed.status, query).toBe(303);
      expect(failed.location, query).toBe("/app#login_error=failed");
    }
  });
});
