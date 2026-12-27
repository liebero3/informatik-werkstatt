import { expect, test, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow, trackPageErrors, VIEWPORTS, waitForLayoutSettle } from "./helpers.js";

async function signInToCockpit(page: Page): Promise<void> {
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
}

/** Creates and selects a course of its own, so parallel tests never meet. Returns its title. */
async function createCourse(page: Page, title: string): Promise<string> {
  const courseTitle = `Kurs ${title} ${Date.now()}-${test.info().workerIndex}`;
  await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
  await page.getByPlaceholder(/^Kurstitel/).fill(courseTitle);
  await page.getByRole("button", { name: "Kurs anlegen", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: courseTitle })).toBeVisible();
  return courseTitle;
}

async function createAssignment(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
  await page.getByPlaceholder(/^Aufgabentitel/).fill(title);
  await page.getByRole("button", { name: "Aufgabe erstellen" }).click();
}

async function createCourseWithAssignment(page: Page, title: string): Promise<void> {
  await signInToCockpit(page);
  await createCourse(page, title);
  await createAssignment(page, title);
}

/** Runs `action`, answers the dialog it opens and returns the question. */
async function answerDialog(
  page: Page,
  accept: boolean,
  action: () => Promise<unknown>,
): Promise<string> {
  let question = "";
  const answered = page.waitForEvent("dialog").then(async (dialog) => {
    question = dialog.type() === "beforeunload" ? "beforeunload" : dialog.message();
    await (accept ? dialog.accept() : dialog.dismiss());
  });
  await Promise.all([answered, action()]);
  return question;
}

/** Cockpit API headers of the signed-in teacher, taken from a request the page sends itself. */
async function readTeacherHeaders(page: Page): Promise<Record<string, string>> {
  const [request] = await Promise.all([
    page.waitForRequest((req) => /\/courses\/\d+\/assignments$/.test(req.url())),
    page.getByRole("button", { name: /Dev-Login/i }).first().click(),
  ]);
  return { authorization: (await request.allHeaders())["authorization"]! };
}

/** The seeded course both dev accounts (teacher and student) belong to. */
async function openSharedCourse(page: Page) {
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  const headers = await readTeacherHeaders(page);
  const courses = (await (await page.request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
    title: string;
  }[];
  return { headers, course: courses.find((c) => c.slug === "2026-27/q1-q2-informatik")! };
}

test.describe("Teacher edits course assignments (#181)", () => {
  test("fills, renames, archives, restores and deletes an assignment", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await createCourseWithAssignment(page, "Leere Aufgabe");

    // A new assignment opens in the editor right away.
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByLabel("Titel")).toHaveValue("Leere Aufgabe");
    await editor.getByLabel("Titel").fill("Druckerwarteschlange");
    await editor.getByLabel("Auftrag").fill("## Auftrag\nBaue eine Warteschlange.");
    await editor.getByLabel(/^Abgabe bis/).fill("2027-01-31T12:00");
    await editor.getByRole("button", { name: "Datei hinzufügen" }).click();
    await editor.getByLabel("Name der Startdatei 1").fill("Main.java");
    await editor.getByLabel("Inhalt der Startdatei 1").fill("public class Main {}");
    await assertNoHorizontalOverflow(page, "assignment editor");

    // Switching the area keeps what was typed.
    await page.getByRole("tab", { name: "Hilfe" }).click();
    await expect(editor).toBeHidden();
    await page.getByRole("tab", { name: "Unterricht" }).click();
    await expect(editor.getByLabel("Titel")).toHaveValue("Druckerwarteschlange");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor).toHaveCount(0);

    await page.getByRole("button", { name: "Druckerwarteschlange bearbeiten" }).click();
    await expect(editor.getByLabel("Auftrag")).toHaveValue("## Auftrag\nBaue eine Warteschlange.");
    await expect(editor.getByLabel(/^Abgabe bis/)).toHaveValue("2027-01-31T12:00");
    await expect(editor.getByLabel("Inhalt der Startdatei 1")).toHaveValue("public class Main {}");

    await editor.getByRole("button", { name: "Archivieren" }).click();
    await expect(editor.getByRole("button", { name: "Wieder sichtbar machen" })).toBeVisible();
    await editor.getByRole("button", { name: "Abbrechen" }).click();
    await page.getByText("Archivierte Aufgaben (1)").click();
    await page.getByRole("button", { name: "Druckerwarteschlange bearbeiten" }).click();
    await editor.getByRole("button", { name: "Wieder sichtbar machen" }).click();
    await expect(editor.getByRole("button", { name: "Archivieren" })).toBeVisible();

    await editor.getByRole("button", { name: "Löschen" }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByText("Keine Aufgaben in diesem Kurs.")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("explains a conflict and offers archiving when learners' work exists", async ({ page }) => {
    await createCourseWithAssignment(page, "Konflikt");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByLabel("Titel")).toHaveValue("Konflikt");
    await editor.getByRole("button", { name: "Abbrechen" }).click();

    // A colleague (same dev account, second session) opens and renames the assignment meanwhile.
    const [detailRequest] = await Promise.all([
      page.waitForRequest((req) => /\/api\/v2\/assignments\/\d+$/.test(req.url())),
      page.getByRole("button", { name: "Konflikt bearbeiten" }).click(),
    ]);
    await expect(editor.getByLabel("Titel")).toHaveValue("Konflikt");
    const headers = {
      authorization: (await detailRequest.allHeaders())["authorization"]!,
    };
    const url = detailRequest.url();
    const detail = (await (await page.request.get(url, { headers })).json()) as {
      updatedAt: string;
    };
    expect((await page.request.post(`${url}/open`, { headers })).status()).toBe(201);
    const renamed = await page.request.patch(url, {
      headers,
      data: { expectedUpdatedAt: detail.updatedAt, title: "Vom Kollegen" },
    });
    expect(renamed.status()).toBe(200);

    await editor.getByLabel("Auftrag").fill("Mein Auftrag");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor.getByRole("alert")).toContainText("von jemand anderem geändert");
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Mein Auftrag");
    await expect(editor.getByLabel("Titel – aktueller Stand")).toHaveValue("Vom Kollegen");
    await editor.getByRole("button", { name: "Mit meinen Eingaben weiterarbeiten" }).click();
    await expect(editor.getByRole("alert")).toHaveCount(0);
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Mein Auftrag");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor).toHaveCount(0);
    await page.getByRole("button", { name: "Vom Kollegen bearbeiten" }).click();
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Mein Auftrag");
    await expect(editor.getByLabel(/^Modul/)).toBeDisabled();

    await editor.getByRole("button", { name: "Löschen" }).click();
    await expect(editor.getByRole("alert")).toContainText("einen Arbeitsstand");
    await editor.getByRole("button", { name: "Stattdessen archivieren" }).click();
    await expect(editor.getByText("Archiviert", { exact: true })).toBeVisible();
  });

  test("selects a remaining assignment after deleting the selected one", async ({ page }) => {
    page.on("dialog", (dialog) => void dialog.accept());
    await createCourseWithAssignment(page, "Bleibt");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByLabel("Titel")).toHaveValue("Bleibt");
    await createAssignment(page, "Fliegt raus");
    await expect(editor.getByLabel("Titel")).toHaveValue("Fliegt raus");

    const selection = page.getByRole("combobox", { name: "Aktuelle Aufgabe" });
    const warning = page.getByText(/in diesem Kurs nicht verfügbar/);
    await editor.getByRole("button", { name: "Löschen" }).click();
    await expect(editor).toHaveCount(0);
    await expect(selection.locator("option")).toHaveText(["Bleibt"]);
    await expect(warning).toHaveCount(0);

    await selection.selectOption({ label: "Bleibt" });
    await page.getByRole("button", { name: "Bleibt bearbeiten" }).click();
    await editor.getByRole("button", { name: "Löschen" }).click();
    await expect(page.getByText("Keine Aufgaben in diesem Kurs.")).toBeVisible();
    await expect(warning).toHaveCount(0);
  });

  test("offers another try when the assignment cannot be loaded", async ({ page }) => {
    await createCourseWithAssignment(page, "Ladefehler");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await editor.getByRole("button", { name: "Abbrechen" }).click();

    const detailUrl = /\/api\/v2\/assignments\/\d+$/;
    await page.route(detailUrl, (route) =>
      route.fulfill({
        status: 503,
        json: { code: "unavailable", message: "Internal server error" },
      }),
    );
    await page.getByRole("button", { name: "Ladefehler bearbeiten" }).click();
    await expect(editor.getByRole("alert")).toContainText("konnte nicht geladen werden");
    await expect(editor.getByRole("alert")).not.toContainText("Eingaben");
    await page.unroute(detailUrl);
    await editor.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(editor.getByLabel("Titel")).toHaveValue("Ladefehler");
  });

  test("lets a school admin edit in a course they attend as a student", async ({ page }) => {
    const username = `e2e-admin-${Date.now()}-${test.info().workerIndex}`;
    await page.route("**/api/v2/auth/dev-login", (route) =>
      route.continue({
        postData: JSON.stringify({ username, role: "school_admin", mode: "bearer" }),
      }),
    );
    await page.route(/\/api\/v2\/courses$/, async (route) => {
      if (route.request().method() !== "GET") {
        return route.continue();
      }
      const response = await route.fetch();
      const courses = (await response.json()) as object[];
      return route.fulfill({
        response,
        json: courses.map((course) => ({ ...course, role: "student" })),
      });
    });
    await createCourseWithAssignment(page, "Als Admin");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await editor.getByRole("button", { name: "Abbrechen" }).click();
    await page.getByRole("button", { name: "Als Admin bearbeiten" }).click();
    await editor.getByLabel("Titel").fill("Vom Admin");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByRole("button", { name: "Vom Admin bearbeiten" })).toBeVisible();
  });

  test("takes the focus together with the form, never later while somebody types", async ({ page }) => {
    await page.addInitScript(() => {
      new MutationObserver((_records, observer) => {
        const editor = document.querySelector('section[aria-label="Aufgabe bearbeiten"]');
        if (editor?.querySelector("form") == null) {
          return;
        }
        observer.disconnect();
        const focused = document.activeElement;
        document.documentElement.dataset["focusAtOpen"] =
          focused !== null && editor.contains(focused) ? focused.tagName : "outside";
      }).observe(document, { childList: true, subtree: true });
    });
    await createCourseWithAssignment(page, "Fokus");
    await expect(page.locator("html")).toHaveAttribute("data-focus-at-open", /^H\d$/);

    const title = page.getByRole("region", { name: "Aufgabe bearbeiten" }).getByLabel("Titel");
    await title.focus();
    await waitForLayoutSettle(page);
    await expect(title).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.type(" bleibt");
    await waitForLayoutSettle(page);
    await expect(title).toBeFocused();
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByRole("button", { name: "Fokus bleibt bearbeiten" })).toBeVisible();
  });

  test("shows no form while the latest state loads, and keeps the input if that fails", async ({
    page,
  }) => {
    await createCourseWithAssignment(page, "Neu laden");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await editor.getByLabel("Auftrag").fill("Getippt");

    const detailUrl = /\/api\/v2\/assignments\/\d+$/;
    let requests = 0;
    let reply = Promise.withResolvers<"unavailable" | "deleted" | "renamed" | "answer">();
    await page.route(detailUrl, async (route) => {
      if (route.request().method() === "PATCH") {
        return route.fulfill({
          status: 409,
          json: { code: "assignment_changed", message: "Diese Aufgabe wurde inzwischen geändert." },
        });
      }
      requests += 1;
      switch (await reply.promise) {
        case "unavailable":
          return route.fulfill({ status: 503, json: {} });
        case "deleted":
          return route.fulfill({ status: 404, json: {} });
        case "renamed": {
          const response = await route.fetch();
          return route.fulfill({
            response,
            json: { ...((await response.json()) as object), title: "Vom Kollegen" },
          });
        }
        case "answer":
          return route.continue();
      }
    });
    reply.resolve("renamed");
    await editor.getByRole("button", { name: "Speichern" }).click();
    const reload = editor.getByRole("button", { name: "Eingaben verwerfen und aktuellen Stand laden" });
    await expect(reload).toBeVisible();
    const theirTitle = editor.getByLabel("Titel – aktueller Stand");
    await expect(theirTitle).toHaveValue("Vom Kollegen");
    expect(requests).toBe(1);

    reply = Promise.withResolvers();
    await reload.dblclick();
    await expect(editor.getByText("Aufgabe wird geladen…")).toBeVisible();
    await expect(editor.getByLabel("Auftrag")).toHaveCount(0);
    reply.resolve("unavailable");
    await expect(editor.getByRole("alert")).toContainText("konnte nicht geladen werden");
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Getippt");
    await expect(theirTitle).toHaveValue("Vom Kollegen");

    reply = Promise.withResolvers();
    reply.resolve("answer");
    await reload.click();
    await expect(editor.getByLabel("Auftrag")).toHaveValue("");
    await expect(editor.getByRole("heading", { name: "Aufgabe bearbeiten" })).toBeFocused();
    expect(requests).toBe(3);

    // Once the assignment is gone, there is no latest state to compare with any more.
    reply = Promise.withResolvers();
    reply.resolve("renamed");
    await editor.getByLabel("Auftrag").fill("Noch einmal");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(theirTitle).toBeVisible();
    reply = Promise.withResolvers();
    reply.resolve("deleted");
    await reload.click();
    await expect(editor.getByRole("alert")).toContainText("gibt es nicht mehr");
    await expect(theirTitle).toHaveCount(0);
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Noch einmal");
  });

  test("asks before unsaved input gets lost", async ({ page }) => {
    await signInToCockpit(page);
    const otherCourse = await createCourse(page, "Andere");
    await createAssignment(page, "Andere Aufgabe");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByLabel("Titel")).toHaveValue("Andere Aufgabe");
    await createCourse(page, "Offene");
    await createAssignment(page, "Erste");
    await expect(editor.getByLabel("Titel")).toHaveValue("Erste");
    await editor.getByLabel("Auftrag").fill("Lange getippt");

    // Closing or reloading the page.
    expect(await answerDialog(page, false, () => page.close({ runBeforeUnload: true }))).toBe(
      "beforeunload",
    );

    // Creating another assignment.
    const question = "Deine Änderungen verwerfen?";
    expect(await answerDialog(page, false, () => createAssignment(page, "Zweite"))).toBe(question);
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Lange getippt");

    // Editing an assignment of another course; switching the course alone keeps everything.
    await page.getByRole("button", { name: otherCourse }).click();
    const editOther = page.getByRole("button", { name: "Andere Aufgabe bearbeiten" });
    expect(await answerDialog(page, false, () => editOther.click())).toBe(question);
    expect(
      await answerDialog(page, false, () =>
        page.getByRole("button", { name: "Abmelden" }).click(),
      ),
    ).toBe(question);
    expect(await answerDialog(page, true, () => editOther.click())).toBe(question);
    await expect(editor.getByLabel("Titel")).toHaveValue("Andere Aufgabe");

    // Nothing typed, nothing to ask.
    page.on("dialog", (dialog) => {
      throw new Error(`Unexpected dialog: ${dialog.message()}`);
    });
    await page.getByRole("button", { name: "Aufgabe erstellen" }).click();
    await expect(editor.getByLabel("Titel")).toHaveValue("Zweite");
  });

  test("keeps the list of the selected course when an older reply arrives late", async ({
    page,
  }) => {
    await signInToCockpit(page);
    const firstCourse = await createCourse(page, "Erster");
    await createAssignment(page, "Aus Kurs eins");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByLabel("Titel")).toHaveValue("Aus Kurs eins");
    const secondCourse = await createCourse(page, "Zweiter");
    await createAssignment(page, "Aus Kurs zwei");
    await expect(editor.getByLabel("Titel")).toHaveValue("Aus Kurs zwei");

    const selection = page.getByRole("combobox", { name: "Aktuelle Aufgabe" });
    const assignmentList = /\/courses\/\d+\/assignments$/;

    // Saving in the second course is answered only after the switch to the first one.
    const save = Promise.withResolvers<void>();
    await page.route(/\/api\/v2\/assignments\/\d+$/, async (route) => {
      if (route.request().method() === "PATCH") {
        await save.promise;
      }
      await route.continue();
    });
    await editor.getByLabel("Auftrag").fill("Neu");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await page.getByRole("button", { name: firstCourse }).click();
    await expect(selection).toContainText("Aus Kurs eins");
    const [reload] = await Promise.all([
      page.waitForResponse(assignmentList),
      Promise.resolve().then(() => save.resolve()),
    ]);
    await reload.finished();
    await expect(page.getByText("Aufgabe „Aus Kurs zwei“ gespeichert.")).toBeVisible();
    await expect(selection).toContainText("Aus Kurs eins");
    await expect(selection).not.toContainText("Aus Kurs zwei");

    // The list of the second course itself arrives only after switching back to the first one.
    const list = Promise.withResolvers<void>();
    await page.route(
      assignmentList,
      async (route) => {
        await list.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const lateRequest = page.waitForRequest(assignmentList);
    await page.getByRole("button", { name: secondCourse }).click();
    const lateUrl = (await lateRequest).url();
    const [current] = await Promise.all([
      page.waitForResponse(assignmentList),
      page.getByRole("button", { name: firstCourse }).click(),
    ]);
    await current.finished();
    const [late] = await Promise.all([
      page.waitForResponse(lateUrl),
      Promise.resolve().then(() => list.resolve()),
    ]);
    await late.finished();
    await waitForLayoutSettle(page);
    await expect(selection).toContainText("Aus Kurs eins");
    await expect(selection).not.toContainText("Aus Kurs zwei");
  });

  test("asks before a new due date ends a 'Klausur' learners are writing", async ({
    page,
    request,
  }) => {
    const { headers, course } = await openSharedCourse(page);
    const title = `Klausur ${Date.now()}-${test.info().workerIndex}`;
    const created = (await (
      await request.post(`/api/v2/courses/${course.id}/assignments`, {
        headers,
        data: {
          slug: `e2e/klausur-${Date.now()}-${test.info().workerIndex}`,
          title,
          moduleKind: "java",
          preset: "exam",
          dueAt: "2099-01-31T10:00:00.000Z",
        },
      })
    ).json()) as { id: string };
    const login = await request.post("/api/v2/auth/dev-login", {
      data: { role: "student", mode: "bearer" },
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    const opened = await request.post(`/api/v2/assignments/${created.id}/open`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(opened.status()).toBe(201);

    await page.reload();
    await page.getByRole("button", { name: /Dev-Login/i }).first().click();
    await page.getByRole("button", { name: course.title, exact: true }).click();
    await page.getByRole("button", { name: `${title} bearbeiten` }).click();
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByRole("note")).toContainText("Lernende bearbeiten diese Klausur");

    const save = editor.getByRole("button", { name: "Speichern" });
    await editor.getByLabel(/^Abgabe bis/).fill("2020-01-31T12:00");
    expect(await answerDialog(page, false, () => save.click())).toContain("beendet");
    await expect(editor.getByLabel(/^Abgabe bis/)).toHaveValue("2020-01-31T12:00");
    expect(await answerDialog(page, true, () => save.click())).toContain("beendet");
    await expect(editor).toHaveCount(0);

    await page.getByRole("button", { name: `${title} bearbeiten` }).click();
    await editor.getByLabel("Auftrag").fill("Nachbesprechung");
    await expect(editor.getByRole("note")).toHaveCount(0);
    await save.click();
    await expect(editor).toHaveCount(0);
  });

  test("explains too large files and an expired session in German", async ({ page }) => {
    await createCourseWithAssignment(page, "Zu groß");
    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await editor.getByRole("button", { name: "Datei hinzufügen" }).click();
    await editor.getByLabel("Name der Startdatei 1").fill("werte.csv");
    await editor.getByLabel("Inhalt der Startdatei 1").fill(`${"1;".repeat(5000)}\n`.repeat(110));
    // The server hangs up while such an upload is still running, so browsers may only report a
    // network error. It must not be sent in the first place.
    let sentRequests = 0;
    page.on("request", (request) => {
      if (request.method() === "PATCH") {
        sentRequests += 1;
      }
    });
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor.getByRole("alert")).toContainText("zusammen zu groß");
    expect(sentRequests).toBe(0);
    await editor.getByRole("button", { name: /Startdatei .* entfernen/ }).click();

    await editor.getByLabel("Auftrag").fill("Bleibt stehen");
    await page.route(/\/api\/v2\/assignments\/\d+$/, async (route) => {
      const headers = { ...route.request().headers(), authorization: "Bearer expired" };
      await route.continue({ headers });
    });
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor.getByRole("alert")).toContainText("Deine Anmeldung ist abgelaufen");
    await expect(editor.getByLabel("Auftrag")).toHaveValue("Bleibt stehen");
  });

  test("tells learners who follow an old link that the assignment is archived", async ({
    page,
    request,
  }) => {
    const { headers, course } = await openSharedCourse(page);
    const slug = `e2e/archiviert-${Date.now()}-${test.info().workerIndex}`;
    const created = (await (
      await request.post(`/api/v2/courses/${course.id}/assignments`, {
        headers,
        data: { slug, title: "Alte Aufgabe", moduleKind: "java" },
      })
    ).json()) as { id: string };
    const url = `/api/v2/assignments/${created.id}`;
    const { updatedAt } = (await (await request.get(url, { headers })).json()) as {
      updatedAt: string;
    };
    const archived = await request.patch(url, {
      headers,
      data: { expectedUpdatedAt: updatedAt, visibility: "archived" },
    });
    expect(archived.status()).toBe(200);

    // An LTI launch leads to the same address.
    await page.goto(`/app/kurs/${encodeURIComponent(course.slug)}/${encodeURIComponent(slug)}`);
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
    await expect(page.getByText(/Diese Aufgabe ist archiviert/)).toBeVisible();
    await expect(page.getByText("Alte Aufgabe")).toHaveCount(0);
  });
});
