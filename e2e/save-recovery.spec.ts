import { expect, test } from "@playwright/test";
import { SAVE_URL, editorText, openNewAssignment, statusBar, typeAtStart } from "./save-helpers.js";

test.describe("Saving recovers on its own", () => {
  test("the status bar settles after an autosave and after a lost connection", async ({ page }) => {
    await openNewAssignment(page, "start = 1\n");

    await typeAtStart(page, "a");
    await expect(statusBar(page).getByText("Speichert…")).toBeVisible();
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();

    await page.route(SAVE_URL, (route) => route.abort("internetdisconnected"));
    await typeAtStart(page, "b");
    await expect(statusBar(page).getByText("Speicherfehler")).toBeVisible();

    const question = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    const dialog = await question;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();

    const nextSave = page.waitForResponse(
      (res) => SAVE_URL.test(res.url()) && res.request().method() === "PUT",
    );
    await page.unroute(SAVE_URL);
    const saved = await nextSave;
    expect((saved.request().postDataJSON() as { content: string }).content).toMatch(
      /^(ab|ba)start/,
    );
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();
  });

  test("without a status bar the banner offers the retry", async ({ page }) => {
    await openNewAssignment(page, "start = 1\n");
    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503 }));
    await typeAtStart(page, "a");
    await expect(statusBar(page).getByText("Speicherfehler")).toBeVisible();

    const banner = page.getByRole("alert").filter({ hasText: "Speicherfehler" });
    const retry = banner.getByRole("button", { name: "Erneut speichern" });
    const reportProblem = banner.getByRole("button", { name: "Problem melden" });
    for (const [width, height] of [
      [320, 568],
      [844, 390],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(statusBar(page)).toBeHidden();
      await expect(banner.getByText("Speicherfehler")).toBeInViewport({ ratio: 1 });
      await expect(retry).toBeInViewport({ ratio: 1 });
      await expect(reportProblem).toBeInViewport({ ratio: 1 });
    }

    await page.unroute(SAVE_URL);
    await retry.click();
    await expect(banner).toHaveCount(0);
  });

  test("pair programming does not start while solo text is unsaved", async ({ page }) => {
    await openNewAssignment(page, "start = 1\n");
    await typeAtStart(page, "a");
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();

    const hint = page.getByRole("status", { name: "Partnerarbeit-Hinweis" });
    const joins: string[] = [];
    page.on("request", (req) => {
      if (req.url().endsWith("/collab/join")) {
        joins.push(req.url());
      }
    });
    const startPairProgramming = async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Partnerarbeit");
      await page.keyboard.press("Enter");
    };

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503 }));
    await typeAtStart(page, "SOLO");
    await startPairProgramming();
    await expect(hint).toContainText(
      "noch nicht alles gespeichert",
    );
    await expect(editorText(page)).toContainText("SOLO");
    expect(joins).toHaveLength(0);

    await page.unroute(SAVE_URL);
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible({ timeout: 20_000 });

    // Text typed while the join is still running must not be replaced or saved over shared text.
    await page.route(/\/collab\/join$/, async (route) => {
      await typeAtStart(page, "MORE");
      await route.continue();
    });
    await startPairProgramming();
    await expect(hint).toContainText("noch nicht alles gespeichert");
    await expect(editorText(page)).toContainText("MORESOLO");
    await page.unroute(/\/collab\/join$/);
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();

    // The same holds if that text is already saved, but the shared text was read before.
    await page.route(/\/files\/\d+\/state$/, async (route) => {
      const response = await route.fetch();
      const saved = page.waitForResponse((res) => res.request().method() === "PUT" && res.ok());
      await typeAtStart(page, "LATE");
      await saved;
      await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();
      await route.fulfill({ response });
    });
    // Until the server has ended the first session, it would hand out the old text again.
    await page.route(/\/collab\/leave$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.continue();
    });
    await startPairProgramming();
    await expect(hint).toContainText("noch nicht alles gespeichert");
    await expect(editorText(page)).toContainText("LATEMORESOLO");
    await page.unroute(/\/files\/\d+\/state$/);

    await startPairProgramming();
    await expect(page.getByRole("button", { name: "Link kopieren" })).toBeVisible();
    expect(joins).toHaveLength(3);
    await expect(hint).toHaveCount(0);
    await expect(editorText(page)).toContainText("LATEMORESOLO");
  });

  test("closing the tab asks first while a large file is unsaved", async ({ page }) => {
    await openNewAssignment(page, `start = 1\n${"# Messwerte 1;2;3\n".repeat(3_500)}`);
    await typeAtStart(page, "a");

    const saving = page.waitForRequest((req) => SAVE_URL.test(req.url()) && req.method() === "PUT");
    const question = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    const dialog = await question;
    expect(dialog.type()).toBe("beforeunload");
    await saving;
    await dialog.dismiss();
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();
  });
});
