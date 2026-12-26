import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  clickMobileNavTab,
  loginAsDevStudentOnHome,
  trackPageErrors,
  waitForLayoutSettle,
} from "./helpers.js";

async function openBlocks(page: Page, viewport: { width: number; height: number }): Promise<void> {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.goto("/app/werkstatt/blocks", { waitUntil: "domcontentloaded" });
  await expect(program(page)).toBeVisible();
}

const program = (page: Page): Locator => page.getByRole("group", { name: "Blockprogramm" });

const blockButton = (page: Page, name: string): Locator =>
  program(page).getByRole("button", { name, exact: true });

const paletteButton = (page: Page, name: string): Locator =>
  page.locator("#oide-blocks-palette-drawer").getByRole("button", { name, exact: true });

async function deleteAllBlocks(page: Page): Promise<void> {
  const rows = program(page).locator("[data-block-id] .oide-blk-name");
  while ((await rows.count()) > 0) {
    const before = await rows.count();
    await rows.first().click();
    await page.getByRole("button", { name: "Block löschen" }).click();
    await expect.poll(() => rows.count()).toBeLessThan(before);
  }
}

/** Reads the nesting from the page: `Wiederhole 4 mal(…)`, both parts of a condition with `|`. */
function readStructure(page: Page): Promise<string> {
  return program(page).evaluate((root) => {
    const read = (list: Element): string =>
      [...list.children]
        .filter((child) => child.matches("[data-block-id]"))
        .map((block) => {
          const name = block.querySelector(".oide-blk-name")?.getAttribute("aria-label") ?? "?";
          const bodies = [...block.children].filter((c) => c.matches(".oide-blk-mouth"));
          return bodies.length === 0 ? name : `${name}(${bodies.map(read).join(" | ")})`;
        })
        .join(", ");
    return [...root.querySelectorAll("section")].map(read).join(" / ");
  });
}

test.describe("Blocks puzzle editor (#148)", () => {
  test.describe("by tapping", () => {
    test.use({ hasTouch: true });

    test("builds a loop with Wenn/Sonst inside and runs both branches (768x1024)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await page.getByLabel("Block-Vorlage auswählen").selectOption("maze");
      await expect(blockButton(page, "Solange nicht am Ziel?")).toBeVisible();
      await deleteAllBlocks(page);
      await expect(program(page).getByRole("button", { name: /^Hier einfügen/ })).toHaveCount(1);

      // Every new bracket takes the insertion mark inside, so tapping block after block nests them.
      await paletteButton(page, "Wiederhole 4×").tap();
      await paletteButton(page, "Wenn / Sonst").tap();
      await paletteButton(page, "Schritt vor").tap();
      await program(page).getByRole("button", { name: /Sonst-Teil öffnen/ }).tap();
      await paletteButton(page, "Rechts drehen").tap();
      await paletteButton(page, "Sage Text").tap();
      // Tap a seam between two existing blocks
      await program(page)
        .getByRole("button", { name: "Hier einfügen: nach „Rechts drehen“" })
        .tap();
      await paletteButton(page, "Markieren").tap();

      expect(await readStructure(page)).toBe(
        "Wiederhole 4 mal(Wenn vor mir frei? dann(Schritt vor | " +
          "Rechts drehen, Feld markieren, Sage Hallo!))",
      );

      // The robot walks three free fields and meets the wall in round four: "Sonst" runs once.
      await page
        .getByRole("toolbar", { name: "Blöcke-Steuerung" })
        .getByRole("button", { name: "Ausführen" })
        .tap();
      const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
      await expect(inspector.getByText("Block-Zeitreise").or(inspector.locator("canvas"))).toBeVisible();
      await inspector.getByRole("tab", { name: "Variablen" }).tap();
      await expect(inspector.locator("pre")).toHaveText("Hallo!");

      await clickMobileNavTab(page, /^Editor$/i);
      expect(await readStructure(page)).toContain("Sage Hallo!");
      await assertNoHorizontalOverflow(page, "Blocks editor on 768x1024");
      await assertZeroBrowserStorage(page);
      expect(pageErrors).toEqual([]);
    });

    for (const viewport of [VIEWPORTS.phonePortrait, VIEWPORTS.tabletPortrait]) {
      test(`deep nesting keeps 48 px targets that do not overlap (${viewport.width}px)`, async ({
        page,
      }) => {
        await openBlocks(page, viewport);
        for (const name of ["Wiederhole 4×", "Wenn / Sonst", "Wiederhole 4×", "Wenn / Sonst"]) {
          await paletteButton(page, name).tap();
        }
        await paletteButton(page, "Setze Variable").tap();
        await waitForLayoutSettle(page);

        const boxes = await page.locator(".oide-blk-editor").evaluate((editor) =>
          [...editor.querySelectorAll("button, input, select")].map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return {
              label: element.getAttribute("aria-label") ?? element.textContent ?? "",
              isSeam: element.matches('[data-open="false"] > .oide-blk-insert'),
              x,
              y,
              width,
              height,
            };
          }),
        );
        expect(boxes.length).toBeGreaterThan(20);
        for (const box of boxes) {
          expect(Math.round(box.height), `height of "${box.label}"`).toBeGreaterThanOrEqual(48);
          expect(Math.round(box.width), `width of "${box.label}"`).toBeGreaterThanOrEqual(48);
        }
        const seams = boxes.filter((box) => box.isSeam).sort((a, b) => a.y - b.y);
        expect(seams.length).toBeGreaterThan(8);
        for (const [index, seam] of seams.slice(1).entries()) {
          expect(
            seam.y - seams[index]!.y,
            `distance between "${seams[index]!.label}" and "${seam.label}"`,
          ).toBeGreaterThanOrEqual(47.5);
          expect(seam.x + seam.width).toBeLessThanOrEqual(viewport.width);
        }
        await assertNoHorizontalOverflow(page, `Deep nesting on ${viewport.width}px`);
      });
    }
  });

  test("keyboard: select, move into and out of a loop, delete, focus stays in place", async ({
    page,
  }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const width = blockButton(page, "Stiftdicke 3");
    await width.focus();
    await page.keyboard.press("Enter");
    await expect(width).toHaveAttribute("aria-pressed", "true");

    await page.keyboard.press("Alt+ArrowDown");
    await expect(width).toBeFocused();
    expect(await readStructure(page)).toBe(
      "Stiftfarbe Blau, Wiederhole 6 mal(Stiftdicke 3, Gehe 80 vor, Drehe 60° links), " +
        "Sage Sechseck fertig!",
    );
    await page.keyboard.press("Alt+ArrowUp");
    await page.keyboard.press("Alt+ArrowUp");
    await expect(width).toBeFocused();
    expect(await readStructure(page)).toMatch(/^Stiftdicke 3, Stiftfarbe Blau, /);

    await page.keyboard.press("Delete");
    await expect(width).toHaveCount(0);
    const mark = program(page).getByRole("button", { name: "Hier einfügen: am Anfang des Programms" });
    await expect(mark).toBeFocused();
    await expect(mark).toHaveAttribute("aria-pressed", "true");
  });

  test("typing a value never saves half-finished input", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const steps = program(page).getByRole("spinbutton", { name: "Schritte vorwärts" });
    await steps.fill("");
    await expect(blockButton(page, "Gehe 80 vor")).toBeVisible();
    await steps.pressSequentially("12.5");
    await expect(blockButton(page, "Gehe 12,5 vor")).toBeVisible();
    await steps.fill("");
    await steps.blur();
    await expect(steps).toHaveValue("12.5");
  });

  test("a program that cannot be read is shown read-only and never overwritten", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1024, height: 768 });

    const writes: string[] = [];
    let brokenFiles = 0;
    await page.route("**/api/v2/**", async (route) => {
      const request = route.request();
      if (request.method() === "PUT" && request.url().includes("/files/")) {
        writes.push(request.url());
      }
      const response = await route.fetch();
      const body = await response.text();
      if (!body.includes('"blocks.json"')) {
        await route.fulfill({ response, body });
        return;
      }
      // Cut the pupil's program in half, as after an interrupted write.
      const json = JSON.parse(body, (_key, value: unknown) => {
        if (typeof value === "object" && value !== null && "content" in value && "path" in value) {
          brokenFiles += 1;
          return { ...value, content: '{"schema":"oide.blocks.v1","mode":"turtle","fibers":[{"id":' };
        }
        return value;
      }) as unknown;
      await route.fulfill({ response, json });
    });

    await loginAsDevStudentOnHome(page);
    const courses = page.locator('section[aria-label="Meine Kurse und Aufgaben"]');
    await courses.getByRole("button", { name: /Kl\. 6/ }).first().click();
    await courses
      .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/i })
      .first()
      .click();

    await expect(
      page.getByText("Programm konnte nicht gelesen werden — bitte Seite neu laden."),
    ).toBeVisible();
    expect(brokenFiles).toBeGreaterThan(0);

    // No stand-in program, nothing to insert, no template that would replace the file
    await expect(program(page)).toHaveCount(0);
    await expect(page.locator("#oide-blocks-palette-drawer")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Bausteine/ })).toHaveCount(0);
    await expect(page.getByLabel("Block-Vorlage auswählen")).toBeDisabled();

    // Leaving the page flushes pending saves; there must be none.
    await page.getByRole("button", { name: "Startseite", exact: true }).click();
    await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
    expect(writes).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
