import { randomBytes } from "node:crypto";
import { expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";
import { assertZeroBrowserStorage } from "./helpers";
import {
  SAVE_URL,
  editorText,
  openNewAssignment,
  signInWithCookie,
  statusBar,
  typeAtStart,
} from "./save-helpers";

const expired = (page: Page) => page.getByRole("alert", { name: "Nicht mehr angemeldet" });
const connectionLost = (page: Page) => page.getByRole("alert", { name: "Keine Verbindung" });
const saved = (page: Page) => statusBar(page).getByText("Gespeichert");
const devStudent = (page: Page) => page.getByRole("button", { name: "Dev: Schüler", exact: true });
const signOut = (page: Page) => page.getByRole("button", { name: "Abmelden", exact: true });
const loginBox = (page: Page) => page.getByRole("region", { name: "Anmeldung" });

const CLEARED_DE = "In einem anderen Tab wurde abgemeldet. Auch diese Seite ist jetzt leer.";
const NO_COOKIE_DE = "WebKit keeps no Secure cookie from plain http";

/** Ends the session behind the token of this page, as its age would. */
async function endSession(page: Page, request: Request): Promise<string> {
  const { authorization = "" } = await request.allHeaders();
  expect(authorization).toMatch(/^Bearer /);
  const response = await page.request.post("/api/v2/auth/logout", { headers: { authorization } });
  expect(response.status()).toBe(204);
  return authorization;
}

const nextSave = (page: Page) =>
  page.waitForRequest((request) => SAVE_URL.test(request.url()) && request.method() === "PUT");

async function createLoginCode(page: Page): Promise<string> {
  const login = await page.request.post("/api/v2/auth/dev-login", {
    data: { username: "demo-student", role: "student", mode: "bearer" },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const code = randomBytes(24).toString("base64url");
  const handoff = await page.request.post("/api/v2/auth/handoff", {
    headers: { authorization: `Bearer ${accessToken}` },
    data: { exchangeToken: code },
  });
  expect(handoff.status()).toBe(204);
  return code;
}

async function openSharedCockpit(context: BrowserContext): Promise<Page> {
  const cockpit = await context.newPage();
  await cockpit.goto("/cockpit");
  await cockpit.getByLabel(/Gemeinsames Gerät/).check();
  await cockpit.getByRole("button", { name: /Dev-Login/ }).first().click();
  await expect(cockpit.locator(".oide-ctrl-user-name")).toBeVisible();
  return cockpit;
}

/** Signs in on a shared device in this tab and empties the device. */
async function wipeDevice(other: Page): Promise<void> {
  await other.goto("/app");
  await other.getByLabel(/Gemeinsames Gerät/).check();
  await devStudent(other).click();
  await other.getByRole("button", { name: "iPad leeren" }).first().click();
  await other.getByRole("button", { name: "Ja, iPad leeren" }).click();
  await expect(other.getByText(/bereit für die nächste Person/)).toBeVisible();
}

/** Opens a task and saves once, so that the request shows the token of the page. */
async function openAndSave(page: Page, options: { sharedDevice?: boolean } = {}) {
  const title = await openNewAssignment(page, "start = 1\n", options);
  const save = nextSave(page);
  await typeAtStart(page, "A");
  const request = await save;
  await expect(saved(page)).toBeVisible();
  return { title, request };
}

test.describe("When the login ends while the page is open", () => {
  test("the text stays, and signing in again saves it", async ({ page }) => {
    const { request } = await openAndSave(page);
    await endSession(page, request);
    await typeAtStart(page, "MEIN");
    await expect(expired(page)).toContainText("Deine Anmeldung ist abgelaufen");
    await expect(statusBar(page).getByText("Speicherfehler")).toBeVisible();
    // Typing goes on meanwhile.
    await typeAtStart(page, "NOCH");
    await page.getByRole("button", { name: "Prüfen" }).first().click();
    await expect(page.getByText("Bitte melde dich an, um deine Lösung zu prüfen.")).toBeVisible();
    await expect(page.getByText(/sobald die Verbindung steht/)).toHaveCount(0);

    await expired(page).getByRole("button", { name: "Dev-Login" }).click();
    await expect(expired(page)).toHaveCount(0);
    await expect(saved(page)).toBeVisible();
    await expect(editorText(page)).toContainText("NOCHMEINAstart");
    await page.reload();
    await devStudent(page).click();
    await expect(editorText(page)).toContainText("NOCHMEINAstart");
  });

  test("a task that could not be opened opens after signing in again", async ({ page }) => {
    const { title, request } = await openAndSave(page);
    const address = page.url();
    await page.getByRole("button", { name: "← Zur Startseite" }).first().click();
    const task = page.getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/ }).first();
    await expect(task).toBeVisible();
    await endSession(page, request);
    await page.evaluate(() => history.back());
    await expect(expired(page)).toBeVisible();
    await expired(page).getByRole("button", { name: "Dev-Login" }).click();
    await expect(editorText(page)).toContainText("Astart");
    await expect(page.getByText(title).first()).toBeVisible();
    expect(page.url()).toBe(address);
  });

  test("a login in another tab brings the old tab back", async ({ page, context, browserName }) => {
    test.skip(browserName === "webkit", NO_COOKIE_DE);
    await openNewAssignment(page, "start = 1\n", { keepSignedIn: "student" });
    await context.clearCookies();
    await typeAtStart(page, "MEIN");
    await expect(expired(page)).toBeVisible();

    const other = await context.newPage();
    await other.goto("/app");
    await signInWithCookie(other, "student");
    await other.reload();
    await expect(signOut(other)).toBeVisible();
    await expect(expired(page)).toHaveCount(0);
    await expect(saved(page)).toBeVisible();
    await expect(editorText(page)).toContainText("MEINstart");
  });

  test("an old tab says at once that another account is signed in now", async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(browserName === "webkit", NO_COOKIE_DE);
    await openNewAssignment(page, "start = 1\n", { keepSignedIn: "teacher" });
    const other = await context.newPage();
    await other.goto("/app");
    await signInWithCookie(other, "student");
    await other.reload();
    await expect(signOut(other)).toBeVisible();

    await expect(expired(page)).toContainText("ein anderes Konto angemeldet");
    await expect(expired(page)).toContainText(
      // Parallel tests rename the account.
      /Diese Seite gehört zu „(Demo Teacher|Lehrkraft \(Dev\))“/,
    );
    // Nothing of the other account is asked for, let alone shown here.
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "GET" && request.url().includes("/api/v2/")) {
        asked.push(request.url());
      }
    });
    await page.getByRole("button", { name: "← Zur Startseite" }).first().click();
    await expect(page.getByRole("region", { name: "Weiterarbeiten" })).toBeVisible();
    await expect(expired(page)).toBeVisible();
    expect(asked).toEqual([]);

    await signInWithCookie(other, "teacher");
    await other.reload();
    await expect(expired(page)).toHaveCount(0);
  });

  test("a guest keeps the program of the free workshop after signing in", async ({ page }) => {
    await page.goto("/app/werkstatt/python");
    await expect(editorText(page)).toBeVisible();
    await editorText(page).fill("# GASTENTWURF");
    await devStudent(page).click();
    await expect(signOut(page)).toBeVisible();
    await expect(editorText(page)).toContainText("# GASTENTWURF");
    // Also after looking at the start page.
    await page.getByRole("button", { name: "← Zur Startseite" }).first().click();
    await page.getByRole("button", { name: "Python", exact: true }).first().click();
    await expect(editorText(page)).toContainText("# GASTENTWURF");
  });
});

test.describe("Signing out in one tab", () => {
  test("empties every tab of a shared device", async ({ page, context }) => {
    const { request } = await openAndSave(page, { sharedDevice: true });
    const { authorization = "" } = await request.allHeaders();
    const cockpit = await openSharedCockpit(context);
    // As after a one-time code; from now on a reload may take the cookie again.
    await cockpit.evaluate(() => history.replaceState({ oideCodeLogin: true }, ""));
    await wipeDevice(await context.newPage());

    await expect(loginBox(page)).toBeVisible();
    await expect(page.getByText(CLEARED_DE)).toBeVisible();
    await expect(page.getByText("Schüler:in (Dev)")).toHaveCount(0);
    await expect(cockpit.getByRole("region", { name: "Anmeldung Lehrkraft" })).toBeVisible();
    expect(await cockpit.evaluate(() => history.state as unknown)).toBeNull();
    await expect(page).toHaveURL(/\/app$/);
    await expect
      .poll(async () =>
        (await page.request.get("/api/v2/auth/me", { headers: { authorization } })).status(),
      )
      .toBe(401);
    await assertZeroBrowserStorage(page);
  });

  test("nobody is signed in on an emptied page by a one-time code that was still on its way", async ({
    page,
    context,
  }) => {
    const code = await createLoginCode(page);
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/auth/exchange", async (route) => {
      await answered;
      await route.continue();
    });
    await page.goto(`/app#${new URLSearchParams({ code, next: "/app" })}`);
    await expect(page.getByText("Anmeldung wird geprüft…")).toBeVisible();
    await wipeDevice(await context.newPage());
    await expect(page.getByText(CLEARED_DE)).toBeVisible();

    const exchange = page.waitForResponse("**/auth/exchange");
    const logout = page.waitForResponse("**/auth/logout");
    answer();
    const { accessToken: late } = (await (await exchange).json()) as { accessToken: string };
    await logout;
    const me = await page.request.get("/api/v2/auth/me", {
      headers: { authorization: `Bearer ${late}` },
    });
    expect(me.status()).toBe(401);
    await expect(loginBox(page)).toBeVisible();
    await expect(signOut(page)).toHaveCount(0);
  });

  for (const { path, name, isRetrying } of [
    { path: "/app", name: "IDE", isRetrying: false },
    { path: "/app", name: "IDE", isRetrying: true },
    { path: "/cockpit", name: "cockpit", isRetrying: false },
    { path: "/cockpit", name: "cockpit", isRetrying: true },
  ]) {
    test(`the ${name} forgets a one-time code that ${isRetrying ? "is being" : "could still be"} tried again`, async ({
      page,
      context,
    }) => {
      await page.route("**/auth/exchange", (route) => route.abort());
      const fragment = new URLSearchParams({ code: await createLoginCode(page), next: path });
      await page.goto(`${path}#${fragment}`);
      const retry = page.getByRole("button", { name: "Erneut versuchen" });
      await expect(retry).toBeVisible({ timeout: 20_000 });
      const other = await context.newPage();
      await other.goto("/app");
      await devStudent(other).click();

      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      await page.unroute("**/auth/exchange");
      await page.route("**/auth/exchange", async (route) => {
        await answered;
        await route.continue();
      });
      const exchanged = isRetrying ? page.waitForResponse("**/auth/exchange") : null;
      if (isRetrying) {
        await Promise.all([page.waitForRequest("**/auth/exchange"), retry.click()]);
      }
      await signOut(other).click();
      await expect(loginBox(other)).toBeVisible();
      if (!isRetrying) {
        await expect(retry).toHaveCount(0);
      }
      answer();
      await exchanged;
      await expect(page.getByRole("region", { name: /^Anmeldung/ })).toBeVisible();
      await expect(retry).toHaveCount(0);
      await expect(signOut(page)).toHaveCount(0);
    });
  }

  test("clears a guest's program only when the device is wiped", async ({ page, context }) => {
    await page.goto("/app/werkstatt/python");
    await editorText(page).fill("# GAST");
    await page.route("**/auth/dev-login", (route) => route.fulfill({ status: 500 }));
    await devStudent(page).click();
    const failed = page.getByRole("alert").filter({ hasText: "Dev-Login fehlgeschlagen" });
    await expect(failed).toBeVisible();
    const other = await context.newPage();
    await other.goto("/app");
    await devStudent(other).click();
    await signOut(other).click();
    await expect(loginBox(other)).toBeVisible();

    await devStudent(other).click();
    // By now the first sign-out has long arrived.
    await expect(editorText(page)).toContainText("# GAST");
    await wipeDevice(other);
    await expect(page.getByText(CLEARED_DE)).toBeVisible();
    await expect(failed).toHaveCount(0);
    await page.getByRole("button", { name: "Python", exact: true }).first().click();
    await expect(editorText(page)).toBeVisible();
    await expect(editorText(page)).not.toContainText("# GAST");
  });

  test("wiping the device also clears unsaved text of an account that is not marked as shared", async ({
    page,
    context,
  }) => {
    await openAndSave(page);
    await page.route(SAVE_URL, (route) => route.fulfill({ status: 500 }));
    await typeAtStart(page, "MEIN");
    await expect(statusBar(page).getByText("Speicherfehler")).toBeVisible();
    await wipeDevice(await context.newPage());
    await expect(loginBox(page)).toBeVisible();
    await expect(editorText(page)).toHaveCount(0);
    await expect(page.getByText("Schüler:in (Dev)")).toHaveCount(0);
  });

  test("a tab whose session may still be open does not claim to be empty", async ({
    page,
    context,
  }) => {
    await openAndSave(page, { sharedDevice: true });
    const cockpit = await openSharedCockpit(context);
    await cockpit.route("**/auth/logout", (route) => route.fulfill({ status: 500 }));
    let answerLogout = () => {};
    const answered = new Promise<void>((resolve) => (answerLogout = resolve));
    await page.route("**/auth/logout", async (route) => {
      await answered;
      await route.fulfill({ status: 500 });
    });
    const logout = page.waitForRequest("**/auth/logout");
    await wipeDevice(await context.newPage());
    await logout;
    await expect(page.getByText(CLEARED_DE)).toHaveCount(0);
    answerLogout();
    await expect(page.getByRole("alert")).toContainText("Abmelden hat nicht geklappt");
    await expect(loginBox(page)).toBeVisible();
    await expect(page.getByText(CLEARED_DE)).toHaveCount(0);
    await expect(cockpit.getByRole("alert")).toContainText("Abmelden hat nicht geklappt");
    await expect(cockpit.getByRole("region", { name: "Anmeldung Lehrkraft" })).toBeVisible();
  });

  test("works where the browser refuses to connect the tabs", async ({ page }) => {
    // As Firefox does in the frame of an LMS without cross-site cookies.
    await page.addInitScript(() => {
      window.BroadcastChannel = class {
        constructor() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        }
      } as unknown as typeof BroadcastChannel;
    });
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const isLogout = (request: Request) => request.url().endsWith("/auth/logout");

    await page.goto("/app/werkstatt/python");
    await editorText(page).fill("# GAST");
    // No window could hand the login back.
    await expect(page.getByRole("link", { name: /Schul-Login/ }).first()).not.toHaveAttribute(
      "target",
    );
    await devStudent(page).click();
    await Promise.all([page.waitForRequest(isLogout), signOut(page).click()]);
    await expect(loginBox(page)).toBeVisible();

    await page.getByLabel(/Gemeinsames Gerät/).check();
    await devStudent(page).click();
    await page.getByRole("button", { name: "iPad leeren" }).first().click();
    await Promise.all([
      page.waitForRequest(isLogout),
      page.getByRole("button", { name: "Ja, iPad leeren" }).click(),
    ]);
    await expect(page.getByText(/bereit für die nächste Person/)).toBeVisible();
    await expect(loginBox(page)).toBeVisible();

    await page.goto("/cockpit");
    await page.getByRole("button", { name: /Dev-Login/ }).first().click();
    await Promise.all([page.waitForRequest(isLogout), signOut(page).click()]);
    await expect(page.getByRole("region", { name: "Anmeldung Lehrkraft" })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("signs out the other tabs, but text that is not saved waits for its account", async ({
    page,
    context,
  }) => {
    await openAndSave(page);
    const idle = await context.newPage();
    const other = await context.newPage();
    for (const tab of [idle, other]) {
      await tab.goto("/app");
      await devStudent(tab).click();
    }
    await page.route(SAVE_URL, (route) => route.fulfill({ status: 500 }));
    await typeAtStart(page, "MEIN");
    await expect(statusBar(page).getByText("Speicherfehler")).toBeVisible();

    await signOut(other).click();
    await expect(loginBox(idle)).toBeVisible();
    await expect(expired(page)).toBeVisible();
    await expect(editorText(page)).toContainText("MEINAstart");
    await page.unroute(SAVE_URL);
    await expired(page).getByRole("button", { name: "Dev-Login" }).click();
    await expect(saved(page)).toBeVisible();
  });
});

test.describe("When the connection fails while signing in", () => {
  test("a short outage does not sign anybody out", async ({ page, browserName }) => {
    test.skip(browserName === "webkit", NO_COOKIE_DE);
    await openNewAssignment(page, "start = 1\n", { keepSignedIn: "student" });
    await page.route("**/auth/me", (route) => route.abort(), { times: 1 });
    await page.reload();
    await expect(editorText(page)).toContainText("start");

    // A longer one is named, and asking again helps.
    await page.route("**/auth/me", (route) => route.abort());
    await page.reload();
    await expect(connectionLost(page)).toContainText("Keine Verbindung zum Server", {
      timeout: 20_000,
    });
    await expect(loginBox(page)).toHaveCount(0);
    await page.unroute("**/auth/me");
    await connectionLost(page).getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(editorText(page)).toContainText("start");
  });

  for (const [name, path, request] of [
    ["the start page", "/app", "**/auth/me"],
    ["the start page with a one-time code", `/app#code=${"x".repeat(32)}&next=/app`, "**/auth/exchange"],
    ["a free workshop", "/app/werkstatt/python", "**/auth/me"],
  ] as const) {
    test(`${name} offers no login before it is known who is signed in`, async ({ page }) => {
      await page.route(request, (route) => route.abort());
      await page.goto(path);
      const login = page.getByRole("link", { name: /Schul-Login/ });
      await expect(page.getByText("Anmeldung wird geprüft…")).toBeVisible();
      await expect(login).toHaveCount(0);
      await expect(connectionLost(page)).toBeVisible({ timeout: 20_000 });
      await expect(login).toHaveCount(0);
      await expect(devStudent(page)).toHaveCount(0);
      await page.unroute(request);
      await connectionLost(page).getByRole("button", { name: "Erneut versuchen" }).click();
      await expect(login.first()).toBeVisible();
    });
  }

  test("missing courses do not look like a missing enrolment", async ({ page, browserName }) => {
    test.skip(browserName === "webkit", NO_COOKIE_DE);
    await openNewAssignment(page, "start = 1\n", { keepSignedIn: "student" });
    await page.route("**/api/v2/courses", (route) => route.abort(), { times: 1 });
    await page.reload();
    await expect(page.getByText(/Prüfe die Verbindung/).first()).toBeVisible();
    await expect(page.getByText(/nicht eingeschrieben/)).toHaveCount(0);
    await page.getByRole("button", { name: "Erneut versuchen" }).first().click();
    await expect(editorText(page)).toContainText("start");
  });

  test("courses that cannot be loaded again do not look like a missing enrolment", async ({
    page,
  }) => {
    await openAndSave(page);
    await page.route("**/api/v2/courses", (route) => route.fulfill({ json: [] }));
    await page.reload();
    await devStudent(page).click();
    await expect(page.getByText(/nicht eingeschrieben/)).toBeVisible();
    await page.unroute("**/api/v2/courses");
    await page.route("**/api/v2/courses", (route) => route.abort());
    await page.getByRole("button", { name: "Kurse neu laden" }).click();
    await expect(page.getByText(/Prüfe die Verbindung/).first()).toBeVisible();
    await expect(page.getByText(/nicht eingeschrieben/)).toHaveCount(0);

    // Nor while they are being loaded once more.
    await page.unroute("**/api/v2/courses");
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/v2/courses", async (route) => {
      await answered;
      await route.continue();
    });
    const asked = page.waitForRequest("**/api/v2/courses");
    await page.getByRole("button", { name: "Erneut versuchen" }).first().click();
    await asked;
    await expect(page.getByRole("button", { name: "Erneut versuchen" })).toHaveCount(0);
    await expect(page.getByText(/nicht eingeschrieben/)).toHaveCount(0);
    answer();
    await expect(editorText(page)).toContainText("Astart");
  });

  test("a start from the LMS survives an outage and names an old code", async ({ page }) => {
    await openAndSave(page);
    const login = page.waitForResponse("**/auth/dev-login");
    await page.reload();
    await devStudent(page).click();
    const { accessToken } = (await (await login).json()) as { accessToken: string };
    const target = new URL(page.url()).pathname;
    const code = randomBytes(24).toString("base64url");
    const handoff = await page.request.post("/api/v2/auth/handoff", {
      headers: { authorization: `Bearer ${accessToken}` },
      data: { exchangeToken: code },
    });
    expect(handoff.status()).toBe(204);

    await page.goto("about:blank");
    await page.route("**/auth/exchange", (route) => route.abort(), { times: 1 });
    const start = `/app/dock-handoff#${new URLSearchParams({ code, next: target, course: "1" })}`;
    await page.goto(start);
    await expect(editorText(page)).toContainText("Astart");

    await page.goto("about:blank");
    await page.goto(start);
    await expect(page.getByRole("alert")).toContainText("Öffne die Aufgabe bitte neu aus Moodle.");
  });
});
