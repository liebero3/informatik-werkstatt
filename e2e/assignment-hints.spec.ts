import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  clickMobileNavTab,
  trackPageErrors,
  VIEWPORTS,
} from "./helpers.js";

const SHARED_COURSE_SLUG = "2026-27/q1-q2-informatik";
const FILES = [
  { path: "main.py", content: "print('Hallo')\n" },
  { path: "test.json", content: '{"expectedStdout": "Moin"}', mode: "hidden" },
];
const HINTS = [
  { level: 1, title: "Denkanstoß", body: "Wie grüßt man im **Norden**? <img src=x onerror=alert(1)>" },
  { level: 2, unlockAfterFailedRuns: 1, title: "Nebelkrähe", body: "Ändere das Wort in `print`." },
  { level: 3, unlockAfterFailedRuns: 5, title: "Zebrafink", body: "print('Moin')" },
];

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${test.info().workerIndex}`;
}

/** Creates an assignment in the course that both dev accounts belong to; returns its slug. */
async function createAssignment(
  request: APIRequestContext,
  data: Record<string, unknown>,
): Promise<string> {
  const login = await request.post("/api/v2/auth/dev-login", {
    data: { role: "teacher", mode: "bearer" },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  const courses = (await (await request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
  }[];
  const course = courses.find((c) => c.slug === SHARED_COURSE_SLUG)!;
  const slug = `e2e/${uniqueName("hilfen")}`;
  const created = await request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers,
    data: { slug, title: uniqueName("Gruß"), moduleKind: "python", starterFiles: FILES, ...data },
  });
  expect(created.status()).toBe(201);
  return slug;
}

async function openAsStudent(page: Page, slug: string): Promise<void> {
  await page.goto(
    `/app/kurs/${encodeURIComponent(SHARED_COURSE_SLUG)}/${encodeURIComponent(slug)}`,
  );
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
}

test.describe("Tiered hints of course assignments (#188)", () => {
  test("teacher writes hints and learns when they open", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /Dev-Login/i }).first().click();
    await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
    const courseTitle = uniqueName("Kurs Hilfen");
    await page.getByPlaceholder(/^Kurstitel/).fill(courseTitle);
    await page.getByRole("button", { name: "Kurs anlegen", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: courseTitle })).toBeVisible();
    await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
    await page.getByPlaceholder(/^Aufgabentitel/).fill("Gruß");
    await page.getByLabel("Modultyp").selectOption("python");
    await page.getByRole("button", { name: "Aufgabe erstellen" }).click();

    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    await expect(editor.getByText(/fällt der Bereich bei den Lernenden weg/)).toBeVisible();
    for (const n of [1, 2]) {
      await editor.getByRole("button", { name: "Hilfe hinzufügen" }).click();
      await editor.getByLabel(`Titel der Hilfe ${n}`).fill(`Tipp ${n}`);
    }
    await editor.getByLabel("Text der Hilfe 1").fill("Lies die Aufgabe noch einmal.");
    await editor.getByLabel("Hilfe 2 freigeben").selectOption("2");
    await expect(editor.getByText(/Ohne Test kann „Prüfen“ falsche Lösungen/)).toBeVisible();
    await assertNoHorizontalOverflow(page, "hints in the assignment editor");

    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor.getByRole("alert")).toContainText("Titel und einen Text geben");
    await editor.getByLabel("Text der Hilfe 2").fill("Es fehlt eine Ausgabe.");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor).toHaveCount(0);

    await page.getByRole("button", { name: "Gruß bearbeiten" }).click();
    await expect(editor.getByLabel("Titel der Hilfe 2")).toHaveValue("Tipp 2");
    await expect(editor.getByLabel("Hilfe 2 freigeben")).toHaveValue("2");
    await editor.getByRole("button", { name: "Hilfe 1 entfernen" }).click();
    await expect(editor.getByLabel("Titel der Hilfe 1")).toHaveValue("Tipp 2");
    await editor.getByLabel("Modus").selectOption({ label: "Klausur" });
    await expect(editor.getByText(/In Klausuren sehen Lernende keine Hilfen/)).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("learner opens one hint after the other, the next one after a failed check", async ({
    page,
    request,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    // The check runs in a real grader worker, which takes its time on a busy machine.
    test.slow();
    const slug = await createAssignment(request, { hints: HINTS });
    const bodies: Promise<string>[] = [];
    page.on("response", (res) => {
      if (res.url().includes("/api/v2/")) {
        bodies.push(res.text().catch(() => ""));
      }
    });
    await openAsStudent(page, slug);
    await clickMobileNavTab(page, "Üben");

    const hints = page.getByRole("region", { name: "Hilfen zu dieser Aufgabe" });
    await expect(hints).toContainText("(0/3)");
    await expect(hints).toContainText("2 weitere Hilfen sind noch gesperrt");
    await expect(hints).toContainText("wenn „Prüfen“ noch einmal ohne Erfolg bleibt");
    // Not the hints of the general practice catalogue, which belong to another task.
    await expect(page.getByRole("region", { name: /Hilfen/ })).toHaveCount(1);
    await hints.getByRole("button", { name: "Hilfe 1: Denkanstoß zeigen" }).click();
    await expect(hints.locator("strong", { hasText: "Norden" })).toBeVisible();
    await expect(hints.locator("img")).toHaveCount(0);
    await expect(hints.getByRole("button", { name: /zeigen/ })).toHaveCount(0);
    await assertNoHorizontalOverflow(page, "hints on a phone");
    expect((await Promise.all(bodies)).join("\n")).not.toMatch(/Nebelkrähe|Zebrafink/);

    await clickMobileNavTab(page, "Editor");
    await page.getByRole("button", { name: /^Prüfen/ }).first().click();
    await expect(page.getByText(/Hilfen zu dieser Aufgabe findest du unter „Üben“/)).toBeVisible({
      timeout: 20_000,
    });
    await clickMobileNavTab(page, "Üben");
    await expect(hints).toContainText("Eine weitere Hilfe ist noch gesperrt");
    await expect(hints).toContainText("noch 4-mal ohne Erfolg");
    while (!(await hints.getByText("Ändere das Wort in").isVisible())) {
      await hints.getByRole("button", { name: /^Hilfe \d: .* zeigen$/ }).click();
    }

    expect((await Promise.all(bodies)).join("\n")).not.toContain("Zebrafink");
    await assertZeroBrowserStorage(page);
    expect(pageErrors).toEqual([]);
  });

  test.describe("an open editor", () => {
    const WORKSPACE_URL = /\/api\/v2\/workspaces\/\d+$/;
    const hints = (page: Page) => page.getByRole("region", { name: "Hilfen zu dieser Aufgabe" });
    const practiceTab = (page: Page) =>
      page.locator('nav[aria-label="Ansicht wechseln"]').getByRole("tab", { name: "Üben" });
    const check = (page: Page) => page.getByRole("button", { name: /^Prüfen/ }).first().click();

    test.beforeEach(async ({ page, request }) => {
      await page.setViewportSize(VIEWPORTS.phonePortrait);
      await openAsStudent(page, await createAssignment(request, { hints: HINTS }));
      await clickMobileNavTab(page, "Üben");
      await expect(hints(page)).toBeVisible();
    });

    test("drops hints that are missing in the answer of a check", async ({ page }) => {
      // Reloading the workspace fails, so only the answer of „Prüfen“ can tell.
      await page.route(WORKSPACE_URL, (route) => route.abort());
      for (const help of [{}, { helpDisabled: true }]) {
        await page.route(/\/grade$/, (route) =>
          route.fulfill({
            json: {
              ok: true,
              engine: "python",
              passed: false,
              summary: "0 von 1 Prüfungen bestanden.",
              totalTests: 1,
              passedTests: 0,
              failedTests: 1,
              tests: [{ name: "Versteckter Test #1", hidden: true, passed: false }],
              durationMs: 1,
              ...help,
            },
          }),
        );
        await check(page);
        await expect(hints(page)).toHaveCount(0);
        await expect(practiceTab(page)).toHaveCount("helpDisabled" in help ? 0 : 1);
      }
    });

    test("hides help once the workspace is frozen", async ({ page }) => {
      await page.route(WORKSPACE_URL, async (route) => {
        const { hints: _hints, ...ws } = (await (await route.fetch()).json()) as Record<
          string,
          unknown
        >;
        await route.fulfill({ json: { ...ws, frozen: true, helpDisabled: true } });
      });
      await page.route(/\/grade$/, (route) =>
        route.fulfill({ status: 423, json: { code: "exam_workspace_frozen" } }),
      );
      await check(page);
      await expect(practiceTab(page)).toHaveCount(0);
    });
  });

  test("without hints the area is missing, and free practice keeps its catalogue", async ({
    page,
    request,
  }) => {
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await openAsStudent(page, await createAssignment(request, {}));
    await clickMobileNavTab(page, "Üben");
    await expect(page.getByRole("region", { name: "PRIMM-Übung" })).toBeVisible();
    await expect(page.getByRole("region", { name: /Hilfen/ })).toHaveCount(0);

    await page.goto("/app/werkstatt/python");
    await clickMobileNavTab(page, "Üben");
    await expect(page.getByRole("region", { name: /Hilfen/ })).toHaveCount(1);
  });

  test("a 'Klausur' offers neither hints nor practice material", async ({ page, request }) => {
    await page.setViewportSize(VIEWPORTS.laptop);
    const slug = await createAssignment(request, { hints: HINTS, preset: "exam" });
    const opened = page.waitForResponse((res) => res.url().endsWith("/open"));
    await openAsStudent(page, slug);
    expect(await (await opened).text()).not.toMatch(/Denkanstoß|Nebelkrähe|Zebrafink/);
    await expect(page.getByRole("tab", { name: "Aufgabe" }).first()).toBeVisible();
    await expect(page.getByRole("tab", { name: /Üben/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Üben/ })).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type("Üben");
    await expect(page.getByRole("option", { name: /Üben \(PRIMM/ })).toHaveCount(0);
  });
});
