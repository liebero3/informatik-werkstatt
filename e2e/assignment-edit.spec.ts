import { expect, test, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow, trackPageErrors, VIEWPORTS } from "./helpers.js";

/** Signs in to the cockpit and creates a course of its own, so parallel tests never meet. */
async function createCourseWithAssignment(page: Page, title: string): Promise<void> {
  const courseTitle = `Kurs ${title} ${Date.now()}-${test.info().workerIndex}`;
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
  await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
  await page.getByPlaceholder(/^Kurstitel/).fill(courseTitle);
  await page.getByRole("button", { name: "Kurs anlegen", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: courseTitle })).toBeVisible();

  await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
  await page.getByPlaceholder(/^Aufgabentitel/).fill(title);
  await page.getByRole("button", { name: "Aufgabe erstellen" }).click();
}

/** Cockpit API headers of the signed-in teacher, taken from a request the page sends itself. */
async function readTeacherHeaders(page: Page): Promise<Record<string, string>> {
  const [request] = await Promise.all([
    page.waitForRequest((req) => /\/courses\/\d+\/assignments$/.test(req.url())),
    page.getByRole("button", { name: /Dev-Login/i }).first().click(),
  ]);
  return { authorization: (await request.allHeaders())["authorization"]! };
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
    await editor.getByRole("button", { name: /aktuellen Stand laden/ }).click();
    await expect(editor.getByLabel("Titel")).toHaveValue("Vom Kollegen");
    await expect(editor.getByLabel(/^Modul/)).toBeDisabled();

    await editor.getByRole("button", { name: "Löschen" }).click();
    await expect(editor.getByRole("alert")).toContainText("einen Arbeitsstand");
    await editor.getByRole("button", { name: "Stattdessen archivieren" }).click();
    await expect(editor.getByText("Archiviert", { exact: true })).toBeVisible();
  });

  test("tells learners who follow an old link that the assignment is archived", async ({
    page,
    request,
  }) => {
    await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
    const headers = await readTeacherHeaders(page);
    const courses = (await (await request.get("/api/v2/courses", { headers })).json()) as {
      id: string;
      slug: string;
    }[];
    const course = courses.find((c) => c.slug === "2026-27/q1-q2-informatik")!;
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
