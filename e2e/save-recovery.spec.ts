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

  test("pair programming waits for a failed save and keeps what is typed while it starts", async ({ page }) => {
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

    // Text typed while the join is still running becomes part of the session.
    await page.route(/\/collab\/join$/, async (route) => {
      await typeAtStart(page, "MORE");
      await route.continue();
    });
    // The same holds if the server has already answered with the text from before.
    await page.route(/\/api\/v2\/workspaces\/\d+$/, async (route) => {
      const response = await route.fetch();
      await typeAtStart(page, "LATE");
      await route.fulfill({ response });
    }, { times: 1 });
    const sent: string[] = [];
    page.on("response", (res) => {
      if (res.ok() && /\/collab\/files\/\d+\/updates$/.test(res.url())) {
        sent.push(res.request().postData() ?? "");
      }
    });
    await startPairProgramming();
    await expect(page.getByRole("button", { name: "Link kopieren" })).toBeVisible();
    expect(joins).toHaveLength(1);
    await expect(hint).toHaveCount(0);
    await expect(editorText(page)).toContainText("LATEMORESOLO");
    await expect.poll(() => sent.join()).toContain("LATEMORE");
    await expect(statusBar(page).getByText("Gespeichert")).toBeVisible();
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
