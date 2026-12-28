import { expect, test, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow, trackPageErrors, VIEWPORTS } from "./helpers.js";

const COURSE_SLUG = "2026-27/q1-q2-informatik";
const TEACHER = "lehrkraft@preview.local";

type Headers = Record<string, string>;

async function logIn(page: Page, username: string, role: "teacher" | "student"): Promise<Headers> {
  const res = await page.request.post("/api/v2/auth/dev-login", {
    data: { username, role, mode: "bearer" },
  });
  return { authorization: `Bearer ${((await res.json()) as { accessToken: string }).accessToken}` };
}

async function post(page: Page, headers: Headers, url: string, data: object = {}) {
  const res = await page.request.post(`/api/v2${url}`, { headers, data });
  expect(res.ok(), `${url}: ${res.status()}`).toBe(true);
  return (await res.json()) as { id: string };
}

interface Submission {
  readonly workspaceId: string;
  studentLabel: string;
  readonly score?: number | null;
  readonly feedback: readonly { readonly body: string }[];
}

/** An assignment of its own in the shared course, opened by Anna and Ben. */
async function createSubmissions(page: Page) {
  const teacher = await logIn(page, TEACHER, "teacher");
  const courses = (await (
    await page.request.get("/api/v2/courses", { headers: teacher })
  ).json()) as { id: string; slug: string; title: string }[];
  const course = courses.find(({ slug }) => slug === COURSE_SLUG)!;
  const title = `Warteschlange ${Date.now()}-${test.info().workerIndex}`;
  const assignment = await post(page, teacher, `/courses/${course.id}/assignments`, {
    slug: `e2e/${title.toLowerCase().replace(" ", "-")}`,
    title,
    moduleKind: "java",
    starterFiles: [{ path: "Main.java", content: "public class Main {}" }],
  });
  const names = new Map<string, string>();
  for (const name of ["Anna", "Ben"]) {
    const student = await logIn(page, `${name.toLowerCase()}@preview.local`, "student");
    names.set((await post(page, student, `/assignments/${assignment.id}/open`)).id, name);
  }
  // Other tests sign the same accounts in and rename them meanwhile.
  await page.route("**/submissions?*blind=0", async (route) => {
    const response = await route.fetch();
    const list = (await response.json()) as Submission[];
    for (const submission of list) {
      submission.studentLabel = names.get(submission.workspaceId) ?? submission.studentLabel;
    }
    await route.fulfill({ response, json: list });
  });
  return {
    course,
    assignment,
    read: async () =>
      (await (
        await page.request.get(
          `/api/v2/courses/${course.id}/submissions?assignmentId=${assignment.id}`,
          { headers: teacher },
        )
      ).json()) as Submission[],
  };
}

async function openTab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name }).click();
}

/** For what is behind „Mehr“ in every window size. */
async function openFromMore(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: /^Mehr/ }).click();
  await page.getByRole("dialog").getByRole("button", { name }).click();
}

const openOralExam = (page: Page) => openFromMore(page, "Kurzgespräch");

async function openCockpit(page: Page, courseId: string, assignmentId: string): Promise<void> {
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await signInToCockpit(page, courseId, assignmentId);
}

/** Signs in on the page as it is and selects the assignment there. */
async function signInToCockpit(page: Page, courseId: string, assignmentId: string): Promise<void> {
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
  await openTab(page, "SpeedGrader");
  await page.getByLabel("Kurs für SpeedGrader").selectOption(courseId);
  await page.getByLabel("Aufgabe filtern").selectOption(assignmentId);
}

const comment = (page: Page) => page.getByLabel("Feedback-Kommentar");
const points = (page: Page) => page.getByPlaceholder("Punkte (optional)");
const heading = (page: Page, name: string) => page.locator("strong", { hasText: name });

/** The server refuses the feedback once, because the session has ended. */
async function saveWithExpiredSession(page: Page) {
  await page.route(
    "**/feedback",
    (route) =>
      route.fulfill({
        status: 401,
        json: { code: "unauthorized", message: "Invalid or expired session token" },
      }),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Feedback speichern" }).click();
  const expired = page.getByRole("alert");
  await expect(expired).toContainText("Deine Anmeldung ist abgelaufen");
  return expired;
}

test.describe("Grading keeps drafts with the right learner", () => {
  // A list may still be on its way through the route above when a test is done.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

  test("a comment stays with its submission while moving on, changing tabs and signing in again", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.tabletLandscape);
    const { course, assignment, read } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);

    await expect(heading(page, "Anna (1 / 2)")).toBeVisible();
    await comment(page).fill("Nur für Anna");
    await points(page).fill("7");
    await page.getByLabel("Bewertungsstatus").selectOption("needs_revision");
    await page.getByRole("button", { name: "Weiter (j)" }).click();

    await expect(heading(page, "Ben (2 / 2)")).toBeVisible();
    await expect(comment(page)).toHaveValue("");
    await expect(points(page)).toHaveValue("");
    await expect(page.getByLabel("Bewertungsstatus")).toHaveValue("reviewed");
    await comment(page).fill("Nur für Ben");

    // Another tab and back: same learner, same text.
    await openTab(page, "Unterricht");
    await openTab(page, "SpeedGrader");
    await expect(heading(page, "Ben (2 / 2)")).toBeVisible();
    await expect(comment(page)).toHaveValue("Nur für Ben");

    // Unsaved texts are listed and one tap away.
    const drafts = page.getByRole("group", { name: "Nicht gespeicherte Entwürfe" });
    await assertNoHorizontalOverflow(page, "SpeedGrader with drafts");
    await drafts.getByRole("button", { name: "Anna" }).click();
    await expect(comment(page)).toHaveValue("Nur für Anna");

    // The session ends: the text stays on screen, signing in again goes on from there.
    const expired = await saveWithExpiredSession(page);
    await expect(page.getByText("Invalid or expired")).toHaveCount(0);
    await expect(comment(page)).toHaveValue("Nur für Anna");
    await expired.getByRole("button", { name: "Dev-Login" }).click();
    await expect(expired).toHaveCount(0);
    await expect(comment(page)).toHaveValue("Nur für Anna");

    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Feedback gespeichert.")).toBeVisible();
    await expect(comment(page)).toHaveValue("");
    await expect(drafts.getByRole("button")).toHaveText(["Ben"]);
    expect(
      (await read()).map(({ score, feedback }) => [score ?? null, feedback.map(({ body }) => body)]),
    ).toEqual([
      [7, ["Nur für Anna"]],
      [null, []],
    ]);

    // Signing out asks first; afterwards nothing is left for the next person.
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.getByRole("button", { name: "Abmelden" }).click();
    await drafts.getByRole("button", { name: "Ben" }).click();
    await expect(comment(page)).toHaveValue("Nur für Ben");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByText("Abgemeldet.")).toBeVisible();
    // Loading the page again would clear everything anyway.
    await signInToCockpit(page, course.id, assignment.id);
    await expect(heading(page, "Anna (1 / 2)")).toBeVisible();
    await expect(drafts).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("after signing in in another tab, grading goes on with the same text", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Leerfall fehlt");
    const expired = await saveWithExpiredSession(page);
    await expect(expired.getByRole("link", { name: "Schul-Login" })).toHaveAttribute(
      "target",
      "_blank",
    );

    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect(expired).toContainText("Du bist noch nicht angemeldet");
    await expect(comment(page)).toHaveValue("Leerfall fehlt");

    // Stands for the session cookie of the other tab; WebKit keeps none without HTTPS.
    const teacher = await logIn(page, "demo-teacher", "teacher");
    await page.route("**/api/v2/**", (route) =>
      route.fallback({ headers: { ...route.request().headers(), ...teacher } }),
    );
    // An answer to the new session is no reason to go on: the account is not checked yet.
    const reloaded = page.waitForResponse("**/submissions?*blind=0");
    await page.getByRole("button", { name: "Aktualisieren" }).click();
    expect((await reloaded).status()).toBe(200);
    await expect(page.getByText("Abgaben werden geladen…")).toHaveCount(0);
    await expect(expired).toBeVisible();
    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect(expired).toHaveCount(0);
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Feedback gespeichert.")).toBeVisible();
  });

  test("the oral exam protocol survives a look at the next learner", async ({ page }) => {
    const { course, assignment, read } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Gut");
    await points(page).fill("12");
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Punkte: 12")).toBeVisible();

    await openOralExam(page);
    const notes = page.getByLabel("Kurze Notiz (optional)");
    const picker = page.getByLabel("Schülerabgabe auswählen");
    await notes.fill("Leerfall erklärt");
    await page.getByRole("checkbox").first().check();
    await page.getByRole("button", { name: "Mit Impuls erklärt" }).click();
    await page.getByRole("button", { name: "Start" }).click();
    await expect(page.getByRole("timer")).toHaveText("04:58");
    await page.getByRole("button", { name: "Weiter" }).click();
    await expect(notes).toHaveValue("");
    await expect(page.getByRole("timer")).toHaveText("05:00");
    await expect(picker.locator("option").first()).toContainText("nicht gespeichert");
    const drafts = page.getByRole("group", { name: "Nicht gespeicherte Entwürfe" });
    await expect(drafts.getByRole("button")).toHaveText(["Anna"]);
    const filter = page.getByLabel("Aufgabe für Kurzgespräch filtern");
    const otherAssignments = filter.locator(`option:not([value=""], [value="${assignment.id}"])`);
    await filter.selectOption(await otherAssignments.first().getAttribute("value"));
    await expect(drafts).toContainText("1 in anderen Aufgaben oder Kursen");
    await filter.selectOption(assignment.id);
    await expect(drafts.getByRole("button")).toHaveText(["Anna"]);

    await openTab(page, "Unterricht");
    await openOralExam(page);
    await page.getByRole("button", { name: "Zurück" }).click();
    await expect(notes).toHaveValue("Leerfall erklärt");
    await expect(page.getByRole("checkbox").first()).toBeChecked();
    await expect(page.getByRole("button", { name: "Mit Impuls erklärt" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByRole("timer")).toHaveText(/^04:[0-5]\d$/);

    // Saving takes no points away.
    await page.getByRole("button", { name: "Kurzgespräch-Protokoll speichern" }).click();
    await expect(page.getByText(/Protokoll gespeichert/)).toBeVisible();
    await expect(notes).toHaveValue("");
    await expect(picker.locator("option").first()).not.toContainText("nicht gespeichert");
    const [anna] = await read();
    expect(anna!.score).toBe(12);
    expect(anna!.feedback).toHaveLength(2);
  });

  test("an expired beamer session is not an expired sign-in", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Leerfall fehlt");
    await openTab(page, "Beamer");
    await page.getByRole("button", { name: "Beamer-Sitzung starten" }).click();
    const project = page.getByRole("button", { name: "Auf Beamer projizieren" });
    await expect(project).toBeEnabled();
    // The server answers the same for an unknown and an expired beamer token.
    await page.route("**/beamer/stage", (route) =>
      route.continue({
        postData: { ...(route.request().postDataJSON() as object), beamerToken: "x".repeat(48) },
      }),
    );
    const [refused] = await Promise.all([page.waitForResponse("**/beamer/stage"), project.click()]);
    expect(refused.status()).toBe(401);
    await expect(page.getByRole("alert")).toContainText("Beamer-Sitzung abgelaufen");
    await expect(page.getByText("Deine Anmeldung ist abgelaufen")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Beamer-Sitzung starten" })).toBeVisible();

    await openTab(page, "SpeedGrader");
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Feedback gespeichert.")).toBeVisible();
  });

  test("the help queue rests while the session is expired, and signing out leaves no error", async ({
    page,
  }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    let requestCount = 0;
    await page.route("**/help-requests", async (route) => {
      requestCount += 1;
      await route.fulfill({
        status: 401,
        json: { code: "unauthorized", message: "Invalid or expired session token" },
      });
    });
    await openTab(page, "Hilfe");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Deine Anmeldung ist abgelaufen");
    await expect(page.getByText("Hilfe-Anfragen erscheinen wieder")).toBeVisible();
    await expect(page.getByText("Aktuell keine offenen Hilfe-Anfragen")).toHaveCount(0);
    const countWhenExpired = requestCount;
    // The queue asks again every 5 seconds.
    await page.waitForTimeout(5_500);
    expect(requestCount).toBe(countWhenExpired);

    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByLabel("Anmeldung Lehrkraft")).toBeVisible();
    await expect(alert).toHaveCount(0);

    await page.unroute("**/help-requests");
    await openCockpit(page, course.id, assignment.id);
    const loaded = page.waitForResponse("**/help-requests");
    await openTab(page, "Hilfe");
    expect((await loaded).status()).toBe(200);
  });

  test("another account in the other tab sees nothing of the previous one", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await page.route("**/help-requests", (route) =>
      route.fulfill({
        json: {
          requests: [
            {
              id: "1",
              courseId: course.id,
              studentUserId: "1",
              studentDisplayName: "Clara",
              topicTag: "logic",
              status: "open",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
          clusterAlerts: [],
        },
      }),
    );
    await openTab(page, "Hilfe");
    await expect(page.getByText("Clara")).toBeVisible();
    await page.unroute("**/help-requests");
    await page.route(
      "**/help-requests",
      (route) => route.fulfill({ status: 401, json: { code: "unauthorized", message: "Expired" } }),
      { times: 1 },
    );
    const expired = page.getByRole("alert");
    await expect(expired).toContainText("Deine Anmeldung ist abgelaufen");
    await expect(page.getByText("Clara")).toBeVisible();

    // Anna is in the same course, but may not see who asked for help.
    const student = await logIn(page, "anna@preview.local", "student");
    await page.route("**/api/v2/**", (route) =>
      route.fallback({ headers: { ...route.request().headers(), ...student } }),
    );
    const requested: string[] = [];
    page.on("request", (request) => requested.push(new URL(request.url()).pathname));
    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect(expired).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Unterricht" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // The first thing the new account asks for is its own list of courses.
    await expect.poll(() => requested.slice(0, 3)).toEqual([
      "/api/v2/auth/me",
      "/api/v2/auth/me",
      "/api/v2/courses",
    ]);
    await openTab(page, "Hilfe");
    await expect(page.getByText("sind gerade nicht verfügbar")).toBeVisible();
    await expect(page.getByText("Clara")).toHaveCount(0);
  });

  test("exams are loaded after signing in again", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Gut");
    const expired = await saveWithExpiredSession(page);
    await page.route("**/exams", (route) => route.fulfill({ status: 401, json: {} }), { times: 1 });
    await page.getByRole("tab", { name: "Prüfungen" }).click();
    await expect(page.getByText("Die Prüfungen erscheinen wieder")).toBeVisible();
    await page.unroute("**/exams");
    const loaded = page.waitForResponse("**/exams");
    await expired.getByRole("button", { name: "Dev-Login" }).click();
    expect((await loaded).status()).toBe(200);
    await expect(page.getByText("Die Prüfungen erscheinen wieder")).toHaveCount(0);
  });

  test("signing out while feedback is being saved leaves no trace on the sign-in page", async ({
    page,
  }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Gut");
    let answerLate = () => {};
    const isReleased = new Promise<void>((resolve) => {
      answerLate = resolve;
    });
    await page.route("**/feedback", async (route) => {
      await isReleased;
      await route.fulfill({ status: 201, json: {} });
    });
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page.getByLabel("Anmeldung Lehrkraft")).toBeVisible();

    let requestCount = 0;
    page.on("request", () => {
      requestCount += 1;
    });
    const lateAnswer = page.waitForResponse("**/feedback");
    answerLate();
    await (await lateAnswer).finished();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(requestCount).toBe(0);
    await expect(page.getByText("gespeichert")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  for (const { path, open } of [
    { path: "help-requests", open: (page: Page) => openTab(page, "Hilfe") },
    { path: "exams", open: (page: Page) => openTab(page, "Prüfungen") },
    { path: "bug-clusters", open: (page: Page) => openFromMore(page, "Fehler") },
  ]) {
    test(`a late refusal of ${path} from before signing in again is ignored`, async ({ page }) => {
      const { course, assignment } = await createSubmissions(page);
      await openCockpit(page, course.id, assignment.id);
      let answerLate = () => {};
      const isReleased = new Promise<void>((resolve) => {
        answerLate = resolve;
      });
      await page.route(
        `**/${path}`,
        async (route) => {
          await isReleased;
          await route.fulfill({ status: 401, json: { code: "unauthorized", message: "Expired" } });
        },
        { times: 1 },
      );
      const asked = page.waitForRequest(`**/${path}`);
      await open(page);
      await asked;
      // Meanwhile another answer shows that the session has ended.
      await page.route(
        "**/submissions?*",
        (route) => route.fulfill({ status: 401, json: { code: "unauthorized", message: "Expired" } }),
        { times: 1 },
      );
      await openTab(page, "SpeedGrader");
      await open(page);
      const expired = page.getByRole("alert");
      await expect(expired).toContainText("Deine Anmeldung ist abgelaufen");
      await expired.getByRole("button", { name: "Dev-Login" }).click();
      await expect(expired).toHaveCount(0);

      const lateAnswer = page.waitForResponse((res) => res.status() === 401);
      answerLate();
      await (await lateAnswer).finished();
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
      await expect(page.getByRole("alert")).toHaveCount(0);
    });
  }

  test("a late refusal from before signing in again is ignored", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Leerfall fehlt");

    let answerLate = () => {};
    const isReleased = new Promise<void>((resolve) => {
      answerLate = resolve;
    });
    await page.route(
      "**/submissions?*blind=0",
      async (route) => {
        await isReleased;
        await route.fulfill({ status: 401, json: { code: "unauthorized", message: "Expired" } });
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Aktualisieren" }).click();
    const expired = await saveWithExpiredSession(page);
    await expired.getByRole("button", { name: "Dev-Login" }).click();
    await expect(expired).toHaveCount(0);

    // Even a short one counts.
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.querySelector("[role=alert]") !== null) {
          document.documentElement.dataset["bannerSeen"] = "yes";
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const lateAnswer = page.waitForResponse((res) => res.status() === 401);
    answerLate();
    await (await lateAnswer).finished();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await expect(page.locator("html")).not.toHaveAttribute("data-banner-seen");
  });

  test("with an expired session, drafts stay readable and no other account removes them unasked", async ({
    page,
  }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Leerfall fehlt");
    const expired = await saveWithExpiredSession(page);

    // Nothing can be loaded now, but what was loaded is still there.
    await openTab(page, "Unterricht");
    await openTab(page, "SpeedGrader");
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
    const drafts = page.getByRole("group", { name: "Nicht gespeicherte Entwürfe" });
    await page.getByLabel("Aufgabe filtern").selectOption("");
    await expect(page.getByText("sobald du angemeldet bist")).toBeVisible();
    await expect(drafts).toContainText("1 Entwurf");
    await page.getByLabel("Aufgabe filtern").selectOption(assignment.id);
    await expect(comment(page)).toHaveValue("Leerfall fehlt");

    // Without a connection, signing in says so.
    await page.route("**/auth/dev-login", (route) => route.abort(), { times: 1 });
    await expired.getByRole("button", { name: "Dev-Login" }).click();
    await expect(expired).toContainText("prüfe die Internetverbindung");

    // A server without the dev login says so.
    await page.route("**/auth/dev-login", (route) => route.fulfill({ status: 404, json: {} }), {
      times: 1,
    });
    await expired.getByRole("button", { name: "Dev-Login" }).click();
    await expect(expired).toContainText("Dev-Login ist auf diesem Server deaktiviert");

    // The other tab is signed in as somebody else.
    const student = await logIn(page, "anna@preview.local", "student");
    await page.route("**/auth/me", (route) =>
      route.fallback({ headers: { ...route.request().headers(), ...student } }),
    );
    let question = "";
    page.once("dialog", (dialog) => {
      question = dialog.message();
      void dialog.dismiss();
    });
    await expired.getByRole("button", { name: "Weiterarbeiten" }).click();
    await expect.poll(() => question).toContain("anderes Konto");
    await expect(expired).toBeVisible();
    await expect(comment(page)).toHaveValue("Leerfall fehlt");
  });

  test("switching to blind grading while saving names nobody", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Gut");
    let answerLate = () => {};
    const isReleased = new Promise<void>((resolve) => {
      answerLate = resolve;
    });
    await page.route("**/feedback", async (route) => {
      await isReleased;
      await route.fallback();
    });
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await page.getByRole("button", { name: /^Blind: AUS/ }).click();
    await expect(heading(page, "Abgabe #")).toBeVisible();
    answerLate();
    await expect(page.getByText("Feedback gespeichert.", { exact: true })).toBeVisible();
    await expect(page.getByText("Anna")).toHaveCount(0);
  });

  test("a late answer never brings names back into blind grading", async ({ page }) => {
    const { course, assignment } = await createSubmissions(page);
    await openCockpit(page, course.id, assignment.id);
    await comment(page).fill("Gut");
    await page.getByRole("button", { name: "Feedback speichern" }).click();
    await expect(page.getByText("Feedback gespeichert.")).toBeVisible();

    let answerLate = () => {};
    const isReleased = new Promise<void>((resolve) => {
      answerLate = resolve;
    });
    await page.route("**/submissions?*blind=0", async (route) => {
      await isReleased;
      await route.fallback();
    });
    await page.getByRole("button", { name: "Aktualisieren" }).click();
    await page.getByRole("button", { name: /^Blind: AUS/ }).click();
    await expect(heading(page, "Abgabe #")).toBeVisible();
    const lateAnswer = page.waitForResponse(/blind=0/);
    answerLate();
    await (await lateAnswer).finished();
    await expect(heading(page, "Abgabe #")).toBeVisible();
    await expect(page.getByText("Anna")).toHaveCount(0);

    // Grading stays blind after a look at another tab.
    await openTab(page, "Unterricht");
    await openTab(page, "SpeedGrader");
    await expect(page.getByRole("button", { name: /^Blind: AN/ })).toBeVisible();
  });

  test("„Alle Aufgaben“ shows every submission and leaves the lesson alone", async ({ page }) => {
    await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
    const teacher = await logIn(page, "demo-teacher", "teacher");
    const title = `Alle ${Date.now()}-${test.info().workerIndex}`;
    const course = await post(page, teacher, "/courses", {
      slug: `e2e/${title.toLowerCase().replace(" ", "-")}`,
      title,
      schoolYear: "2026/27",
    });
    const assignments: { id: string }[] = [];
    for (const name of ["Erste", "Zweite"]) {
      const assignment = await post(page, teacher, `/courses/${course.id}/assignments`, {
        slug: `e2e/${title.toLowerCase().replace(" ", "-")}-${name.toLowerCase()}`,
        title: name,
        moduleKind: "java",
        starterFiles: [{ path: "Main.java", content: "public class Main {}" }],
      });
      await post(page, teacher, `/assignments/${assignment.id}/open`);
      assignments.push(assignment);
    }
    await post(page, teacher, "/workspaces", {
      courseId: course.id,
      moduleKind: "java",
      title: "Freies Projekt",
    });

    await openCockpit(page, course.id, assignments[1]!.id);
    const filter = page.getByLabel("Aufgabe filtern");
    await expect(heading(page, "(1 / 1)")).toBeVisible();
    await filter.selectOption({ label: "Alle Aufgaben" });
    await expect(heading(page, "(1 / 3)")).toBeVisible();
    await expect(filter).toHaveValue("");

    await openOralExam(page);
    await expect(page.getByLabel("Aufgabe für Kurzgespräch filtern")).toHaveValue("");
    await expect(page.getByLabel("Schülerabgabe auswählen").locator("option")).toHaveCount(3);

    await openTab(page, "Unterricht");
    await expect(page.getByLabel("Aktuelle Aufgabe")).toHaveValue(assignments[1]!.id);

    await openTab(page, "Beamer");
    await expect(page.getByLabel("Aufgabe filtern (optional)")).toHaveValue("");
    const [session] = await Promise.all([
      page.waitForRequest(/\/beamer-sessions$/),
      page.getByRole("button", { name: "Beamer-Sitzung starten" }).click(),
    ]);
    expect(session.postDataJSON()).toEqual({});
    await expect(page.getByLabel("Lösung A auswählen").locator('option:not([value=""])')).toHaveCount(3);
  });
});
