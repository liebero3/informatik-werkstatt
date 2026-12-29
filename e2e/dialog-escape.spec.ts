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

/** Types in the very moment in which the search field gets into the page, like a quick typist. */
async function typeOnceFieldIsThere(page: Page, label: string, text: string): Promise<void> {
  await page.evaluate(
    ([name, typed]) => {
      new MutationObserver((_changes, observer) => {
        if (document.querySelector(`[aria-modal="true"] input[aria-label="${name}"]`) !== null) {
          observer.disconnect();
          document.execCommand("insertText", false, typed);
        }
      }).observe(document.body, { childList: true, subtree: true });
    },
    [label, text] as const,
  );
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

  test("closes the dialog and leaves the side bar below it open", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openNewAssignment(page, "start = 1\n");
    await page.getByRole("button", { name: "Seitenleiste öffnen" }).first().click();
    await page.getByRole("tab", { name: "Projektdateien" }).click();
    const trigger = page.getByRole("button", { name: /Im Projekt suchen/ });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(anyDialog(page).getByLabel("Suchbegriff")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(anyDialog(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toBeInViewport();
  });

  test("belongs to the dialog that is still there after going back", async ({ page }) => {
    await page.setViewportSize(VIEWPORTS.laptop);
    await page.goto("/app");
    await page.getByRole("button", { name: "Python", exact: true }).first().click();
    await page.locator(".cm-content").first().click();
    await page.keyboard.type("# neu");
    await chooseCommand(page, "Üben (PRIMM & Parsons) öffnen");
    const practiceDialog = page.getByRole("dialog", { name: practice.name });
    await expect(practiceDialog).toBeVisible();
    await chooseCommand(page, "Freie Werkstatt auf Vorlage zurücksetzen");
    const question = page.getByRole("alertdialog", { name: /Vorlage zurücksetzen/ });
    await expect(question.getByRole("button", { name: "Abbrechen" })).toBeFocused();
    await page.goBack();
    await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
    await expect(question).toHaveCount(0);
    await expect(practiceDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(practiceDialog).toHaveCount(0);
  });

  test("gives the focus back although the dialog could not be loaded at first", async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS.laptop);
    await openNewAssignment(page, "start = 1\n");
    const chunk = /\/ProjectSearchModal[^/]*\.js$/;
    const answer = Promise.withResolvers<void>();
    await page.route(chunk, async (route) => {
      await answer.promise;
      await route.abort();
    });
    const trigger = page.getByRole("button", { name: "Suchen öffnen" });
    await trigger.focus();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(anyDialog(page)).toContainText("wird geladen");
    await expect(anyDialog(page)).toBeFocused();
    answer.resolve();
    const tryAgain = anyDialog(page).getByRole("button", { name: "Erneut versuchen" });
    await tryAgain.focus();
    await page.unroute(chunk);
    await page.keyboard.press("Enter");
    await expect(anyDialog(page).getByLabel("Suchbegriff")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(anyDialog(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("keeps Tab in the question before a shared device is wiped", async ({ page }) => {
    await page.setViewportSize(VIEWPORTS.laptop);
    await page.goto("/app");
    await page.getByLabel(/Gemeinsames Gerät/).first().check();
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
    const trigger = page.getByRole("button", { name: /iPad.*leeren/ }).first();
    await trigger.click();
    const question = page.getByRole("alertdialog", { name: "iPad-Sitzung wirklich leeren?" });
    await expect(question.getByRole("button", { name: "Abbrechen" })).toBeFocused();
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press("Tab");
      await expect(question.locator(":focus")).toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});

test("the command palette keeps what is typed the moment it opens", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  await openNewAssignment(page, "start = 1\n");
  await page.getByRole("button", { name: "Suchen öffnen" }).focus();
  // The second time, the search of the first time must be gone as well.
  for (const command of ["Üben (PRIMM & Parsons) öffnen", "Glossar (DaZ) öffnen"]) {
    await typeOnceFieldIsThere(page, "Befehl suchen", command);
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("option", { name: command })).toHaveCount(1);
    await expect(page.getByRole("combobox", { name: "Befehl suchen" })).toHaveValue(command);
    await page.keyboard.press("Enter");
  }
  await expect(page.getByRole("dialog", { name: /Glossar/ })).toBeVisible();
});

test("the glossary keeps what is typed the moment it opens", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  await openNewAssignment(page, "start = 1\n");
  // Above „Üben“ nothing else renders again while the glossary opens. That would hide a search
  // field that is only cleared after the first paint.
  await chooseCommand(page, "Üben (PRIMM & Parsons) öffnen");
  await expect(page.getByRole("button", { name: "Übungsfenster schließen" })).toBeFocused();
  await typeOnceFieldIsThere(page, "Fachbegriff suchen", "Queue");
  await chooseCommand(page, "Glossar (DaZ) öffnen");
  const glossary = page.getByRole("dialog", { name: /Glossar/ });
  await expect(glossary.getByLabel("Fachbegriff suchen")).toBeFocused();
  await expect(glossary.getByRole("listitem").first()).toContainText("Queue");
  await expect(glossary.getByRole("button", { name: "Leeren" })).toBeVisible();
  await expect(glossary.getByLabel("Fachbegriff suchen")).toHaveValue("Queue");
});

test("a dialog that replaces another one takes over focus and way back", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS.laptop);
  await openNewAssignment(page, "start = 1\n");
  const trigger = page.getByRole("button", { name: "Suchen öffnen" });
  const search = page.getByRole("combobox", { name: "Befehl suchen" });
  await trigger.focus();
  await page.keyboard.press("?");
  await expect(anyDialog(page).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(anyDialog(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await chooseCommand(page, "Üben (PRIMM & Parsons) öffnen");
  const practiceClose = page.getByRole("button", { name: "Übungsfenster schließen" });
  await expect(practiceClose).toBeFocused();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Tastenkürzel" }).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(practiceClose).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
