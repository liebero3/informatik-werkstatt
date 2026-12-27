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
import { createDefaultBlocksSource } from "../packages/edu-modules/src/blocks/examples.js";

async function openBlocks(page: Page, viewport: { width: number; height: number }): Promise<void> {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.goto("/app/werkstatt/blocks", { waitUntil: "domcontentloaded" });
  await expect(program(page)).toBeVisible();
}

const program = (page: Page): Locator => page.getByRole("group", { name: "Blockprogramm" });

const blockButton = (page: Page, name: string): Locator =>
  program(page).getByRole("button", { name, exact: true });

const seamAfter = (page: Page, name: string): Locator =>
  program(page).getByRole("button", { name: `Hier einfügen: nach „${name}“`, exact: true });

const paletteButton = (page: Page, name: string): Locator =>
  page.locator("#oide-blocks-palette-drawer").getByRole("button", { name, exact: true });

const templateSelect = (page: Page): Locator => page.getByLabel("Block-Vorlage auswählen");

const replaceDialog = (page: Page): Locator =>
  page.getByRole("alertdialog", { name: "Dein Programm durch die Vorlage ersetzen?" });

async function loadTemplate(page: Page, id: string): Promise<void> {
  await templateSelect(page).selectOption(id);
  await replaceDialog(page).getByRole("button", { name: "Programm ersetzen" }).click();
}

const activeMark = (page: Page): Locator => program(page).locator(".oide-blk-seam[data-active=true]");

/** Taps an element that is already on screen and returns how far it moved because of the tap. */
async function measureShiftOnTap(page: Page, target: Locator): Promise<number> {
  await target.scrollIntoViewIfNeeded();
  await waitForLayoutSettle(page);
  const readTop = () => target.evaluate((element) => element.getBoundingClientRect().top);
  const before = await readTop();
  await target.tap();
  await waitForLayoutSettle(page);
  return Math.abs((await readTop()) - before);
}

async function deleteAllBlocks(page: Page): Promise<void> {
  const rows = program(page).locator("[data-block-id] .oide-blk-name");
  while ((await rows.count()) > 0) {
    const before = await rows.count();
    await rows.first().click();
    await page.getByRole("button", { name: "Block löschen" }).click();
    await expect.poll(() => rows.count()).toBeLessThan(before);
  }
}

const TWO_SCRIPTS = JSON.stringify({
  schema: "oide.blocks.v1",
  mode: "turtle",
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [{ id: "go", kind: "turtle_forward", steps: { kind: "number", value: 10 } }],
    },
    {
      id: "signal",
      trigger: "on_broadcast",
      eventName: "los",
      blocks: [{ id: "say", kind: "say", text: { kind: "string", value: "Hallo!" } }],
    },
  ],
});

/** Serves `content` as the pupil's file of the course task and records every attempt to save. */
async function replaceBlocksFile(
  page: Page,
  content: string,
  { frozen }: { readonly frozen?: boolean } = {},
): Promise<{ readonly writes: readonly string[]; readonly replacements: number }> {
  const file = { writes: [] as string[], replacements: 0 };
  await page.route("**/api/v2/**", async (route) => {
    const request = route.request();
    if (request.method() === "PUT" && request.url().includes("/files/")) {
      file.writes.push(request.url());
    }
    const response = await route.fetch();
    const body = await response.text();
    if (!body.includes('"blocks.json"')) {
      await route.fulfill({ response, body });
      return;
    }
    const json = JSON.parse(body, (key, value: unknown) => {
      if (key === "frozen" && frozen !== undefined) {
        return frozen;
      }
      if (typeof value === "object" && value !== null && "content" in value && "path" in value) {
        file.replacements += 1;
        return { ...value, content };
      }
      return value;
    }) as unknown;
    await route.fulfill({ response, json });
  });
  return file;
}

async function openCourseBlocksTask(page: Page): Promise<void> {
  const courses = page.locator('section[aria-label="Meine Kurse und Aufgaben"]');
  await courses.getByRole("button", { name: /Kl\. 6/ }).first().click();
  await courses
    .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/i })
    .first()
    .click();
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
      await loadTemplate(page, "maze");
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

  test.describe("steady under the finger", () => {
    test.use({ hasTouch: true });

    test("moving the insertion mark never moves the tapped element", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await loadTemplate(page, "maze");
      const seams = program(page).getByRole("button", { name: /^Hier einfügen/ });
      const count = await seams.count();
      expect(count).toBeGreaterThan(8);
      for (let index = 0; index < count; index += 1) {
        const seam = seams.nth(index);
        expect(await measureShiftOnTap(page, seam), `insertion point ${index}`).toBeLessThan(1);
        await expect(seam).toHaveAttribute("aria-pressed", "true");
      }

      // An opened "Sonst" stays open when the mark leaves it for a place further down.
      await program(page).getByRole("button", { name: /Sonst-Teil öffnen/ }).first().tap();
      const last = seams.last();
      expect(await measureShiftOnTap(page, last)).toBeLessThan(1);

      const rows = program(page).locator(".oide-blk-name");
      for (let index = 0; index < (await rows.count()); index += 2) {
        expect(await measureShiftOnTap(page, rows.nth(index)), `block ${index}`).toBeLessThan(1);
      }
    });

    test("tapping into a value field moves neither the field nor the insertion mark", async ({
      page,
    }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      const mark = seamAfter(page, "Stiftfarbe Blau");
      await mark.tap();
      for (const field of [
        program(page).getByRole("spinbutton", { name: "Grad links" }),
        program(page).getByRole("textbox", { name: "Ausgabetext" }),
        program(page).getByRole("combobox", { name: "Stiftfarbe wählen" }),
      ]) {
        expect(await measureShiftOnTap(page, field)).toBeLessThan(1);
        await expect(field).toBeFocused();
        await expect(mark).toHaveAttribute("aria-pressed", "true");
        await expect(program(page).locator("[data-selected=true]")).toHaveCount(0);
      }
    });

    test("the bin only deletes what is selected and shows the place afterwards", async ({
      page,
    }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await blockButton(page, "Gehe 80 vor").tap();
      const bin = page.getByRole("button", { name: "Block löschen" });
      await expect(bin).toHaveAttribute("aria-disabled", "false");

      // The mark moves elsewhere: nothing is selected any more
      await seamAfter(page, "Sage Sechseck fertig!").tap();
      await expect(program(page).locator("[data-selected=true]")).toHaveCount(0);
      await expect(bin).toHaveAttribute("aria-disabled", "true");
      await bin.tap({ force: true });
      await expect(blockButton(page, "Gehe 80 vor")).toBeVisible();

      // A selected block that was scrolled away: the view follows to where it was
      for (let index = 0; index < 6; index += 1) {
        await paletteButton(page, "Gehe 60 vor").tap();
      }
      await blockButton(page, "Stiftfarbe Blau").tap();
      await program(page).evaluate((tree) => {
        tree.scrollTop = tree.scrollHeight;
      });
      await expect(blockButton(page, "Stiftfarbe Blau")).not.toBeInViewport();
      await bin.tap();
      await expect(blockButton(page, "Stiftfarbe Blau")).toHaveCount(0);
      await expect(activeMark(page).getByRole("button")).toBeInViewport({ ratio: 0.9 });
    });

    test("names the insertion point while it is out of sight and leads back to it", async ({
      page,
    }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      const hint = page.getByRole("button", { name: /^Einfügestelle zeigen/ });
      for (let index = 0; index < 6; index += 1) {
        await paletteButton(page, "Gehe 60 vor").tap();
      }
      await seamAfter(page, "Stiftfarbe Blau").tap();
      await expect(hint).toHaveCount(0);
      await program(page).evaluate((tree) => {
        tree.scrollTop = tree.scrollHeight;
      });
      await expect(hint).toHaveAccessibleName("Einfügestelle zeigen: nach „Stiftfarbe Blau“");
      await hint.tap();
      await expect(activeMark(page).getByRole("button")).toBeInViewport({ ratio: 0.9 });
      await expect(activeMark(page).getByRole("button")).toBeFocused();
      await expect(hint).toHaveCount(0);
    });

    test("tapping the spine or the foot of a bracket selects the bracket", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      const loop = program(page).locator("[data-bracket=true]");
      const loopName = blockButton(page, "Wiederhole 6 mal");
      for (const part of ["spine", "foot"]) {
        await blockButton(page, "Stiftfarbe Blau").tap();
        await expect(loopName).toHaveAttribute("aria-pressed", "false");
        const box = (await loop.boundingBox())!;
        await loop.tap({
          position: part === "spine" ? { x: 8, y: box.height / 2 } : { x: 120, y: box.height - 24 },
        });
        await expect(loopName, part).toHaveAttribute("aria-pressed", "true");
      }
    });
  });

  test("loading a template asks before it deletes blocks", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    await templateSelect(page).selectOption("maze");
    await expect(replaceDialog(page).getByRole("button", { name: "Abbrechen" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(replaceDialog(page)).toHaveCount(0);
    await expect(blockButton(page, "Gehe 80 vor")).toBeVisible();
    await expect(templateSelect(page)).toHaveValue("hexagon");

    await loadTemplate(page, "maze");
    await expect(blockButton(page, "Solange nicht am Ziel?")).toBeVisible();
    await expect(templateSelect(page)).toHaveValue("maze");

    // Nothing to lose, nothing to ask
    await deleteAllBlocks(page);
    await templateSelect(page).selectOption("hexagon");
    await expect(blockButton(page, "Gehe 80 vor")).toBeVisible();
    await expect(replaceDialog(page)).toHaveCount(0);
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

  test("keyboard: opening an empty Sonst leads into it", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    await paletteButton(page, "Wenn / Sonst").click();
    await program(page).getByRole("button", { name: /Sonst-Teil öffnen/ }).focus();
    await page.keyboard.press("Enter");
    await expect(
      program(page).getByRole("button", { name: /^Hier einfügen: im Sonst-Teil/ }),
    ).toBeFocused();
  });

  test("keyboard: a block that moves into a folded script opens it and keeps the focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await replaceBlocksFile(page, TWO_SCRIPTS);
    await loginAsDevStudentOnHome(page);
    await openCourseBlocksTask(page);
    const fold = program(page).getByRole("button", { name: /^Bausteine von „Wenn Signal/ });
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "false");

    const block = blockButton(page, "Gehe 10 vor");
    await block.focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    const signal = program(page).getByRole("region", { name: "Wenn Signal „los“ kommt" });
    await expect(signal.getByRole("button", { name: "Gehe 10 vor", exact: true })).toBeFocused();

    await page.keyboard.press("Alt+ArrowUp");
    await expect(signal.locator("[data-block-id]")).toHaveCount(1);
    await expect(block).toBeFocused();
  });

  test("recently used blocks belong to the world of the program", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    await loadTemplate(page, "maze");
    await paletteButton(page, "Schritt vor").click();
    await paletteButton(page, "Solange").click();
    await page.getByRole("button", { name: "Bausteine ausblenden" }).click();
    const recent = page.getByRole("group", { name: "Zuletzt benutzte Bausteine" });
    await expect(recent.getByRole("button")).toHaveText(["Solange", "Schritt vor"]);

    await loadTemplate(page, "hexagon");
    await expect(blockButton(page, "Gehe 80 vor")).toBeVisible();
    await expect(recent).toHaveCount(0);
  });

  test("a frozen program uses the full width on phones", async ({ page }) => {
    await replaceBlocksFile(page, TWO_SCRIPTS, { frozen: true });
    await loginAsDevStudentOnHome(page);
    await openCourseBlocksTask(page);
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await expect(blockButton(page, "Gehe 10 vor")).toBeVisible();
    await expect(program(page).getByRole("button", { name: /^Hier einfügen/ })).toHaveCount(0);
    const margin = await program(page).evaluate((tree) => {
      const block = tree.querySelector("[data-block-id]")!;
      return tree.getBoundingClientRect().right - block.getBoundingClientRect().right;
    });
    expect(margin).toBeLessThanOrEqual(12);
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

    // The smallest pen is 1: "0.5" must become 1, not "1" followed by ".5"
    const width = program(page).getByRole("spinbutton", { name: "Stiftdicke" });
    await width.fill("");
    await width.pressSequentially("0.5");
    await expect(width).toHaveValue("0.5");
    await width.blur();
    await expect(width).toHaveValue("1");
    await expect(blockButton(page, "Stiftdicke 1")).toBeVisible();
  });

  test("selection and insertion mark do not follow into another program", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    // The course task holds the same template, so all block ids exist in both programs.
    const file = await replaceBlocksFile(page, createDefaultBlocksSource());
    await loginAsDevStudentOnHome(page);
    await page
      .getByRole("navigation", { name: "Schnellauswahl Werkstätten" })
      .getByRole("button", { name: "Blöcke" })
      .click();
    await seamAfter(page, "Stiftfarbe Blau").click();

    // Straight from one program into the other, without the start page in between
    await page.getByRole("button", { name: "Seitenleiste öffnen" }).click();
    const tasks = page.locator('section[aria-label="Kurse und Aufgaben"]');
    const course = tasks.getByLabel("Kurs auswählen");
    await course.selectOption({ label: await course.locator("option", { hasText: "Kl. 6" }).first().innerText() });
    await tasks.getByRole("button", { name: /\(blocks\)/ }).first().click();
    await expect.poll(() => file.replacements).toBeGreaterThan(0);
    await expect(seamAfter(page, "Sage Sechseck fertig!")).toHaveAttribute("aria-pressed", "true");
    await expect(seamAfter(page, "Stiftfarbe Blau")).toHaveAttribute("aria-pressed", "false");
  });

  test("a program that cannot be read is shown read-only and never overwritten", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1024, height: 768 });

    // Cut the pupil's program in half, as after an interrupted write.
    const file = await replaceBlocksFile(
      page,
      '{"schema":"oide.blocks.v1","mode":"turtle","fibers":[{"id":',
    );
    await loginAsDevStudentOnHome(page);
    await openCourseBlocksTask(page);

    await expect(
      page.getByText("Programm konnte nicht gelesen werden — bitte Seite neu laden."),
    ).toBeVisible();
    expect(file.replacements).toBeGreaterThan(0);

    // No stand-in program, nothing to insert, no template that would replace the file
    await expect(program(page)).toHaveCount(0);
    await expect(page.locator("#oide-blocks-palette-drawer")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Bausteine/ })).toHaveCount(0);
    await expect(page.getByLabel("Block-Vorlage auswählen")).toBeDisabled();

    // Leaving the page flushes pending saves; there must be none.
    await page.getByRole("button", { name: "Startseite", exact: true }).click();
    await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
    expect(file.writes).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
