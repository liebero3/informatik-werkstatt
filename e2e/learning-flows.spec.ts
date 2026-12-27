import { expect, test } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertUsableBox,
  assertZeroBrowserStorage,
  clickMobileNavTab,
  loginAsDevStudentOnHome,
  trackPageErrors,
} from "./helpers.js";

test.describe("Critical learning & regression workflows", () => {
  test("#96 Free workshop drafts survive Home navigation with 0 bytes browser storage", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const editorContent = page.locator(".cm-editor .cm-content").first();
    await expect(editorContent).toBeVisible();

    const draftMarker = "// e2e-free-draft-96";
    await editorContent.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type(draftMarker, { delay: 0 });
    await expect(editorContent).toContainText(draftMarker);

    // Navigate to Home Start Page via the in-app Startseite button (SPA navigation)
    const homeBtn = page.getByRole("button", { name: "Startseite", exact: true });
    await expect(homeBtn).toBeVisible();
    await homeBtn.click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();

    // Return to Java workshop and verify the draft is still intact in RAM
    const workshopsSection = page.locator('section[aria-label="Freie Werkstätten"]');
    await workshopsSection.getByRole("button", { name: /^Java\b/i }).first().click();
    await expect(page).toHaveURL(/\/app\/werkstatt\/java$/);
    await expect(page.locator(".cm-editor .cm-content").first()).toContainText(draftMarker);

    // Shared-device invariant: 0 bytes in localStorage & sessionStorage
    await assertZeroBrowserStorage(page);
    expect(pageErrors).toEqual([]);
  });

  test("#237 Java files may have umlauts in their names and run together with Main.java", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });
    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const editorContent = page.locator(".cm-editor .cm-content").first();
    await expect(editorContent).toBeVisible();
    await editorContent.fill(
      "public class Main {\n  public static void main(String[] args) {\n    System.out.println(new Übung().text());\n  }\n}\n",
    );

    await page.getByRole("button", { name: "+ Neue Datei" }).click();
    // Decomposed on purpose, as pasted from Finder on macOS.
    await page.getByLabel("Dateiname für neue Java-Datei").fill("Übung".normalize("NFD"));
    await page.getByRole("button", { name: "Datei anlegen" }).click();
    await expect(editorContent).toContainText("public class Übung {");
    await editorContent.fill(
      'public class Übung {\n  String text() {\n    return "Grüße aus der Übung";\n  }\n}\n',
    );

    await page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: "Ausführen" })
      .click();
    await expect(page.locator('section[aria-label="Bühne und Inspektor"]')).toContainText(
      "Grüße aus der Übung",
      { timeout: 10_000 },
    );
    expect(pageErrors).toEqual([]);
  });

  test("#97 Save network error (503) before Prüfen blocks POST /grade and shows save error", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await loginAsDevStudentOnHome(page);

    // Navigate via SPA from Home Start Page to keep the RAM-only Bearer token alive
    const coursesSection = page.locator('section[aria-label="Meine Kurse und Aufgaben"]');
    await expect(coursesSection).toBeVisible({ timeout: 10_000 });
    const q1CourseBtn = coursesSection.getByRole("button", { name: /Q1\/Q2/i }).first();
    await expect(q1CourseBtn).toBeVisible({ timeout: 10_000 });
    await q1CourseBtn.click();

    const openAssignmentBtn = coursesSection
      .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/i })
      .first();
    await expect(openAssignmentBtn).toBeVisible({ timeout: 10_000 });
    await openAssignmentBtn.click();

    const editorContent = page.locator(".cm-editor .cm-content").first();
    await expect(editorContent).toBeVisible({ timeout: 10_000 });

    const gradeBtn = page.getByRole("button", { name: "Prüfen", exact: true });
    await expect(gradeBtn).toBeVisible({ timeout: 10_000 });

    // Inject HTTP 503 on workspace file save and monitor POST /grade
    let gradeRequests = 0;
    let failedSaveAttempts = 0;
    await page.route("**/api/v2/workspaces/*/files/*", async (route) => {
      if (route.request().method() === "PUT" || route.request().method() === "POST") {
        failedSaveAttempts += 1;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "service_unavailable", message: "Simulated save outage" }),
        });
        return;
      }
      await route.continue();
    });
    await page.route("**/api/v2/workspaces/*/grade", async (route) => {
      gradeRequests += 1;
      await route.continue();
    });

    // Make the workspace dirty so Prüfen must flush save first
    await editorContent.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("// e2e-dirty-before-grade-97", { delay: 0 });

    await gradeBtn.click();

    await expect(page.getByText(/Änderung noch nicht gespeichert/i).first()).toBeVisible({
      timeout: 10_000,
    });
    expect(failedSaveAttempts, "Expected at least one failed save request").toBeGreaterThan(0);
    expect(gradeRequests, "POST /grade must NOT be called when save fails").toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test("Text typed right before leaving the page is saved (iPad app: \"Fertig\" on a link page)", async ({
    page,
  }, testInfo) => {
    // This test really saves. Its own student per browser keeps the browsers, which share one
    // server, from overwriting each other's text.
    const username =
      testInfo.project.name === "webkit" ? "clara@preview.local" : "anna@preview.local";
    await page.route("**/api/v2/auth/dev-login", (route) =>
      route.continue({ postData: { ...route.request().postDataJSON(), username } }),
    );

    async function logInAndOpenAssignment() {
      await loginAsDevStudentOnHome(page);
      const coursesSection = page.locator('section[aria-label="Meine Kurse und Aufgaben"]');
      await coursesSection.getByRole("button", { name: /Q1\/Q2/i }).first().click();
      await coursesSection
        .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/i })
        .first()
        .click();
      const editorContent = page.locator(".cm-editor .cm-content").first();
      await expect(editorContent).toBeVisible({ timeout: 10_000 });
      return editorContent;
    }

    const editorContent = await logInAndOpenAssignment();
    const marker = `// e2e-leave-${Date.now()}`;
    await editorContent.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText(marker);
    await expect(editorContent).toContainText(marker);

    // The app loads about:blank before it closes the page. Autosave has not run yet.
    await page.goto("about:blank");

    await expect(await logInAndOpenAssignment()).toContainText(marker);
  });

  test("#159 Python program loads the robot level that belongs to its workspace", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    let authorization = "";
    page.on("request", (request) => {
      authorization = request.headers()["authorization"] ?? authorization;
    });
    await loginAsDevStudentOnHome(page);
    await expect.poll(() => authorization).not.toBe("");

    const created = await page.request.post("/api/v2/workspaces", {
      headers: { authorization },
      data: {
        title: "Roboter",
        moduleKind: "python",
        files: [
          {
            path: "main.py",
            content: [
              "from werkstatt import GridWorld",
              'bot = GridWorld.load("level.grid.json").robot()',
              "while bot.is_front_clear():",
              "    bot.move()",
              'print("Ziel:", bot.is_on_goal())',
            ].join("\n"),
          },
          {
            path: "level.grid.json",
            content: JSON.stringify({
              schema: "oide.gridworld.v1",
              cols: 3,
              rows: 1,
              cells: ["S.G"],
              actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
            }),
          },
        ],
      },
    });
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as { id: string };

    // Navigate inside the app to keep the RAM-only Bearer token alive
    await page.evaluate((path) => {
      window.history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/app/workspace/${id}`);

    await page
      .locator('[aria-label="Python-Werkzeugleiste"]')
      .getByRole("button", { name: "Ausführen" })
      .click();
    // A finished run with stage output switches to the stage, so wait for it before leaving.
    await expect(page.getByRole("button", { name: "Lauf als Vergleich festhalten" })).toBeVisible();
    await page.getByRole("tab", { name: "Konsole" }).first().click();
    await expect(page.getByText("Ziel: True")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test.describe("Mobile & touch workflows", () => {
    test.use({ hasTouch: true });

    test("#102 Mobile output return remembers last opened secondary output sub-tab on 390x844", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });

      await page.goto("/app/werkstatt/web", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      // Open output view on mobile and switch to secondary sub-tab "Konsole"
      await clickMobileNavTab(page, /^Ausgabe$/i);
      const inspectorSection = page.locator('section[aria-label="Bühne und Inspektor"]');
      const consoleSubTab = inspectorSection.getByRole("tab", { name: "Konsole" });
      await expect(consoleSubTab).toBeVisible();
      await consoleSubTab.click();
      await expect(consoleSubTab).toHaveAttribute("aria-selected", "true");

      // Return to Editor
      await clickMobileNavTab(page, /^Editor$/i);
      await assertUsableBox(page, page.locator(".cm-editor").first(), {
        minHeight: 140,
        minWidth: 260,
        label: "Web editor after returning from Konsole (390x844)",
      });

      // Return to Ausgabe -> must land back on "Konsole" sub-tab
      await clickMobileNavTab(page, /^Ausgabe$/i);
      await expect(consoleSubTab).toHaveAttribute("aria-selected", "true");

      await assertNoHorizontalOverflow(page, "Mobile output return on 390x844");
      expect(pageErrors).toEqual([]);
    });

    test("#116 Small height with guest banner & 390x844 <-> 844x390 rotation preserves editor content and usable height", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });

      await page.goto("/app/werkstatt/sql", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      // Guest notice banner is stacked above the editor
      const guestBanner = page.locator('[aria-label="Hinweis zum Gastmodus in SQL"]');
      await expect(guestBanner).toBeVisible();

      const editor = page.locator(".cm-editor").first();
      await assertUsableBox(page, editor, {
        minHeight: 140,
        minWidth: 260,
        label: "SQL editor with banner (390x844)",
      });

      const editorContent = editor.locator(".cm-content");
      const marker = "-- e2e-rotation-116";
      await editorContent.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type(marker, { delay: 0 });
      await expect(editorContent).toContainText(marker);

      // Rotate to tight landscape height (844x390)
      await page.setViewportSize({
        width: VIEWPORTS.phoneLandscape.width,
        height: VIEWPORTS.phoneLandscape.height,
      });
      await expect(guestBanner).toBeVisible();
      await assertUsableBox(page, editor, {
        minHeight: 80,
        minWidth: 260,
        label: "SQL editor with banner after rotation (844x390)",
      });
      await expect(editorContent).toContainText(marker);
      await assertNoHorizontalOverflow(page, "SQL rotated 844x390");

      // Rotate back to portrait (390x844)
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });
      await assertUsableBox(page, editor, {
        minHeight: 140,
        minWidth: 260,
        label: "SQL editor after rotating back (390x844)",
      });
      await expect(editorContent).toContainText(marker);
      await assertNoHorizontalOverflow(page, "SQL rotated back 390x844");

      expect(pageErrors).toEqual([]);
    });
  });

  test("#113 Pure keyboard run: Command Palette traps Tab/Shift+Tab focus and Escape restores focus", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const toolbar = page.locator('header[aria-label="Werkzeugleiste"]');
    await expect(toolbar).toBeVisible();

    // Focus a known button in the toolbar so we can verify focus restoration on Escape
    const triggerBtn = toolbar.getByRole("button", { name: "Startseite", exact: true });
    await expect(triggerBtn).toBeVisible();
    await triggerBtn.focus();
    await expect(triggerBtn).toBeFocused();

    // Open Command Palette via keyboard shortcut and wait for auto-focus on search input
    await page.keyboard.press("Control+k");
    const dialog = page.locator('[role="dialog"][aria-label="Befehlspalette"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Befehl suchen")).toBeFocused();

    const isFocusInsideDialog = async (): Promise<boolean> =>
      page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="Befehlspalette"]');
        const active = document.activeElement;
        return dlg !== null && active !== null && dlg.contains(active);
      });

    // Tab forward multiple times — focus must stay strictly trapped inside dialog
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press("Tab");
      expect(
        await isFocusInsideDialog(),
        `Focus escaped Command Palette on Tab #${i + 1}`,
      ).toBe(true);
    }

    // Shift+Tab backward multiple times — focus must stay strictly trapped inside dialog
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press("Shift+Tab");
      expect(
        await isFocusInsideDialog(),
        `Focus escaped Command Palette on Shift+Tab #${i + 1}`,
      ).toBe(true);
    }

    // Escape closes dialog and restores focus outside the dialog
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(triggerBtn).toBeFocused();
    expect(pageErrors).toEqual([]);
  });
});
