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
const TEACHER = { sub: "muster", name: "Frau Muster" };
const OTHER_TEACHER = { sub: "beispiel", name: "Herr Beispiel" };
const logins = new Map<string, { nonce: string; person: typeof TEACHER }>();
let isCancelling = false;
/** `prompt` of the last login: whether the sign-on server had to ask again. */
let askedPrompt: string | null = null;
/** Who signs in next. */
let person = TEACHER;
/** Whom the sign-on server still knows and lets in again, unless it is told to ask. */
let remembered: typeof TEACHER | null = null;
let issuer = "";
/** The same server under the host name of the IDE, so that a frame there gets the cookie. */
let sameSiteLms = "";

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signIdToken(code: string): string {
  const { nonce, person: { sub, name } } = logins.get(code)!;
  const now = Math.floor(Date.now() / 1000);
  const input = `${base64url({ alg: "RS256", kid: "k" })}.${base64url({
    iss: issuer,
    aud: "werkstatt",
    iat: now,
    exp: now + 300,
    sub,
    nonce,
    preferred_username: sub,
    name,
    groups: ["/Teachers"],
  })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

const signOnServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", issuer);
  if (url.pathname === "/auth") {
    askedPrompt = url.searchParams.get("prompt");
    const target = new URL(url.searchParams.get("redirect_uri")!);
    target.searchParams.set("state", url.searchParams.get("state")!);
    if (isCancelling) {
      target.searchParams.set("error", "access_denied");
    } else {
      const code = `c${logins.size}`;
      logins.set(code, {
        nonce: url.searchParams.get("nonce")!,
        person: url.searchParams.get("prompt") === "login" ? person : (remembered ?? person),
      });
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
    res.end(JSON.stringify({ id_token: signIdToken(code) }));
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
    const { id } = await post<{ id: string }>(`/courses/${course.id}/assignments`, task, accessToken);
    if (TASK_PATH.endsWith(encodeURIComponent(task.slug))) {
      // Something to grade.
      await post(`/assignments/${id}/open`, {}, accessToken);
    }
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

/** Like the windows of the app, new tabs do not get this bridge. */
async function pretendIpadApp(
  page: Page,
  options: { sharedDevice: boolean; answersAfterMs?: number },
): Promise<void> {
  await page.addInitScript(({ sharedDevice, answersAfterMs = 0 }) => {
    const none = async () => null;
    const nativeTokens: (string | null)[] = [];
    const wipes: string[] = [];
    Object.assign(window, {
      nativeTokens,
      wipes,
      oideNative: {
        protocolVersion: 1,
        getEnvironment: async () => {
          await new Promise((resolve) => setTimeout(resolve, answersAfterMs));
          const isBlank = document.querySelector("#app")?.childElementCount === 0;
          Object.assign(window, { wasBlankUntilAnswer: isBlank });
          return { sharedDevice };
        },
        getDiagnostics: none,
        registerDirtyCollector: () => () => {},
        onNativeSaveAck: () => () => {},
        flushPendingOfflineSaves: none,
        setEditorContext: () => {},
        onCommand: () => () => {},
        onInsertText: () => () => {},
        onExamEvent: () => () => {},
        setAuthToken: (token: string | null) => void nativeTokens.push(token),
        wipeSharedDevice: async () => void wipes.push(window.location.pathname),
      },
    });
  }, options);
}

async function logInToCockpit(page: Page): Promise<void> {
  await page.goto(`${base}/cockpit`);
  await schoolLogin(page).click();
  await expect(cockpitUser(page)).toHaveText("Frau Muster");
  // Neither the address nor the history keeps the one-time code.
  expect(page.url()).toBe(`${base}/cockpit`);
}

const comment = (page: Page) => page.getByLabel("Feedback-Kommentar");

async function openSpeedGrader(page: Page): Promise<void> {
  await page.getByRole("combobox", { name: "Aktuelle Aufgabe" }).selectOption({
    label: "Verkettete Listen",
  });
  await page.getByRole("tab", { name: "SpeedGrader" }).click();
}

async function writeComment(page: Page, text: string): Promise<void> {
  await openSpeedGrader(page);
  await comment(page).fill(text);
}

async function expectNoDraft(page: Page): Promise<void> {
  await openSpeedGrader(page);
  await expect(comment(page)).toHaveValue("");
  await expect(page.getByRole("group", { name: "Nicht gespeicherte Entwürfe" })).toHaveCount(0);
}

/** Saves although this page is not signed in any more; returns the banner that says so. */
async function saveSignedOut(page: Page) {
  await page.getByRole("button", { name: "Feedback speichern" }).click();
  const expired = page.getByRole("alert");
  await expect(expired).toContainText("Deine Anmeldung ist abgelaufen");
  return expired;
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
    person = TEACHER;
    remembered = null;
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

  test("unsaved feedback waits for its account while signing in again in another tab", async ({
    page,
    context,
  }) => {
    await logInToCockpit(page);
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    await writeComment(page, "Leerfall fehlt");

    await context.clearCookies();
    const expired = await saveSignedOut(page);
    const [other] = await Promise.all([
      page.waitForEvent("popup"),
      expired.getByRole("link", { name: "Schul-Login" }).click(),
    ]);
    await expect(cockpitUser(other)).toHaveText("Frau Muster");
    expect(other.url()).toBe(`${base}/cockpit`);
    await expect(expired).toHaveCount(0);
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Feedback gespeichert.")).toBeVisible();
    await page.reload();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");

    // Somebody else signs in in the other tab, before this one notices anything.
    await writeComment(page, "Nur für Frau Muster");
    person = OTHER_TEACHER;
    await other.goto(`${base}/api/v2/auth/oidc/login?redirectTo=/cockpit`);
    await expect(cockpitUser(other)).toHaveText("Herr Beispiel");
    await saveSignedOut(page);
    page.once("dialog", (dialog) => void dialog.dismiss());
    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    await expect(comment(page)).toHaveValue("Nur für Frau Muster");
    await assertZeroBrowserStorage(page);

    page.once("dialog", (dialog) => void dialog.accept());
    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect(cockpitUser(page)).toHaveText("Herr Beispiel");
    await expect(expired).toHaveCount(0);
    await page.getByRole("tab", { name: "SpeedGrader" }).click();
    await expect(page.getByRole("group", { name: "Nicht gespeicherte Entwürfe" })).toHaveCount(0);

    // Not even after coming back.
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByText("Abgemeldet.")).toBeVisible();
    person = TEACHER;
    await schoolLogin(page).click();
    await expectNoDraft(page);
  });

  test("the cockpit asks for nothing while another account is signed in", async ({
    page,
    context,
  }) => {
    await logInToCockpit(page);
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    await expect(inIde(page)).toBeVisible();
    const other = await context.newPage();
    const signInAs = async (next: typeof TEACHER) => {
      person = next;
      await other.goto(`${base}/api/v2/auth/oidc/login?redirectTo=/cockpit`);
      await expect(cockpitUser(other)).toHaveText(next === TEACHER ? "Frau Muster" : "Herr Beispiel");
    };
    await signInAs(OTHER_TEACHER);
    const expired = page.getByRole("alert");
    await expect(expired).toContainText("Deine Anmeldung ist abgelaufen");
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    for (const name of ["SpeedGrader", "Hilfe"]) {
      await page.getByRole("tab", { name }).click();
    }
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    expect(asked.filter((url) => url.includes("/api/v2/"))).toEqual([]);

    await signInAs(TEACHER);
    await expect(expired).toHaveCount(0);
  });

  test("signing out in another tab leaves unsaved feedback waiting for its account", async ({
    page,
    context,
  }) => {
    await logInToCockpit(page);
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    await writeComment(page, "Leerfall fehlt");
    const other = await context.newPage();
    await other.goto(`${base}/cockpit`);
    await other.getByRole("button", { name: "Abmelden" }).click();
    await expect(other.getByText("Abgemeldet.")).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Deine Anmeldung ist abgelaufen");
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
  });

  test("emptying the device in the IDE also clears unsaved feedback in the cockpit", async ({
    page,
    context,
  }) => {
    await logInToCockpit(page);
    await writeComment(page, "Leerfall fehlt");
    await context.clearCookies();
    const other = await context.newPage();
    await other.goto(`${base}/app`);
    await other.getByRole("checkbox", { name: /Gemeinsames Gerät/ }).check();
    await schoolLogin(other).click();
    await other.getByRole("button", { name: "iPad leeren" }).first().click();
    await other.getByRole("button", { name: "Ja, iPad leeren" }).click();
    await expect(schoolLogin(page)).toBeVisible();
    await expect(cockpitUser(page)).toHaveCount(0);
    await expect(comment(page)).toHaveCount(0);
  });

  test("on a shared device, an expired login leaves the text to copy and nothing behind", async ({
    page,
  }) => {
    await page.goto(`${base}/cockpit`);
    await page.getByRole("checkbox", { name: /Gemeinsames Gerät/ }).check();
    const asked = page.waitForRequest("**/api/v2/courses");
    await schoolLogin(page).click();
    const authorization = (await (await asked).allHeaders())["authorization"]!;
    await writeComment(page, "Leerfall fehlt");
    const ended = await fetch(`${base}/api/v2/auth/logout`, {
      method: "POST",
      headers: { authorization },
    });
    expect(ended.ok).toBe(true);

    // No cookie could bring a login from another tab here, so the page does not send anyone there.
    const expired = await saveSignedOut(page);
    await expect(expired).toContainText("Kopiere sie, melde dich dann ab und wieder an.");
    await expect(expired.getByRole("link")).toHaveCount(0);
    await expect(expired.getByRole("button", { name: "Weiterarbeiten" })).toHaveCount(0);
    await expect(comment(page)).toHaveValue("Leerfall fehlt");

    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByText("Abgemeldet.")).toBeVisible();
    // The next login is one for a shared device again.
    await expect(page.getByRole("checkbox", { name: /Gemeinsames Gerät/ })).toBeChecked();
    await schoolLogin(page).click();
    await expectNoDraft(page);
    expect(await page.context().cookies()).toEqual([]);
    await assertZeroBrowserStorage(page);
  });

  test("the iPad app ignores cookies and hands its own login to the windows it opens", async ({
    page,
  }) => {
    await logInToCockpit(page);
    await pretendIpadApp(page, { sharedDevice: false });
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

  test("the iPad app on a shared device keeps nothing of whoever used it before", async ({
    page,
  }) => {
    await pretendIpadApp(page, { sharedDevice: true });
    const wipes = () => page.evaluate(() => (window as unknown as { wipes: string[] }).wipes);
    const sharedBox = page.getByRole("checkbox", { name: /Gemeinsames Gerät/ });

    for (const path of ["/app", "/cockpit"]) {
      await page.goto(`${base}${path}`);
      await expect(sharedBox).toBeChecked();
      await expect(sharedBox).toBeDisabled();
      askedPrompt = null;
      await schoolLogin(page).click();
      await expect(page.getByText("Frau Muster").first()).toBeVisible();
      expect(askedPrompt).toBe("login");
      if (path === "/app") {
        await expect(page.getByRole("button", { name: "iPad leeren" }).first()).toBeVisible();
      }
      expect(await wipes()).toEqual([]);
      await page.getByRole("button", { name: "Abmelden" }).click();
      // The app still holds the cookies of the sign-on server.
      await expect.poll(wipes).toEqual([path]);
    }

    // A launch from an LMS does not say that the device is shared.
    const code = (await logInWithoutCookies()).split("#")[1];
    await page.goto(`${base}/app/dock-handoff#${code}&next=${encodeURIComponent(TASK_PATH)}`);
    await expect(page.locator(".cm-content").first()).toBeVisible();
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
    await expect(page.getByRole("menuitem", { name: "iPad leeren" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.route("**/files/*", (route) =>
      route.request().method() === "PUT" ? route.abort() : route.continue(),
    );
    const failed = page.waitForEvent("requestfailed", (request) => request.method() === "PUT");
    await page.locator(".cm-content").first().fill("class Unsaved {}");
    await failed;
    await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
    await assertZeroBrowserStorage(page);
  });

  for (const sharedDevice of [false, true]) {
    test(`the iPad app shows nothing before it answers sharedDevice=${sharedDevice}, then saves`, async ({
      page,
    }) => {
      await pretendIpadApp(page, { sharedDevice, answersAfterMs: 1500 });
      const expectBlankUntilAnswer = async () =>
        expect(
          await page.evaluate(
            () => (window as unknown as { wasBlankUntilAnswer: boolean }).wasBlankUntilAnswer,
          ),
        ).toBe(true);
      await page.goto(`${base}/cockpit`);
      await expect(schoolLogin(page)).toBeVisible();
      await expectBlankUntilAnswer();

      const openTask = async () => {
        const code = (await logInWithoutCookies()).split("#")[1];
        await page.goto(`${base}/app/dock-handoff#${code}&next=${encodeURIComponent(TASK_PATH)}`);
        await expect(page.locator(".cm-content").first()).toBeVisible();
        await expectBlankUntilAnswer();
      };
      await openTask();
      const typed = `class TypedEarly${sharedDevice ? "Shared" : "Personal"} {}`;
      const saved = page.waitForResponse((response) => response.request().method() === "PUT");
      await page.locator(".cm-content").first().fill(typed);
      expect((await saved).status()).toBe(200);
      await openTask();
      await expect(page.locator(".cm-content").first()).toContainText(typed);
    });
  }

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
    // The next login is one for a shared device again.
    await expect(page.getByRole("checkbox", { name: /Gemeinsames Gerät/ })).toBeChecked();
    await page.reload();
    await expect(schoolLogin(page)).toBeVisible();
  });

  test("a guest signs in in a window of its own and keeps the program", async ({ page }) => {
    await page.goto(`${base}/app/werkstatt/python`);
    const editor = page.locator(".cm-content").first();
    await editor.fill("# GASTENTWURF");
    const signIn = async () => {
      const [login] = await Promise.all([page.waitForEvent("popup"), schoolLogin(page).click()]);
      if (!login.isClosed()) {
        await login.waitForEvent("close");
      }
    };
    isCancelling = true;
    await signIn();
    await expect(page.getByRole("alert")).toContainText("Die Anmeldung wurde abgebrochen.");
    await expect(editor).toContainText("# GASTENTWURF");

    isCancelling = false;
    await signIn();
    await expect(page.getByText("Frau Muster").first()).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(editor).toContainText("# GASTENTWURF");
    expect(page.url()).toBe(`${base}/app/werkstatt/python`);
    await assertZeroBrowserStorage(page);
  });

  test("on a shared device, a window brings only the same account back", async ({ page }) => {
    await page.goto(`${base}${TASK_PATH}`);
    await page.getByRole("checkbox", { name: /Gemeinsames Gerät/ }).check();
    await schoolLogin(page).click();
    const editor = page.locator(".cm-content").first();
    const isSave = (method: string, url: string) => method === "PUT" && url.includes("/files/");
    const save = page.waitForRequest((req) => isSave(req.method(), req.url()));
    await editor.fill("class Erste {}");
    const { authorization = "" } = await (await save).allHeaders();
    await expect(page.getByRole("contentinfo").getByText("Gespeichert")).toBeVisible();
    await fetch(`${base}/api/v2/auth/logout`, { method: "POST", headers: { authorization } });

    await editor.fill("class Zweite {}");
    const expired = page.getByRole("alert", { name: "Nicht mehr angemeldet" });
    const signInAs = async (next: typeof TEACHER) => {
      person = next;
      await Promise.all([
        page.waitForEvent("popup"),
        expired.getByRole("link", { name: "Neu anmelden" }).click(),
      ]);
    };
    await signInAs(OTHER_TEACHER);
    await expect(page.getByText("Das war ein anderes Konto.")).toBeVisible();
    await expect(expired).toBeVisible();
    await expect(editor).toContainText("class Zweite {}");
    await expect(page.getByText("Herr Beispiel")).toHaveCount(0);

    const saved = page.waitForResponse((res) => isSave(res.request().method(), res.url()) && res.ok());
    await signInAs(TEACHER);
    await saved;
    await expect(expired).toHaveCount(0);
    await expect(page.getByText("Das war ein anderes Konto.")).toHaveCount(0);
    await expect(editor).toContainText("class Zweite {}");
    expect(await page.context().cookies()).toEqual([]);
    await assertZeroBrowserStorage(page);
    // A reload still signs out.
    await page.reload();
    await expect(schoolLogin(page)).toBeVisible();
  });

  test("the first account gets back in although the sign-on server knows another one", async ({
    page,
    context,
  }) => {
    await page.goto(`${base}${TASK_PATH}`);
    await schoolLogin(page).click();
    const editor = page.locator(".cm-content").first();
    await expect(editor).toBeVisible();
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    remembered = OTHER_TEACHER;
    await context.clearCookies();
    const other = await context.newPage();
    await other.goto(`${base}/cockpit`);
    await schoolLogin(other).click();
    await expect(cockpitUser(other)).toHaveText("Herr Beispiel");

    const ended = page.getByRole("alert", { name: "Nicht mehr angemeldet" });
    await expect(ended).toContainText("ein anderes Konto angemeldet");
    await editor.fill("class Zurueck {}");
    await ended.getByRole("link", { name: "Neu anmelden" }).click();
    await expect(ended).toHaveCount(0);
    await expect(page.getByRole("contentinfo").getByText("Gespeichert")).toBeVisible();
    await expect(editor).toContainText("class Zurueck {}");
  });

  test("every tab hears of another account that came back from a login window", async ({
    page,
    context,
  }) => {
    await page.goto(`${base}${TASK_PATH}`);
    await schoolLogin(page).click();
    const editor = page.locator(".cm-content").first();
    await expect(editor).toBeVisible();
    test.skip(!(await hasSessionCookie(page)), "This browser keeps no secure cookie from http.");
    const second = await context.newPage();
    await second.goto(`${base}/app`);
    await expect(second.getByText("Frau Muster").first()).toBeVisible();

    await context.clearCookies();
    await editor.fill("class Offen {}");
    const ended = (tab: Page) => tab.getByRole("alert", { name: "Nicht mehr angemeldet" });
    person = OTHER_TEACHER;
    await ended(page).getByRole("link", { name: "Neu anmelden" }).click();
    for (const tab of [page, second]) {
      await expect(ended(tab)).toContainText("ein anderes Konto angemeldet");
      await expect(tab.getByText("Herr Beispiel")).toHaveCount(0);
    }
  });

  test("the cockpit tries a one-time code again after an outage", async ({ page }) => {
    await page.route("**/auth/exchange", (route) => route.abort());
    await page.goto(`${base}${await logInWithoutCookies()}`);
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Keine Verbindung zum Server", { timeout: 20_000 });
    // Signing in elsewhere would lose the code, and nobody is known to be signed out.
    await expect(page.getByRole("link", { name: /Schul-Login/ })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Anmeldung Lehrkraft" })).toHaveCount(0);
    await page.unroute("**/auth/exchange");
    await alert.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(cockpitUser(page)).toHaveText("Frau Muster");
    await expect(alert).toHaveCount(0);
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
