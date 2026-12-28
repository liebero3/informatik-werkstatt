import { expect, test, type Page } from "@playwright/test";
import { clickMobileNavTab, waitForLayoutSettle } from "./helpers.js";

const WORKSHOPS = ["java", "python", "sql", "web", "blocks", "automata", "struktogramm"];

const WINDOW_SIZES = [
  [320, 568],
  [390, 844],
  [667, 331],
  [844, 390],
  [932, 430],
  [1024, 768],
  [1100, 800],
] as const;

const topBar = (page: Page) => page.getByRole("banner", { name: "Werkzeugleiste" });
const moreButton = (page: Page) => topBar(page).getByRole("button", { name: "Weitere Aktionen" });
const moreMenu = (page: Page) => page.getByRole("menu", { name: "Weitere Aktionen" });

/** Names every top bar button that is covered or cut off, and every bar that is squeezed. */
async function findLayoutProblems(page: Page): Promise<readonly string[]> {
  await waitForLayoutSettle(page);
  return page.evaluate(() => {
    const problems: string[] = [];
    const nameOf = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? el.className;
    for (const button of document.querySelectorAll(".oide-zone-a button")) {
      const rect = button.getBoundingClientRect();
      for (const part of [0.1, 0.5, 0.9]) {
        const hit = document.elementFromPoint(
          rect.left + rect.width * part,
          rect.top + rect.height / 2,
        );
        if (!button.contains(hit)) {
          problems.push(`${nameOf(button)} is not tappable at ${part * 100} %`);
        }
      }
    }
    for (const bar of document.querySelectorAll(
      '.oide-toolbar, .oide-pane-header, .oide-shell-body [role="toolbar"]',
    )) {
      if (bar.checkVisibility({ visibilityProperty: true }) && bar.scrollHeight > bar.clientHeight) {
        problems.push(`${nameOf(bar)} is ${bar.clientHeight} of ${bar.scrollHeight} px high`);
      }
    }
    return problems;
  });
}

async function expectUsableBarsAtAllSizes(page: Page): Promise<void> {
  for (const [width, height] of WINDOW_SIZES) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() => findLayoutProblems(page), `Bars at ${width}x${height}`)
      .toEqual([]);
  }
}

test.describe("Bars on small screens", () => {
  test.describe("Touch", () => {
    test.use({ hasTouch: true });

    for (const moduleKind of WORKSHOPS) {
      test(`${moduleKind}: buttons neither overlap nor shrink`, async ({ page }) => {
        await page.goto(`/app/werkstatt/${moduleKind}`, { waitUntil: "domcontentloaded" });
        await expect(page.locator(".oide-zone-c .oide-toolbar").first()).toBeVisible();
        await expectUsableBarsAtAllSizes(page);
      });
    }

    test("the bars of the stage are not squeezed in a very low window", async ({ page }) => {
      await page.setViewportSize({ width: 667, height: 331 });
      await page.goto("/app/werkstatt/blocks", { waitUntil: "domcontentloaded" });
      await clickMobileNavTab(page, /Bühne/);
      await expect(page.getByRole("toolbar", { name: "Bühnen-Werkzeugleiste" })).toBeVisible();
      await expect.poll(() => findLayoutProblems(page)).toEqual([]);
    });

    test("course task: „Prüfen“ fits next to the other buttons", async ({ page }) => {
      await page.goto(
        `/app/kurs/${encodeURIComponent("2026-27/q1-q2-informatik")}/${encodeURIComponent("q1-lds/b2-queue")}`,
      );
      await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
      await expect(topBar(page).getByRole("button", { name: "Prüfen" })).toBeVisible();
      await expectUsableBarsAtAllSizes(page);

      await page.setViewportSize({ width: 320, height: 568 });
      const label = topBar(page).getByText("Prüfen");
      expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    });

    for (const [width, height] of [
      [320, 568],
      [844, 390],
    ] as const) {
      test(`${width}x${height}: the menu scrolls to its last entry`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
        await moreButton(page).click();

        const box = (await moreMenu(page).boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(height);
        const dividerHeights = await moreMenu(page)
          .locator(".oide-menu-divider")
          .evaluateAll((dividers) => dividers.map((el) => el.getBoundingClientRect().height));
        expect(dividerHeights.length).toBeGreaterThan(0);
        expect(Math.min(...dividerHeights)).toBeGreaterThanOrEqual(1);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, 2000);
        await expect(
          moreMenu(page).getByRole("button", { name: "4 Leerzeichen" }),
        ).toBeInViewport({ ratio: 1 });
        await expect(moreButton(page)).toBeInViewport({ ratio: 1 });
      });
    }

    test("landscape phone: the menu replaces the status bar", async ({ page }) => {
      const statusBar = page.getByRole("contentinfo", { name: "Statusleiste" });
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
      await expect(statusBar).toBeVisible();

      await page.setViewportSize({ width: 844, height: 390 });
      await expect(statusBar).toBeHidden();
      await moreButton(page).click();
      await expect(moreMenu(page).getByText("Nur in dieser Sitzung")).toBeVisible();
      await moreMenu(page).getByRole("menuitem", { name: "Problem melden" }).click();
      await expect(page.getByRole("dialog", { name: "Problem anonym melden" })).toBeVisible();
    });
  });

  test("mouse: the bars fit, and the shortcut hint only shows on wide windows", async ({ page }) => {
    await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".oide-zone-c .oide-toolbar").first()).toBeVisible();
    const shortcutHint = topBar(page).getByText("⌘K");
    for (const width of [320, 700, 900, 1099]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(shortcutHint, `${width} px`).toBeHidden();
    }
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect(shortcutHint).toBeVisible();
    await expectUsableBarsAtAllSizes(page);
  });

  test("the collapse buttons only exist where two panes are side by side", async ({ page }) => {
    const collapse = page.getByRole("button", { name: /einklappen$/ });
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
    await expect(collapse).toHaveCount(2);
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(collapse).toHaveCount(0);
  });

  test("python: the longer status after a run does not move the editor", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 640 });
    await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
    const toolbar = page.getByRole("toolbar", { name: "Python-Werkzeugleiste" });
    const editorTop = async () => (await page.locator(".cm-editor").first().boundingBox())!.y;
    await expect(toolbar.getByText("Bereit")).toBeVisible();
    const before = await editorTop();

    await toolbar.getByRole("button", { name: "Ausführen" }).click();
    await expect(toolbar.getByText("Erfolgreich beendet")).toBeVisible();
    expect(await editorTop()).toBe(before);
  });
});
