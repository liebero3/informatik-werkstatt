import { expect, test, type Page, type Route } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  trackPageErrors,
} from "./helpers.js";

const COURSE_SLUG = "2026-27/q1-q2-informatik";
const TEACHER = "lehrkraft@preview.local";
const SAVE_URL = "**/api/v2/workspaces/*/files/*";

type Role = "teacher" | "student";

interface Session {
  readonly token: string;
  readonly get: <T>(url: string) => Promise<T>;
  readonly send: <T>(method: "POST" | "PUT" | "PATCH", url: string, data?: object) => Promise<T>;
}

/** Signs in for requests of the test itself; the page stays signed out. */
async function logIn(
  page: Page,
  username: string,
  role: Role,
  mode: "bearer" | "cookie" = "bearer",
): Promise<Session> {
  const login = await page.request.post("/api/v2/auth/dev-login", {
    data: { username, role, mode },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  return {
    token: accessToken,
    get: async <T>(url: string) =>
      (await (await page.request.get(`/api/v2${url}`, { headers })).json()) as T,
    send: async <T>(method: "POST" | "PUT" | "PATCH", url: string, data: object = {}) => {
      const res = await page.request.fetch(`/api/v2${url}`, { method, headers, data });
      expect(res.ok(), `${url}: ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    },
  };
}

/**
 * Signs the page in with the cookie, so that links and reloads find the session. WebKit never sends
 * a `Secure` cookie to http://127.0.0.1; there the page's requests carry the same session as a
 * bearer token instead, while the app still knows of none.
 */
async function logInPage(page: Page, username: string): Promise<Session> {
  const session = await logIn(page, username, "student", "cookie");
  await page.goto("/app");
  const isCookieSent = await page.evaluate(async () => (await fetch("/api/v2/auth/me")).ok);
  if (!isCookieSent) {
    await page.route("**/api/v2/**", (route) =>
      route.fallback({
        headers: { ...route.request().headers(), authorization: `Bearer ${session.token}` },
      }),
    );
  }
  return session;
}

/** Opens a link signed out and signs in there; the session ends with the next page load. */
async function openAndLogIn(page: Page, url: string, role: Role = "student"): Promise<void> {
  await page.goto(url);
  await page
    .getByRole("button", { name: role === "teacher" ? "Dev: Lehrkraft" : "Dev: Schüler", exact: true })
    .click();
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${test.info().workerIndex}`;
}

async function findCourseId(session: Session): Promise<string> {
  const courses = await session.get<{ id: string; slug: string }[]>("/courses");
  return courses.find((course) => course.slug === COURSE_SLUG)!.id;
}

/** Creates an assignment in the demo course and returns the link learners get. */
async function createTask(page: Page, preset: "exam" | "practice", details: object = {}) {
  const teacher = await logIn(page, TEACHER, "teacher");
  const name = uniqueName(preset);
  const { id } = await teacher.send<{ id: string }>(
    "POST",
    `/courses/${await findCourseId(teacher)}/assignments`,
    {
      slug: `e2e/${name}`,
      title: name,
      moduleKind: "python",
      preset,
      instructionsMarkdown: "Gib die Summe aus.",
      ...details,
    },
  );
  return {
    title: name,
    url: `/app/kurs/${encodeURIComponent(COURSE_SLUG)}/${encodeURIComponent(`e2e/${name}`)}`,
    archive: async () => {
      const { updatedAt } = await teacher.get<{ updatedAt: string }>(`/assignments/${id}`);
      await teacher.send("PATCH", `/assignments/${id}`, {
        expectedUpdatedAt: updatedAt,
        visibility: "archived",
      });
    },
  };
}

const banner = (page: Page) => page.getByRole("status", { name: "Prüfungsmodus" });
const editor = (page: Page) => page.locator(".cm-editor .cm-content").first();
const homeButton = (page: Page) => page.getByRole("button", { name: "Startseite", exact: true });
const homeView = (page: Page) => page.locator('header[aria-label="Startseite"]');
const saveStatus = (page: Page) => page.getByRole("contentinfo", { name: "Statusleiste" });
const unsaved = (page: Page) => page.getByRole("alert", { name: "Noch nicht gespeichert" });

/** In narrow windows the start page is in the overflow menu. */
async function goHome(page: Page): Promise<void> {
  if (!(await homeButton(page).isVisible())) {
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
  }
  await homeButton(page)
    .or(page.getByRole("menuitem", { name: "Startseite", exact: true }))
    .first()
    .click();
}

/** Looks a command up in the palette, where the exam view leaves out what it forbids. */
async function expectCommand(page: Page, name: string, offered: boolean): Promise<void> {
  // The loading view has no palette yet.
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Befehl suchen" });
  await search.fill(name);
  await expect(page.getByRole("option", { name })).toHaveCount(offered ? 1 : 0);
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
}

/** Chooses a task in the command palette. */
async function chooseTask(page: Page, title: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Befehl suchen" }).fill(title);
  await expect(page.getByRole("option", { name: title })).toBeVisible();
  await page.keyboard.press("Enter");
}

const PRACTICE = "Üben (PRIMM & Parsons) öffnen";
const PAIRING = "Partnerarbeit starten / beitreten";

async function type(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(`\n${text}`, { delay: 0 });
  await expect(editor(page)).toContainText(text);
}

/**
 * Records everything the page offers for use, by default from its first moment on. The returned function gives
 * what was there before the exam banner.
 */
async function recordBeforeExam(
  page: Page,
  from: "page start" | "now" = "page start",
): Promise<() => Promise<string[]>> {
  const record = () => {
    const seen: string[] = [];
    Object.assign(window, { seenBeforeExam: seen });
    new MutationObserver(() => {
      if (document.querySelector('[aria-label="Prüfungsmodus"]') !== null) {
        return;
      }
      for (const el of document.querySelectorAll("button, a, .cm-editor, [role=tab]")) {
        const label = el.matches(".cm-editor") ? "editor" : (el.textContent ?? "").trim();
        if (!seen.includes(label)) {
          seen.push(label);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  };
  await (from === "now" ? page.evaluate(record) : page.addInitScript(record));
  return () => page.evaluate(() => Reflect.get(window, "seenBeforeExam") as string[]);
}

/** Holds matching requests back until the returned function is called. */
async function hold(page: Page, url: string): Promise<() => void> {
  const held = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    await held.promise;
    await route.fallback();
  });
  return held.resolve;
}

const refuseSave = (route: Route) => route.fulfill({ status: 503, json: {} });

/**
 * Ends the server error of `refuseSave` and tries to leave again. Saves are held back until the
 * click, because the automatic retry could otherwise settle the question before it.
 */
async function tryAgainWithServerUp(page: Page): Promise<void> {
  const release = await hold(page, SAVE_URL);
  await page.unroute(SAVE_URL, refuseSave);
  await unsaved(page).getByRole("button", { name: "Erneut versuchen" }).click();
  release();
}

const OPEN_URL = "**/api/v2/assignments/*/open";
const loadingView = (page: Page) => page.getByRole("status", { name: "Aufgabe wird geladen…" });

test.describe("Assignments in exam mode (#212)", () => {
  test("a direct link opens the exam view without showing anything else before", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    const task = await createTask(page, "exam");
    await logInPage(page, "demo-student");
    await page.setViewportSize(VIEWPORTS.desktop);
    const release = await hold(page, OPEN_URL);
    const seenBeforeExam = await recordBeforeExam(page);

    await page.goto(task.url);
    await expect(loadingView(page)).toBeVisible();
    release();
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expect(banner(page)).not.toContainText("Startseite");
    await expect(editor(page)).toBeVisible();
    expect(await seenBeforeExam()).toEqual(["← Zur Startseite"]);

    await expectCommand(page, PRACTICE, false);
    await expectCommand(page, PAIRING, false);
    await expectCommand(page, "Zur Startseite wechseln", true);

    await page.reload();
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expectCommand(page, PRACTICE, false);
    expect(pageErrors).toEqual([]);
  });

  test("learners can leave, return with the browser and switch tasks without losing text", async ({
    page,
  }) => {
    const exam = await createTask(page, "exam");
    const practice = await createTask(page, "practice");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, exam.url);
    await expect(banner(page)).toBeVisible();

    await type(page, "# vor der Startseite");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app$/);

    await page.goBack();
    await expect(banner(page)).toBeVisible();
    await expect(editor(page)).toContainText("# vor der Startseite");
    await type(page, "# vor Vorwärts");
    await page.goForward();
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toContainText("# vor Vorwärts");

    await type(page, "# vor dem Wechsel");
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Befehl suchen" }).fill(practice.title);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(practice.url);
    await expect(banner(page)).toHaveCount(0);
    await expectCommand(page, PRACTICE, true);
    await expectCommand(page, PAIRING, true);

    await page.goBack();
    await expect(banner(page)).toBeVisible();
    await expectCommand(page, PRACTICE, false);
    await expect(editor(page)).toContainText("# vor dem Wechsel");
  });

  test("text that cannot be saved keeps the task open until the learner decides", async ({
    page,
  }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(banner(page)).toBeVisible();

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503, json: {} }));
    await type(page, "# nicht gespeichert");
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    await expect(editor(page)).toContainText("# nicht gespeichert");
    await assertNoHorizontalOverflow(page, "blocked leave on a phone");

    // The same for the browser's own buttons, and the address stays that of the open task.
    await page.goForward();
    await expect(unsaved(page)).toBeVisible();
    await expect(page).toHaveURL(task.url);
    await unsaved(page).getByRole("button", { name: "Hier bleiben" }).click();
    await expect(unsaved(page)).toHaveCount(0);
    await expect(editor(page)).toContainText("# nicht gespeichert");

    // Once the text is saved after all, nothing claims the opposite any more.
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    await page.unroute(SAVE_URL);
    await type(page, "# doch gespeichert");
    await expect(unsaved(page)).toHaveCount(0);
    await expect(banner(page)).toBeVisible();

    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app$/);
    await page.goBack();
    await expect(editor(page)).toContainText("# nicht gespeichert");
    await expect(editor(page)).toContainText("# doch gespeichert");
  });

  test("trying again sends a new request when the server never answered the first one", async ({
    page,
  }) => {
    const task = await createTask(page, "exam");
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    await page.route(SAVE_URL, () => {}, { times: 1 });
    await type(page, "# zweiter Versuch");
    await goHome(page);
    await unsaved(page).getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toContainText("# zweiter Versuch");
  });

  test("a slow save that arrives after all settles the question and the status", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    const release = await hold(page, SAVE_URL);
    // Leaving joins the autosave that is already on its way.
    const autosave = page.waitForRequest((request) => request.method() === "PUT");
    await type(page, "# langsam");
    await autosave;
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    release();
    await expect(unsaved(page)).toHaveCount(0);
    await expect(saveStatus(page)).toContainText("Gespeichert");
    await expect(editor(page)).toContainText("# langsam");
  });

  test("the status keeps naming a file that is not saved while another one is", async ({ page }) => {
    const task = await createTask(page, "practice", {
      moduleKind: "java",
      starterFiles: [
        { path: "Main.java", content: "public class Main {}\n" },
        { path: "Hilfe.java", content: "class Hilfe {}\n" },
      ],
    });
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await page.getByRole("tab", { name: /Hilfe\.java/ }).click();
    await page.route(SAVE_URL, (route) =>
      route.request().postData()?.includes("class Hilfe")
        ? route.fulfill({ status: 503, json: {} })
        : route.fallback(),
    );
    await type(page, "// offen");
    await expect(saveStatus(page)).toContainText("Speicherfehler");
    await page.getByRole("tab", { name: /Main\.java/ }).click();
    const saved = page.waitForResponse(
      (response) => response.request().method() === "PUT" && response.ok(),
    );
    await type(page, "// fertig");
    await saved;
    await expect(saveStatus(page)).toContainText("Speicherfehler");
  });

  for (const answer of ["error", "none"] as const) {
    test(`leaving without saving sends nothing more (${answer === "error" ? "server error" : "no answer"})`, async ({
      page,
    }) => {
      const task = await createTask(page, "exam");
      await openAndLogIn(page, task.url);
      await expect(banner(page)).toBeVisible();
      let isServerUp = false;
      await page.route(SAVE_URL, async (route) => {
        if (isServerUp) {
          await route.fallback();
        } else if (answer === "error") {
          await route.fulfill({ status: 503, json: {} });
        }
      });
      await type(page, "# verworfen");
      await goHome(page);
      await expect(unsaved(page)).toBeVisible();

      isServerUp = true;
      const saves: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "PUT") {
          saves.push(request.url());
        }
      });
      await unsaved(page).getByRole("button", { name: "Ohne Speichern verlassen" }).click();
      await expect(homeView(page)).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      await page.goBack();
      await expect(editor(page)).toBeVisible();
      await expect(editor(page)).not.toContainText("# verworfen");
      expect(saves).toEqual([]);

      await type(page, "# neu begonnen");
      await goHome(page);
      await expect(homeView(page)).toBeVisible();
      await page.goBack();
      await expect(editor(page)).toContainText("# neu begonnen");
      await expect(editor(page)).not.toContainText("# verworfen");
    });
  }

  test("every way out of a task keeps text that is not saved", async ({ page }) => {
    const exam = await createTask(page, "exam");
    const practice = await createTask(page, "practice");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, exam.url);
    await expect(banner(page)).toBeVisible();
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(banner(page)).toBeVisible();

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503, json: {} }));
    let openedTasks = 0;
    page.on("request", (request) => {
      openedTasks += request.url().endsWith("/open") ? 1 : 0;
    });
    await type(page, "# bleibt da");
    // Topic focus & exam priority (#162/#212): foreign quickstart modules are hidden in exams.
    await expect(page.getByRole("region", { name: "Schnellstart-Module" })).toHaveCount(0);
    const drawer = page.getByRole("region", { name: "Kurse und Aufgaben" });
    const ways: Record<string, () => Promise<unknown>> = {
      "start page": () => goHome(page),
      "browser button": () => page.goForward(),
      "other task": () => drawer.getByRole("button", { name: practice.title }).click(),
      logout: () => page.getByRole("button", { name: "Abmelden", exact: true }).click(),
    };
    for (const [name, leave] of Object.entries(ways)) {
      await test.step(name, async () => {
        await leave();
        await expect(unsaved(page)).toBeVisible();
        await expect(page).toHaveURL(exam.url);
        await unsaved(page).getByRole("button", { name: "Hier bleiben" }).click();
        await expect(unsaved(page)).toHaveCount(0);
        await expect(editor(page)).toContainText("# bleibt da");
      });
    }
    // The task that is already open is no way out.
    await drawer.getByRole("button", { name: exam.title }).click();
    await expect(unsaved(page)).toHaveCount(0);
    await expect(editor(page)).toContainText("# bleibt da");
    expect(openedTasks).toBe(0);
  });

  test("coming back to the open task before it was left changes nothing", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(banner(page)).toBeVisible();

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503, json: {} }));
    const release = await hold(page, SAVE_URL);
    const saving = page.waitForRequest((request) => request.method() === "PUT");
    await type(page, "# hin und her");
    await page.goForward();
    await saving;
    await page.goBack();
    release();
    await expect(page.getByText("Speicherfehler").first()).toBeVisible();
    await expect(unsaved(page)).toHaveCount(0);

    // Neither does jumping to a place within the page.
    await page.evaluate(() => {
      window.location.hash = "abschnitt";
    });
    await page.goBack();
    await expect(page).toHaveURL(task.url);
    await expect(unsaved(page)).toHaveCount(0);
    await expect(editor(page)).toContainText("# hin und her");

    await page.unroute(SAVE_URL);
    await type(page, "# weiter");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toContainText("# hin und her");
    await expect(editor(page)).toContainText("# weiter");
  });

  test("a discarded text is gone even if the next address shows the same task", async ({
    page,
  }) => {
    const task = await createTask(page, "exam");
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    const learner = await logIn(page, "demo-student", "student");
    const workspaces = await learner.get<{ id: string; title: string }[]>("/workspaces");
    const { id } = workspaces.find((workspace) => workspace.title === task.title)!;
    const visit = (url: string) =>
      page.evaluate((target) => {
        window.history.pushState(null, "", target);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, url);
    await visit(`/app/workspace/${id}`);
    await expect(editor(page)).toBeVisible();

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503, json: {} }));
    await type(page, "# verworfen");
    await visit(`/app/workspace/${id}?collab=join`);
    await unsaved(page).getByRole("button", { name: "Ohne Speichern verlassen" }).click();
    await expect(unsaved(page)).toHaveCount(0);
    await expect(editor(page)).not.toContainText("# verworfen");

    await page.unroute(SAVE_URL);
    const saved = page.waitForResponse((response) => response.request().method() === "PUT");
    await type(page, "# danach");
    expect((await (await saved).json()) as object).toMatchObject({ outcome: "saved" });
  });

  test("the browser's buttons work with every spelling of an address", async ({ page }) => {
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto("/app/frei/python");
    await expect(editor(page)).toBeVisible();
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app\/frei\/python$/);
    await page.goForward();
    await expect(homeView(page)).toBeVisible();
  });

  test("taking a file from the history does not replace text that is not saved", async ({
    page,
  }) => {
    const task = await createTask(page, "practice");
    await openAndLogIn(page, task.url);
    await expect(editor(page)).toBeVisible();
    const learner = await logIn(page, "demo-student", "student");
    const workspaces = await learner.get<{ id: string; title: string }[]>("/workspaces");
    const { id } = workspaces.find((workspace) => workspace.title === task.title)!;
    await learner.send("POST", `/workspaces/${id}/snapshots`, { label: "Stand 1" });

    await page.route(SAVE_URL, refuseSave);
    await type(page, "# noch offen");
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Verlauf");
    await page.getByRole("option", { name: "Verlauf / Snapshots öffnen" }).click();
    const history = page.getByRole("dialog");
    await history.getByRole("button", { name: "Als Kopie übernehmen" }).click();
    await history.getByRole("button", { name: "Kopie jetzt anlegen" }).click();
    await expect(page.getByText(/Kopie angelegt/).first()).toBeVisible();
    await expect(unsaved(page)).toBeVisible();

    await tryAgainWithServerUp(page);
    await expect(homeView(page)).toBeVisible();
    const { files } = await learner.get<{ files: { path: string; content: string }[] }>(
      `/workspaces/${id}`,
    );
    expect(files).toHaveLength(2);
    expect(files.find((file) => file.path === "main.py")?.content).toContain("# noch offen");
  });

  test("the question disappears together with the file that was not saved", async ({ page }) => {
    const task = await createTask(page, "practice", { moduleKind: "java" });
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await expect(editor(page)).toBeVisible();
    const learner = await logIn(page, "demo-student", "student");
    const workspaces = await learner.get<{ id: string; title: string }[]>("/workspaces");
    const { id } = workspaces.find((workspace) => workspace.title === task.title)!;
    await learner.send("POST", `/workspaces/${id}/files`, {
      path: "Hilfe.java",
      content: "class Hilfe {}",
      mimeType: "text/x-java-source",
    });
    await openAndLogIn(page, task.url);
    await page.getByRole("tab", { name: /Hilfe\.java/ }).click();
    await expect(editor(page)).toContainText("class Hilfe");

    await page.route(SAVE_URL, (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({ status: 503, json: {} })
        : route.fallback(),
    );
    await type(page, "// nicht gespeichert");
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    await page.getByRole("button", { name: "Hilfe.java löschen" }).click();
    await page
      .getByRole("region", { name: "Datei löschen bestätigen" })
      .getByRole("button", { name: "Bestätigen" })
      .click();
    await expect(page.getByRole("tab", { name: /Hilfe\.java/ })).toHaveCount(0);
    await expect(unsaved(page)).toHaveCount(0);
  });

  test("logging out saves the last changes first", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    await type(page, "# kurz vor dem Abmelden");
    await page.getByRole("button", { name: "Abmelden", exact: true }).click();
    await expect(homeView(page)).toBeVisible();
    await openAndLogIn(page, task.url);
    await expect(editor(page)).toContainText("# kurz vor dem Abmelden");
  });

  test("the state of the save decides whether leaving asks", async ({ page, context }) => {
    const task = await createTask(page, "exam");
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toBeVisible();
    const learner = await logIn(page, "demo-student", "student");
    const workspaces = await learner.get<{ id: string; title: string }[]>("/workspaces");
    const { id } = workspaces.find((workspace) => workspace.title === task.title)!;

    await test.step("being saved: waits and leaves", async () => {
      const release = await hold(page, SAVE_URL);
      const saving = page.waitForRequest((request) => request.method() === "PUT");
      await type(page, "# unterwegs");
      await saving;
      await goHome(page);
      await expect(banner(page)).toBeVisible();
      release();
      await expect(homeView(page)).toBeVisible();
      await page.unroute(SAVE_URL);
      await page.goBack();
      await expect(editor(page)).toContainText("# unterwegs");
    });

    await test.step("offline: asks, and saves on its own once the connection is back", async () => {
      await type(page, "# ohne Netz");
      await context.setOffline(true);
      await goHome(page);
      await expect(unsaved(page)).toBeVisible();
      await context.setOffline(false);
      await expect(unsaved(page)).toHaveCount(0);
      await expect(editor(page)).toContainText("# ohne Netz");
      await goHome(page);
      await expect(homeView(page)).toBeVisible();
      await page.goBack();
      await expect(editor(page)).toContainText("# ohne Netz");
    });

    await test.step("changed elsewhere: asks, because the text is in no version of the task", async () => {
      const [file] = (await learner.get<{ files: { id: string; version: number }[] }>(
        `/workspaces/${id}`,
      )).files;
      await learner.send("PUT", `/workspaces/${id}/files/${file!.id}`, {
        content: "# anderes Gerät",
        expectedVersion: file!.version,
        clientSessionId: "other-device",
        clientSeq: 1,
        isKeepalive: false,
      });
      await type(page, "# nur hier");
      await goHome(page);
      await page.getByRole("dialog").getByRole("button", { name: "Später entscheiden" }).last().click();
      await expect(unsaved(page)).toContainText("an anderer Stelle geändert");
      await expect(unsaved(page).getByRole("button", { name: "Erneut versuchen" })).toHaveCount(0);
      await expect(editor(page)).toContainText("# nur hier");
      await unsaved(page).getByRole("button", { name: "Ohne Speichern verlassen" }).click();
      await expect(homeView(page)).toBeVisible();
      await page.goBack();
      await expect(editor(page)).toContainText("# anderes Gerät");
    });

    await test.step("handed in meanwhile: the server keeps the late text, nothing to decide", async () => {
      await page.route(SAVE_URL, (route) =>
        route.fulfill({
          status: 423,
          json: {
            outcome: "exam_late_save",
            version: 1,
            contentSha256: "a".repeat(64),
            showcaseOptOut: false,
          },
        }),
      );
      await type(page, "# zu spät");
      await goHome(page);
      await expect(homeView(page)).toBeVisible();
    });
  });

  test("a task that opens slowly does not replace what was chosen after it", async ({ page }) => {
    const exam = await createTask(page, "exam");
    const practice = await createTask(page, "practice");
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, exam.url);
    await expect(banner(page)).toBeVisible();
    const release = await hold(page, OPEN_URL);
    const opening = page.waitForRequest((request) => request.url().endsWith("/open"));
    await page
      .getByRole("region", { name: "Kurse und Aufgaben" })
      .getByRole("button", { name: practice.title })
      .click();
    await opening;
    await page.getByRole("button", { name: /Startseite$/ }).first().click();
    await expect(homeView(page)).toBeVisible();
    const opened = page.waitForResponse((response) => response.url().endsWith("/open"));
    release();
    await opened;
    await expect(page).toHaveURL(/\/app$/);
    await expect(homeView(page)).toBeVisible();
  });

  test("an archived exam still opens for those who worked on it and tells the others", async ({
    page,
  }) => {
    const worked = await createTask(page, "exam");
    const untouched = await createTask(page, "exam");
    const practice = await createTask(page, "practice");
    await logInPage(page, "demo-student");
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto(worked.url);
    await expect(banner(page)).toBeVisible();
    await type(page, "# vor dem Archivieren");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
    await page.goto(practice.url);
    await expect(editor(page)).toBeVisible();
    await worked.archive();
    await untouched.archive();

    // The list on the page is older than the archive, so it still offers the task.
    const refusal = page.getByText(/Diese Aufgabe ist archiviert/).first();
    await chooseTask(page, untouched.title);
    await expect(refusal).toBeVisible();
    await expect(page).toHaveURL(untouched.url);
    await expect(loadingView(page)).toHaveCount(0);
    await expect(editor(page)).toHaveCount(0);
    await page.goto(untouched.url);
    await expect(refusal).toBeVisible();

    await page.goto(practice.url);
    await expectCommand(page, worked.title, false);
    await page.goto(worked.url);
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expect(editor(page)).toContainText("# vor dem Archivieren");
  });

  test("read-only files in an exam stay readable and do not get in the way of leaving", async ({
    page,
  }) => {
    const task = await createTask(page, "exam", {
      moduleKind: "java",
      starterFiles: [
        { path: "Zahl.java", content: "class Zahl { int wert = 21; }", mode: "readonly" },
        { path: "Main.java", content: "public class Main {}\n" },
        { path: "GeheimTest.java", content: "class GeheimTest { @Test void probe() { Assertions.assertEquals(21, new Zahl().wert); } }", mode: "hidden" },
      ],
    });
    await page.setViewportSize(VIEWPORTS.desktop);
    await openAndLogIn(page, task.url);
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expect(editor(page)).toContainText("public class Main");
    await expect(page.getByText(/GeheimTest/)).toHaveCount(0);
    await page.route(SAVE_URL, refuseSave);
    await type(page, "// eigener Text");

    await page.getByRole("tab", { name: /Zahl\.java/ }).click();
    const note = page.getByRole("note", { name: "Schreibgeschützte Datei" });
    await expect(note).toContainText("gehört zur Aufgabe");
    await expect(page.locator('.cm-content[aria-readonly="true"]')).toHaveCount(1);
    await goHome(page);
    await expect(unsaved(page)).toBeVisible();
    await expect(note).toBeVisible();
    await note.getByRole("button", { name: "Zu meiner Datei" }).click();
    await expect(editor(page)).toContainText("// eigener Text");

    await tryAgainWithServerUp(page);
    await expect(homeView(page)).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toContainText("// eigener Text");
  });

  test("hints belong to the practice task and are gone in the exam", async ({ page }) => {
    const hints = [{ level: 1, title: "Denkanstoß", body: "Lies die Aufgabe noch einmal." }];
    const exam = await createTask(page, "exam", { hints });
    const practice = await createTask(page, "practice", { hints });
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await openAndLogIn(page, practice.url);
    await expect(editor(page)).toBeVisible();
    const practiceTab = page
      .locator('nav[aria-label="Ansicht wechseln"]')
      .getByRole("tab", { name: "Üben" });
    const taskHints = page.getByRole("region", { name: "Hilfen zu dieser Aufgabe" });
    await practiceTab.click();
    await expect(taskHints).toBeVisible();

    await chooseTask(page, exam.title);
    await expect(banner(page)).toBeVisible();
    await expect(editor(page)).toBeVisible();
    await expect(taskHints).toHaveCount(0);
    await expect(practiceTab).toHaveCount(0);
    await page.goBack();
    await practiceTab.click();
    await expect(taskHints).toBeVisible();
  });

  test("teachers see the exam view, can try the task and leave it", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await openAndLogIn(page, task.url, "teacher");
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await type(page, "print(20 + 22)");
    await page.getByRole("button", { name: /^Ausführen/ }).first().click();
    await expect(page.getByText("42", { exact: true }).first()).toBeVisible();
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
  });

  test("a start from the LMS opens the exam view and can be left", async ({ page }) => {
    const task = await createTask(page, "exam");
    const learner = await page.request.post("/api/v2/auth/dev-login", {
      data: { username: "demo-student", role: "student" },
    });
    const session = await learner.json();
    await page.route("**/api/v2/auth/exchange", (route) => route.fulfill({ json: session }));
    const release = await hold(page, "**/api/v2/auth/exchange");
    const seenBeforeExam = await recordBeforeExam(page);
    await page.goto(`/app/dock-handoff#code=e2e&next=${encodeURIComponent(task.url)}`);
    await expect(loadingView(page)).toBeVisible();
    release();
    await expect(banner(page)).toContainText("Klausuraufgabe");
    expect(await seenBeforeExam()).toEqual(["← Zur Startseite"]);
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
  });

  test("shared devices store nothing in the browser", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.goto(task.url);
    await page.getByLabel(/Gemeinsames Gerät/).first().check();
    const release = await hold(page, OPEN_URL);
    const seenBeforeExam = await recordBeforeExam(page, "now");
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
    // Signed in on the link: the loading view follows, not the start page with its old notice.
    await expect(loadingView(page)).toBeVisible();
    release();
    await expect(banner(page)).toBeVisible();
    expect(await seenBeforeExam()).toEqual(["← Zur Startseite"]);
    await type(page, "# geteilt");
    await assertZeroBrowserStorage(page);
    expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
  });

  test("the browser's buttons work as soon as the start page is there", async ({ page }) => {
    const task = await createTask(page, "exam");
    await logInPage(page, "demo-student");
    await page.addInitScript((target) => {
      new MutationObserver((_changes, observer) => {
        if (document.querySelector('header[aria-label="Startseite"]') !== null) {
          observer.disconnect();
          window.history.pushState(null, "", target);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
      }).observe(document, { childList: true, subtree: true });
    }, task.url);
    await page.goto("/app");
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expect(page).toHaveURL(task.url);
  });

  test("a running exam locks navigation for the learner until it is handed in", async ({
    page,
  }) => {
    const teacher = await logIn(page, TEACHER, "teacher");
    const exam = await teacher.send<{ id: string }>(
      "POST",
      `/courses/${await findCourseId(teacher)}/exams`,
      {
        title: uniqueName("Klausur"),
        moduleKind: "python",
        durationMinutes: 45,
        startCode: "4821",
      },
    );
    await teacher.send("POST", `/exams/${exam.id}/state`, { state: "running" });
    const learner = await logInPage(page, "clara@preview.local");
    const { workspaceId } = await learner.send<{ workspaceId: string }>(
      "POST",
      `/exams/${exam.id}/enter`,
      { startCode: "4821" },
    );
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto("/app");
    await expect(homeView(page)).toBeVisible();
    const url = `/app/workspace/${workspaceId}`;
    await page.evaluate((target) => {
      window.history.pushState(null, "", target);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, url);
    await expect(banner(page)).toContainText("Prüfungsmodus aktiv");
    await expect(banner(page)).toContainText("Startseite");
    await expect(editor(page)).toBeVisible();
    await expect(homeButton(page)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(url);
    await expect(banner(page)).toBeVisible();

    // Not even in the moment in which the exam gets into the page, before it is painted.
    await page.addInitScript(() => {
      new MutationObserver((_changes, observer) => {
        const shown = document.querySelector('[aria-label="Prüfungsmodus"]');
        if (shown?.textContent?.includes("Prüfungsmodus aktiv") === true) {
          observer.disconnect();
          window.history.pushState(null, "", "/app");
          window.dispatchEvent(new PopStateEvent("popstate"));
          Object.assign(window, { wentBackAt: window.location.pathname });
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "wentBackAt"))).toBe(url);
    await expect(editor(page)).toBeVisible();
    await expect(banner(page)).toBeVisible();
    await expect(page).toHaveURL(url);

    await learner.send("POST", `/exams/${exam.id}/submit`);
    await page.reload();
    await expect(banner(page)).toContainText("Klausur eingefroren");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
  });
});
