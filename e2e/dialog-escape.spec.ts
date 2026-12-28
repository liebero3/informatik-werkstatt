import { expect, test, type Page } from "@playwright/test";
import { VIEWPORTS } from "./helpers.js";
import { openNewAssignment } from "./save-helpers.js";

/**
 * Presses Escape in the very moment in which the dialog gets into the page, before the browser
 * paints it. A test that presses the key itself is almost always later.
 */
async function pressEscapeOnceOpen(page: Page, name: string): Promise<() => Promise<boolean>> {
  await page.evaluate((label) => {
    Object.assign(window, { wasEscapePressed: false });
    new MutationObserver((_changes, observer) => {
      const dialogs = [...document.querySelectorAll('[aria-modal="true"]')];
      const isOpen = dialogs.some((dialog) => {
        const title = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
        return (dialog.getAttribute("aria-label") ?? title?.textContent ?? "").includes(label);
      });
      if (isOpen) {
        observer.disconnect();
        Object.assign(window, { wasEscapePressed: true });
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      }
    }).observe(document.body, { childList: true, subtree: true });
  }, name);
  return () => page.evaluate(() => Reflect.get(window, "wasEscapePressed") === true);
}

const anyDialog = (page: Page) => page.locator('[aria-modal="true"]');

async function chooseCommand(page: Page, name: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Befehl suchen" }).fill(name);
  await expect(page.getByRole("option", { name })).toHaveCount(1);
  await page.keyboard.press("Enter");
}

test.describe("Escape right after a dialog has opened", () => {
  const dialogs: { name: string; open: (page: Page) => Promise<void> }[] = [
    { name: "Befehlspalette", open: (page) => page.keyboard.press("ControlOrMeta+k") },
    { name: "Tastenkürzel", open: (page) => page.keyboard.press("?") },
    { name: "Suchen & Ersetzen", open: (page) => page.keyboard.press("ControlOrMeta+Shift+f") },
    { name: "Verlauf", open: (page) => chooseCommand(page, "Verlauf / Snapshots öffnen") },
    { name: "Glossar", open: (page) => chooseCommand(page, "Glossar (DaZ) öffnen") },
    { name: "Üben", open: (page) => chooseCommand(page, "Üben (PRIMM & Parsons) öffnen") },
  ];
  for (const { name, open } of dialogs) {
    test(`closes „${name}“ and gives the focus back`, async ({ page }) => {
      await page.setViewportSize(VIEWPORTS.laptop);
      await openNewAssignment(page, "start = 1\n");
      const trigger = page.getByRole("button", { name: "Suchen öffnen" });
      const closeAtOnce = async () => {
        await trigger.focus();
        const wasPressed = await pressEscapeOnceOpen(page, name);
        await open(page);
        await expect.poll(wasPressed).toBe(true);
        await expect(anyDialog(page)).toHaveCount(0);
        await expect(trigger).toBeFocused();
      };
      // Some dialogs are still being loaded now.
      await closeAtOnce();

      await open(page);
      await expect(anyDialog(page).locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(anyDialog(page)).toHaveCount(0);
      await expect(trigger).toBeFocused();

      // Now all of them open at once.
      await closeAtOnce();
    });
  }

  const search = { name: "Suchen & Ersetzen", open: "ControlOrMeta+Shift+f" };
  const palette = { name: "Befehlspalette", open: "ControlOrMeta+k" };
  const practice = { name: "Üben (PRIMM & Parsons)", open: "" };
  for (const [lower, upper] of [
    [search, palette],
    [palette, search],
    [practice, search],
    [practice, palette],
  ] as const) {
    test(`closes only „${upper.name}“ above „${lower.name}“`, async ({ page }) => {
      await page.setViewportSize(VIEWPORTS.laptop);
      await openNewAssignment(page, "start = 1\n");
      const trigger = page.getByRole("button", { name: "Suchen öffnen" });
      await trigger.focus();
      if (lower === practice) {
        await chooseCommand(page, "Üben (PRIMM & Parsons) öffnen");
      } else {
        await page.keyboard.press(lower.open);
      }
      const lowerDialog = page.getByRole("dialog", { name: lower.name });
      await expect(lowerDialog.locator(":focus")).toHaveCount(1);

      const wasPressed = await pressEscapeOnceOpen(page, upper.name);
      await page.keyboard.press(upper.open);
      await expect.poll(wasPressed).toBe(true);
      await expect(page.getByRole("dialog", { name: upper.name })).toHaveCount(0);
      await expect(lowerDialog.locator(":focus")).toHaveCount(1);

      await page.keyboard.press("Escape");
      await expect(anyDialog(page)).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  }

  test("closes the dialog and leaves the fullscreen as it is", async ({ page }) => {
    await page.setViewportSize(VIEWPORTS.laptop);
    await openNewAssignment(page, "start = 1\n");
    await page.getByRole("button", { name: "Arbeitsbereich im Vollbild" }).click();
    const leaveFullscreen = page.getByRole("button", { name: "Vollbild beenden" });
    await expect(leaveFullscreen).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(anyDialog(page).locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(anyDialog(page)).toHaveCount(0);
    await expect(leaveFullscreen).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(leaveFullscreen).toHaveCount(0);
  });
});
