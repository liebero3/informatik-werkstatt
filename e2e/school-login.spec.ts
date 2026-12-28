import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { assertZeroBrowserStorage } from "./helpers";

/**
 * The real production server (dev auth off) with a stand-in for the school's sign-on server, which
 * is on another site as in production and also serves a page that frames the IDE like an LMS. WebKit keeps no `Secure` cookies from plain http, so there
 * the same steps cover browsers that hand over the one-time code.
 */
const COURSE = { slug: "2026-27/if-q1", title: "Informatik Q1", schoolYear: "2026/27" };
const TASKS = [
  { slug: "q1-java/felder", title: "Felder", moduleKind: "java" },
  { slug: "q1-java/listen", title: "Verkettete Listen", moduleKind: "java" },
];
const TASK_PATH = "/app/kurs/2026-27%2Fif-q1/q1-java%2Flisten";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const nonces = new Map<string, string>();
let isCancelling = false;
let issuer = "";
/** The same server under the host name of the IDE, so that a frame there gets the cookie. */
let sameSiteLms = "";

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signIdToken(nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  const input = `${base64url({ alg: "RS256", kid: "k" })}.${base64url({
    iss: issuer,
    aud: "werkstatt",
    iat: now,
    exp: now + 300,
    sub: "muster",
    nonce,
    preferred_username: "muster",
    name: "Frau Muster",
    groups: ["/Teachers"],
  })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

const signOnServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", issuer);
  if (url.pathname === "/auth") {
    const target = new URL(url.searchParams.get("redirect_uri")!);
    target.searchParams.set("state", url.searchParams.get("state")!);
    if (isCancelling) {
      target.searchParams.set("error", "access_denied");
    } else {
      const code = `c${nonces.size}`;
      nonces.set(code, url.searchParams.get("nonce")!);
      target.searchParams.set("code", code);
    }
    res.writeHead(302, { Location: target.href }).end();
    return;
  }
  if (url.pathname === "/lms") {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><iframe style="width: 1100px; height: 650px"></iframe>');
    return;
  }
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/certs") {
    res.end(
      JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256" }] }),
    );
    return;
  }
  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk.toString()));
  req.on("end", () => {
    const code = new URLSearchParams(body).get("code") ?? "";
    res.end(JSON.stringify({ id_token: signIdToken(nonces.get(code) ?? "") }));
  });
});

let server: ChildProcess | undefined;
let dataDir: string | undefined;
let base = "";

async function listenOnFreePort(target: Server): Promise<number> {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  return (target.address() as AddressInfo).port;
}

/** Signs in the way a browser without cookies would; returns the address with the one-time code. */
async function logInWithoutCookies(): Promise<string> {
  const login = await fetch(`${base}/api/v2/auth/oidc/login?redirectTo=/cockpit&mode=bearer`, {
    redirect: "manual",
  });
  const atSignOn = new URL(login.headers.get("location")!);
  atSignOn.hostname = "127.0.0.1";
  const back = await fetch(atSignOn, { redirect: "manual" });
  const callback = await fetch(back.headers.get("location")!, { redirect: "manual" });
  return callback.headers.get("location")!;
}

async function createCourse(): Promise<void> {
  const post = async <T>(url: string, body: object, token?: string): Promise<T> => {
    const res = await fetch(`${base}/api/v2${url}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(res.ok, `${url}: ${res.status}`).toBe(true);
    return (await res.json()) as T;
  };
  const { accessToken } = await post<{ accessToken: string }>("/auth/exchange", {
    exchangeToken: new URLSearchParams((await logInWithoutCookies()).split("#")[1]).get("code"),
  });
  const course = await post<{ id: string }>("/courses", COURSE, accessToken);
  for (const task of TASKS) {
    await post(`/courses/${course.id}/assignments`, task, accessToken);
  }
}

const schoolLogin = (page: Page) => page.getByRole("link", { name: "Schul-Login (OIDC)" });
const cockpitUser = (page: Page) => page.locator(".oide-ctrl-user-name");
const inIde = (page: Page) => page.getByRole("link", { name: "In IDE öffnen" });

async function hasSessionCookie(page: Page): Promise<boolean> {
  return (await page.context().cookies(base)).some((cookie) => cookie.name === "__Host-oide_sid");
}

/** Opens the task from the cockpit; the new tab must not ask to sign in. */
async function openTaskFromCockpit(page: Page): Promise<void> {
  await page.getByRole("combobox", { name: "Aktuelle Aufgabe" }).selectOption({
    label: "Verkettete Listen",
  });
  await expect(inIde(page)).toHaveAttribute("href", TASK_PATH);
  const [task] = await Promise.all([page.waitForEvent("popup"), inIde(page).click()]);
  await expect(task).toHaveURL(`${base}${TASK_PATH}`);
  await expect(task.getByText("Verkettete Listen").first()).toBeVisible();
  await expect(task.locator(".cm-content").first()).toBeVisible();
  await assertZeroBrowserStorage(task);
  await task.close();
  // The link itself carries no code, and a double click opens the task twice.
  await expect(inIde(page)).toHaveAttribute("href", TASK_PATH);
  const opened = await inIde(page).evaluate((link: HTMLAnchorElement) => {
    const targets: (string | null)[] = [];
    const record = (event: Event) => {
      event.preventDefault();
      targets.push(new URLSearchParams(link.hash.slice(1)).get("next") ?? link.pathname);
    };
    window.addEventListener("click", record);
    link.click();
    link.click();
    window.removeEventListener("click", record);
    return targets;
  });
  expect(opened).toEqual([TASK_PATH, TASK_PATH]);
  await expect(inIde(page)).toHaveAttribute("href", TASK_PATH);
}

async function logInToCockpit(page: Page): Promise<void> {
  await page.goto(`${base}/cockpit`);
  await schoolLogin(page).click();
  await expect(cockpitUser(page)).toHaveText("Frau Muster");
  // Neither the address nor the history keeps the one-time code.
  expect(page.url()).toBe(`${base}/cockpit`);
}

// One server for all tests of this file.
test.describe.configure({ mode: "default" });

test.describe("School login", () => {
  test.beforeAll(async () => {
    const signOnPort = await listenOnFreePort(signOnServer);
    issuer = `http://localhost:${signOnPort}`;
    sameSiteLms = `http://127.0.0.1:${signOnPort}`;
    const portProbe = createServer();
    const port = await listenOnFreePort(portProbe);
    await new Promise((resolve) => portProbe.close(resolve));
    base = `http://127.0.0.1:${port}`;
    dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-e2e-school-login-"));
    server = spawn(process.execPath, ["apps/backend/dist/server.js"], {
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        PATH: process.env["PATH"],
        NODE_ENV: "production",
        OIDE_HOST: "127.0.0.1",
        OIDE_PORT: String(port),
        OIDE_DATA_DIR: dataDir,
        OIDE_STATIC_WEB_DIR: path.resolve("apps/web/dist"),
        OIDE_LOG_LEVEL: "silent",
        OIDE_PSEUDONYM_SECRET: randomBytes(32).toString("hex"),
        OIDE_AGENT_TOKEN_MASTER_KEY: randomBytes(32).toString("hex"),
        OIDE_IDE_HOST: "127.0.0.1",
        OIDE_IDE_ORIGIN: base,
        OIDE_LMS_ORIGINS: `${issuer},${sameSiteLms}`,
        OIDE_OIDC_ISSUER: issuer,
        OIDE_OIDC_CLIENT_ID: "werkstatt",
        OIDE_OIDC_REDIRECT_URI: `${base}/api/v2/auth/oidc/callback`,
        OIDE_OIDC_AUTH_ENDPOINT: `${issuer}/auth`,
        OIDE_OIDC_TOKEN_ENDPOINT: `http://127.0.0.1:${signOnPort}/token`,
        OIDE_OIDC_JWKS_URI: `http://127.0.0.1:${signOnPort}/certs`,
        OIDE_OIDC_TEACHER_GROUPS: "/Teachers",
      },
    });
    await expect
      .poll(() => fetch(`${base}/health/live`).then((res) => res.ok, () => false), {
        timeout: 20_000,
      })
      .toBe(true);
    await createCourse();
  });

  test.afterAll(async () => {
    signOnServer.close();
    if (server !== undefined && server.exitCode === null) {
      const exited = new Promise((resolve) => server?.once("exit", resolve));
      server.kill();
      await exited;
    }
    if (dataDir !== undefined) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test.beforeEach(() => {
    isCancelling = false;
  });

  test("teachers reach the cockpit and stay signed in there and in the IDE", async ({ page }) => {
    await logInToCockpit(page);
    await expect(inIde(page)).toBeVisible();
    await openTaskFromCockpit(page);
    await assertZeroBrowserStorage(page);

    // Without the cookie a reload signs out.
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");

    await page.reload();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    await page.getByRole("link", { name: "IDE", exact: true }).first().click();
    await expect(page).toHaveURL(`${base}/app`);
    await expect(page.getByText("Frau Muster").first()).toBeVisible();
    await page.reload();
    await expect(page.getByText("Frau Muster").first()).toBeVisible();
    await page.getByRole("link", { name: "Lehrer-Cockpit" }).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");

    // The cookie would sign in again after a reload, so a failed logout is not shown as done.
    await page.route("**/auth/logout", (route) => route.abort());
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByRole("alert")).toContainText("Abmelden hat nicht geklappt");
    await page.unroute("**/auth/logout");
    await page.reload();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");

    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(schoolLogin(page)).toBeVisible();
    await expect.poll(() => hasSessionCookie(page)).toBe(false);
    await page.reload();
    await expect(schoolLogin(page)).toBeVisible();
  });

  test("an open tab keeps working after the same person signed in again elsewhere", async ({
    page,
    context,
  }) => {
    const ide = await context.newPage();
    const signInAgain = async (tab: Page) => {
      await tab.goto(`${base}/api/v2/auth/oidc/login?redirectTo=/app`);
      await expect(tab.getByText("Frau Muster").first()).toBeVisible();
    };
    await logInToCockpit(page);
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    await expect(inIde(page)).toBeVisible();

    await signInAgain(ide);
    const refused = page.waitForResponse((res) => res.status() === 403);
    await page.getByRole("tab", { name: "Beamer" }).click();
    await page.getByRole("button", { name: "Beamer-Sitzung starten" }).click();
    await refused;
    await expect(page.getByRole("link", { name: "Beamer-Fenster öffnen" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);

    // The start page was open meanwhile, too.
    const openTask = ide
      .getByRole("article")
      .filter({ hasText: "Felder" })
      .getByRole("button", { name: "Öffnen" });
    await expect(openTask).toBeVisible();
    await signInAgain(page);
    const opened = ide.waitForResponse((res) => res.url().endsWith("/open") && res.ok());
    await openTask.click();
    await opened;
    await expect(ide.locator(".cm-content").first()).toBeVisible();
  });

  test("the iPad app ignores cookies and hands its own login to the windows it opens", async ({
    page,
  }) => {
    await logInToCockpit(page);
    // Like the windows of the app, new tabs do not get this bridge.
    await page.addInitScript(() => {
      const none = async () => null;
      Object.assign(window, {
        nativeTokens: [],
        oideNative: {
          protocolVersion: 1,
          getEnvironment: none,
          getDiagnostics: none,
          registerDirtyCollector: () => () => {},
          onNativeSaveAck: () => () => {},
          flushPendingOfflineSaves: none,
          setEditorContext: () => {},
          onCommand: () => () => {},
          onInsertText: () => () => {},
          onExamEvent: () => () => {},
          setAuthToken: (token: string | null) =>
            (window as unknown as { nativeTokens: unknown[] }).nativeTokens.push(token),
        },
      });
    });
    await page.goto(`${base}/cockpit`);
    await expect(schoolLogin(page)).toBeVisible();
    await page.goto(`${base}/app`);
    await schoolLogin(page).click();
    await expect(page.getByText("Frau Muster").first()).toBeVisible();
    // Without this token the app cannot save in the background.
    expect(
      await page.evaluate(() => (window as unknown as { nativeTokens: unknown[] }).nativeTokens.at(-1)),
    ).toMatch(/^oides_/);

    await page.getByRole("link", { name: "Lehrer-Cockpit" }).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    await openTaskFromCockpit(page);

    // Somebody signs in once more in such a window, which leaves a cookie.
    const other = await page.context().newPage();
    await logInToCockpit(other);
    await other.close();
    const hasCookie = await hasSessionCookie(page);
    await page.route("**/auth/logout", (route) => route.fulfill({ status: 500 }));
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByRole("alert")).toContainText("Abmelden hat nicht geklappt");
    await page.unroute("**/auth/logout");
    // The app must not go on saving with the token of the IDE.
    expect(
      await page.evaluate(() => (window as unknown as { nativeTokens: unknown[] }).nativeTokens),
    ).toEqual([null]);
    if (hasCookie) {
      // Outside the app, reloading brings the session back, so that signing out can be repeated.
      expect(await page.evaluate(() => history.state)).toBeNull();
      const tab = await page.context().newPage();
      await tab.goto(`${base}/cockpit`);
      await tab.getByRole("button", { name: "Abmelden" }).click();
      await expect(tab.getByText("Abgemeldet.")).toBeVisible();
      await tab.close();
    }
    expect(await hasSessionCookie(page)).toBe(false);

    isCancelling = true;
    await page.goto(`${base}/app`);
    await schoolLogin(page).click();
    await expect(page.getByRole("alert")).toContainText("Die Anmeldung wurde abgebrochen.");
  });

  test("an IDE inside the LMS opens the cockpit signed in, in a tab of its own", async ({ page }) => {
    const openCockpitFrom = async (lms: string, src: string) => {
      await page.goto(`${lms}/lms`);
      await page.evaluate((address) => {
        document.querySelector("iframe")!.src = address;
      }, src);
      const [cockpit] = await Promise.all([
        page.waitForEvent("popup"),
        page.frameLocator("iframe").getByRole("link", { name: "Lehrer-Cockpit" }).click(),
      ]);
      await expect(cockpitUser(cockpit)).toHaveText("Frau Muster");
      await cockpit.close();
    };
    const code = (await logInWithoutCookies()).split("#")[1];
    await openCockpitFrom(issuer, `${base}/app/dock-handoff#${code}&next=/app`);

    await logInToCockpit(page);
    if (await hasSessionCookie(page)) {
      await openCockpitFrom(sameSiteLms, `${base}/app`);
    }
  });

  test("the IDE returns to the task, and a shared device forgets the login on reload", async ({
    page,
  }) => {
    await page.goto(`${base}${TASK_PATH}`);
    await page.getByRole("checkbox", { name: /Gemeinsames Gerät/ }).check();
    await schoolLogin(page).click();
    await expect(page.locator(".cm-content").first()).toBeVisible();
    expect(page.url()).toBe(`${base}${TASK_PATH}`);
    expect(await page.context().cookies()).toEqual([]);
    await assertZeroBrowserStorage(page);
    await page.reload();
    await expect(schoolLogin(page)).toBeVisible();

    await page.goto(`${base}/cockpit`);
    await page.getByRole("checkbox", { name: /Gemeinsames Gerät/ }).check();
    await schoolLogin(page).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    expect(page.url()).toBe(`${base}/cockpit`);
    await openTaskFromCockpit(page);
    await page.getByRole("link", { name: "IDE", exact: true }).first().click();
    await expect(page.getByText("Frau Muster").first()).toBeVisible();
    await page.getByRole("link", { name: "Lehrer-Cockpit" }).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    expect(page.url()).toBe(`${base}/cockpit`);
    expect(await page.context().cookies()).toEqual([]);
    await assertZeroBrowserStorage(page);

    // Unsaved text holds back the way to the start page, and the page stays marked.
    await page.getByRole("link", { name: "IDE", exact: true }).first().click();
    const openTask = page
      .getByRole("article")
      .filter({ hasText: "Felder" })
      .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/ })
      .first();
    await openTask.click();
    await page.route("**/files/*", (route) =>
      route.request().method() === "PUT" ? route.abort() : route.continue(),
    );
    await page.locator(".cm-content").first().fill("class Unsaved {}");
    await page.evaluate(() => history.back());
    await expect(page.getByRole("alert", { name: "Noch nicht gespeichert" })).toBeVisible();
    await expect(page).toHaveURL(/\/app\/kurs\//);
    expect(await page.evaluate(() => history.state?.oideCodeLogin)).toBe(true);
    await page.unroute("**/files/*");
    await page.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(openTask).toBeVisible();

    // Emptying the device must not claim that it is ready while the session is still open.
    let answerLogout = () => {};
    const answered = new Promise<void>((resolve) => (answerLogout = resolve));
    await page.route("**/auth/logout", async (route) => {
      await answered;
      await route.fulfill({ status: 500 });
    });
    const logout = page.waitForRequest("**/auth/logout");
    await page.getByRole("button", { name: "iPad leeren" }).first().click();
    await page.getByRole("button", { name: "Ja, iPad leeren" }).click();
    await logout;
    const ready = page.getByText(/bereit für die nächste Person/);
    await expect(ready).toHaveCount(0);
    answerLogout();
    await expect(page.getByRole("alert")).toContainText("Abmelden hat nicht geklappt");
    await expect(ready).toHaveCount(0);
    await page.reload();
    await expect(schoolLogin(page)).toBeVisible();
  });

  test("a cancelled or outdated login is explained in German", async ({ page }) => {
    isCancelling = true;
    await page.setViewportSize({ width: 1024, height: 768 });
    for (const start of ["/cockpit", "/app", TASK_PATH, "/app/werkstatt/java"]) {
      await page.goto(`${base}${start}`);
      if (start === "/app/werkstatt/java") {
        await page.getByRole("button", { name: /Seitenleiste/ }).first().click();
      }
      await schoolLogin(page).click();
      await expect(page.getByRole("alert")).toHaveText(
        "Die Anmeldung wurde abgebrochen. Du kannst dich jederzeit neu anmelden.",
      );
      expect(page.url()).toBe(`${base}${start}`);
      await expect(
        start === "/app/werkstatt/java"
          ? page.getByRole("link", { name: "Erneut anmelden" })
          : schoolLogin(page),
      ).toBeVisible();
    }

    await page.goto(`${base}/api/v2/auth/oidc/callback?code=c&state=outdated`);
    await expect(page.getByRole("alert")).toHaveText(
      "Die Anmeldung hat nicht geklappt oder zu lange gedauert. Bitte melde dich noch einmal an.",
    );
    expect(page.url()).toBe(`${base}/app`);
  });
});
