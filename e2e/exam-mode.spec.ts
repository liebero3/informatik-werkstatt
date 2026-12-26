import { expect, test, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  trackPageErrors,
} from "./helpers.js";

const COURSE_SLUG = "2026-27/q1-q2-informatik";
const TEACHER = "lehrkraft@preview.local";
const SAVE_URL = "**/api/v2/workspaces/*/files/*";

interface Session {
  readonly get: <T>(url: string) => Promise<T>;
  readonly post: <T>(url: string, data?: Record<string, unknown>) => Promise<T>;
}

/** Signs in with a cookie, so that direct links and reloads keep the session. */
async function logIn(page: Page, username: string, role: "teacher" | "student"): Promise<Session> {
  const login = await page.request.post("/api/v2/auth/dev-login", {
    data: { username, role, mode: "cookie" },
  });
  const { csrfToken } = (await login.json()) as { csrfToken: string };
  return {
    get: async <T>(url: string) => (await (await page.request.get(`/api/v2${url}`)).json()) as T,
    post: async <T>(url: string, data: Record<string, unknown> = {}) => {
      const res = await page.request.post(`/api/v2${url}`, {
        headers: { "x-csrf-token": csrfToken },
        data,
      });
      expect(res.ok(), `${url}: ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    },
  };
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${test.info().workerIndex}`;
}

async function findCourseId(session: Session): Promise<string> {
  const courses = await session.get<{ id: string; slug: string }[]>("/courses");
  return courses.find((course) => course.slug === COURSE_SLUG)!.id;
}

/** Creates an assignment in the demo course and returns the link learners get. */
async function createTask(page: Page, preset: "exam" | "practice") {
  const teacher = await logIn(page, TEACHER, "teacher");
  const name = uniqueName(preset);
  await teacher.post(`/courses/${await findCourseId(teacher)}/assignments`, {
    slug: `e2e/${name}`,
    title: name,
    moduleKind: "python",
    preset,
    instructionsMarkdown: "Gib die Summe aus.",
  });
  return {
    title: name,
    url: `/app/kurs/${encodeURIComponent(COURSE_SLUG)}/${encodeURIComponent(`e2e/${name}`)}`,
  };
}

const banner = (page: Page) => page.getByRole("status", { name: "Prüfungsmodus" });
const editor = (page: Page) => page.locator(".cm-editor .cm-content").first();
const homeButton = (page: Page) => page.getByRole("button", { name: "Startseite", exact: true });
const homeView = (page: Page) => page.locator('header[aria-label="Startseite"]');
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
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Befehl suchen" });
  await search.fill(name);
  await expect(page.getByRole("option", { name })).toHaveCount(offered ? 1 : 0);
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
}

const PRACTICE = "Üben (PRIMM & Parsons) öffnen";
const PAIRING = "Partnerarbeit starten / beitreten";

async function type(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(`\n${text}`, { delay: 0 });
  await expect(editor(page)).toContainText(text);
}

test.describe("Assignments in exam mode (#212)", () => {
  test("a direct link opens the exam view without showing anything else before", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    const task = await createTask(page, "exam");
    await logIn(page, "demo-student", "student");
    await page.setViewportSize(VIEWPORTS.desktop);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/v2/assignments/*/open", async (route) => {
      await held;
      await route.continue();
    });
    // Records every state of the page that offers something to use before the exam banner is there.
    await page.addInitScript(() => {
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
    });

    await page.goto(task.url);
    await expect(page.getByRole("status", { name: "Aufgabe wird geladen…" })).toBeVisible();
    release();
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await expect(banner(page)).not.toContainText("Startseite");
    await expect(editor(page)).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, "seenBeforeExam") as string[])).toEqual([
      "← Zur Startseite",
    ]);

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
    await logIn(page, "demo-student", "student");
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto("/app");
    await expect(homeView(page)).toBeVisible();
    await page.goto(exam.url);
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
    await logIn(page, "demo-student", "student");
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await page.goto(task.url);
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
    await expect(editor(page)).toContainText("# nicht gespeichert");

    await page.unroute(SAVE_URL);
    await unsaved(page).getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(homeView(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app$/);
    await page.goto(task.url);
    await expect(editor(page)).toContainText("# nicht gespeichert");

    // A server that does not answer at all holds nobody back either.
    await page.route(SAVE_URL, () => {});
    await type(page, "# verworfen");
    await goHome(page);
    await unsaved(page).getByRole("button", { name: "Ohne Speichern verlassen" }).click();
    await expect(homeView(page)).toBeVisible();
  });

  test("teachers see the exam view, can try the task and leave it", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await page.goto(task.url);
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
    await page.context().clearCookies();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/v2/auth/exchange", async (route) => {
      await held;
      await route.fulfill({ json: session });
    });
    await page.goto(`/app/dock-handoff#code=e2e&next=${encodeURIComponent(task.url)}`);
    await expect(page.getByRole("status", { name: "Aufgabe wird geladen…" })).toBeVisible();
    await expect(page.getByText(/Bitte melde dich an/)).toHaveCount(0);
    release();
    await expect(banner(page)).toContainText("Klausuraufgabe");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
  });

  test("shared devices store nothing in the browser", async ({ page }) => {
    const task = await createTask(page, "exam");
    await page.context().clearCookies();
    await page.goto(task.url);
    await page.getByLabel(/Gemeinsames Gerät/).first().check();
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
    await expect(banner(page)).toBeVisible();
    await type(page, "# geteilt");
    await assertZeroBrowserStorage(page);
    expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
  });

  test("a running exam locks navigation for the learner until it is handed in", async ({
    page,
  }) => {
    const teacher = await logIn(page, TEACHER, "teacher");
    const exam = await teacher.post<{ id: string }>(
      `/courses/${await findCourseId(teacher)}/exams`,
      {
        title: uniqueName("Klausur"),
        moduleKind: "python",
        durationMinutes: 45,
        startCode: "4821",
      },
    );
    await teacher.post(`/exams/${exam.id}/state`, { state: "running" });
    const learner = await logIn(page, "clara@preview.local", "student");
    const { workspaceId } = await learner.post<{ workspaceId: string }>(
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

    await learner.post(`/exams/${exam.id}/submit`);
    await page.reload();
    await expect(banner(page)).toContainText("Klausur eingefroren");
    await goHome(page);
    await expect(homeView(page)).toBeVisible();
  });
});
