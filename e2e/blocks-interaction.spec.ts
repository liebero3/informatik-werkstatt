import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  clickMobileNavTab,
  loginAsDevStudentOnHome,
  openCourseBlocksTask,
  replaceBlocksFile,
  trackPageErrors,
  waitForLayoutSettle,
} from "./helpers.js";
import {
  blockButton,
  imitateSafariFocus,
  loadTemplate,
  openBlocks,
  paletteButton,
  program,
  readStructure,
  seamAfter,
} from "./blocks-helpers.js";

const HEXAGON =
  "Stiftfarbe Blau, Stiftdicke 3, Wiederhole 6 mal(Gehe 80 vor, Drehe 60° links), Sage Sechseck fertig!";

const number = (value: number) => ({ kind: "number", value });
const go = (id: string, steps: number) => ({ id, kind: "turtle_forward", steps: number(steps) });

/** Two scripts, an empty loop and a condition whose "Sonst" was never opened. */
const MIXED = JSON.stringify({
  schema: "oide.blocks.v1",
  mode: "turtle",
  fibers: [
    {
      id: "main",
      trigger: "on_start",
      blocks: [
        go("a", 1),
        { id: "empty", kind: "repeat", times: number(2), body: [] },
        {
          id: "if",
          kind: "if_else",
          cond: { kind: "boolean", value: true },
          thenBody: [go("b", 2)],
          elseBody: [],
        },
      ],
    },
    { id: "signal", trigger: "on_broadcast", eventName: "los", blocks: [go("c", 3)] },
  ],
});
const MIXED_STRUCTURE = "Gehe 1 vor, Wiederhole 2 mal(), Wenn wahr dann(Gehe 2 vor) / Gehe 3 vor";

const LONG = JSON.stringify({
  schema: "oide.blocks.v1",
  mode: "turtle",
  fibers: [
    { id: "main", trigger: "on_start", blocks: Array.from({ length: 30 }, (_, i) => go(`g${i}`, i + 1)) },
  ],
});

const toolbarButton = (page: Page, name: string): Locator =>
  page.locator(".oide-blk-editor .oide-btn--icon").and(page.getByRole("button", { name, exact: true }));

const grip = (page: Page, blockName: string): Locator =>
  program(page)
    .locator(".oide-blk-row", { has: page.getByRole("button", { name: blockName, exact: true }) })
    .locator(".oide-blk-grip");

/** Waits for the page to react first, so that "nothing changed" means something too. */
const expectStructure = (page: Page) =>
  expect.poll(async () => {
    await waitForLayoutSettle(page);
    return readStructure(page);
  });

interface Point {
  readonly x: number;
  readonly y: number;
}

async function centerOf(target: Locator): Promise<Point> {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A real finger: the browser decides itself whether it scrolls, taps or drags. */
class Finger {
  private constructor(
    private readonly page: Page,
    private readonly session: CDPSession,
  ) {}

  static async on(page: Page): Promise<Finger> {
    return new Finger(page, await page.context().newCDPSession(page));
  }

  private send(type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", points: readonly Point[]) {
    return this.session.send("Input.dispatchTouchEvent", { type, touchPoints: [...points] });
  }

  async down(at: Point): Promise<void> {
    await this.send("touchStart", [at]);
  }

  async move(from: Point, to: Point): Promise<void> {
    for (let step = 1; step <= 8; step += 1) {
      const at = (a: number, b: number) => a + ((b - a) * step) / 8;
      await this.send("touchMove", [{ x: at(from.x, to.x), y: at(from.y, to.y) }]);
    }
    // Rests like a real finger. After a flick Chromium ignores taps for about 300 ms.
    await this.page.waitForTimeout(150);
    await this.send("touchMove", [to]);
  }

  async up(): Promise<void> {
    await this.send("touchEnd", []);
  }

  async cancel(): Promise<void> {
    await this.send("touchCancel", []);
  }

  async drag(from: Point, to: Point): Promise<void> {
    await this.down(from);
    await this.move(from, to);
    await this.up();
  }
}

test.describe("Blocks: tapping, dragging, keyboard (#149)", () => {
  // A save may still be on its way when a test is over.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

  test.describe("palette", () => {
    test("stands on the left in landscape and leaves the height to the program", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletLandscape);
      const palette = (await page.locator("#oide-blocks-palette-drawer").boundingBox())!;
      const tree = (await program(page).boundingBox())!;
      expect(palette.x + palette.width).toBeLessThanOrEqual(tree.x + 1);
      expect(Math.abs(palette.y - tree.y)).toBeLessThan(2);
      expect(tree.height).toBeGreaterThan(450);
      await assertNoHorizontalOverflow(page, "Blocks in landscape");

      // Other devices bring wider fonts: the height stays, and no word leaves its button
      await page.addStyleTag({ content: "* { letter-spacing: 0.12em !important; }" });
      await expect
        .poll(() =>
          page
            .locator(".oide-blocks-palette-btn")
            .evaluateAll((buttons) => buttons.filter((b) => b.scrollWidth > b.clientWidth).length),
        )
        .toBe(0);
      expect((await program(page).boundingBox())!.height).toBeGreaterThan(450);
    });

    for (const viewport of [VIEWPORTS.tabletPortrait, VIEWPORTS.phonePortrait]) {
      test(`is a sheet below the program in portrait (${viewport.width}px)`, async ({ page }) => {
        await openBlocks(page, viewport);
        const palette = (await page.locator("#oide-blocks-palette-drawer").boundingBox())!;
        const tree = (await program(page).boundingBox())!;
        expect(palette.y).toBeGreaterThanOrEqual(tree.y + tree.height - 1);
        expect(palette.width).toBeGreaterThan(viewport.width - 4);
        expect(tree.height).toBeGreaterThan(300);
        // All actions stay in one row and inside the pane
        const tops = await page
          .locator(".oide-blk-toolrow button")
          .evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().top)));
        expect(new Set(tops).size).toBe(1);
        await assertNoHorizontalOverflow(page, `Blocks on ${viewport.width}px`);
      });
    }
  });

  test.describe("dragging with a finger", () => {
    // The finger speaks the Chromium debugging protocol.
    test.skip(({ browserName }) => browserName !== "chromium");
    test.use({ hasTouch: true });

    test("a bracket takes everything inside along; the rest of a block scrolls", async ({ page }) => {
      const pageErrors = trackPageErrors(page);
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      const finger = await Finger.on(page);

      await finger.drag(
        await centerOf(grip(page, "Wiederhole 6 mal")),
        await centerOf(seamAfter(page, "Stiftfarbe Blau")),
      );
      await expectStructure(page).toBe(
        "Stiftfarbe Blau, Wiederhole 6 mal(Gehe 80 vor, Drehe 60° links), Stiftdicke 3, Sage Sechseck fertig!",
      );
      await expect(blockButton(page, "Wiederhole 6 mal")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);

      await toolbarButton(page, "Rückgängig").tap();
      await expectStructure(page).toBe(HEXAGON);

      // From the name of a block the same movement scrolls
      await page.setViewportSize({ width: 768, height: 700 });
      const from = await centerOf(blockButton(page, "Gehe 80 vor"));
      await finger.drag(from, { x: from.x, y: from.y - 150 });
      await expect.poll(() => program(page).evaluate((tree) => tree.scrollTop)).toBeGreaterThan(40);
      await expectStructure(page).toBe(HEXAGON);
      await assertZeroBrowserStorage(page);
      expect(pageErrors).toEqual([]);
    });

    test("a palm, a release outside and a release at the old place change nothing", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletLandscape);
      const finger = await Finger.on(page);
      const start = await centerOf(grip(page, "Gehe 80 vor"));
      const target = await centerOf(seamAfter(page, "Stiftfarbe Blau"));

      await finger.down(start);
      await finger.move(start, target);
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(1);
      await finger.cancel();
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);
      await expectStructure(page).toBe(HEXAGON);

      await finger.drag(start, { x: 800, y: 400 }); // stage
      await expectStructure(page).toBe(HEXAGON);
      await finger.drag(start, { x: start.x + 60, y: start.y + 10 });
      await expectStructure(page).toBe(HEXAGON);
      await expect(toolbarButton(page, "Rückgängig")).toHaveAttribute("aria-disabled", "true");

      // A tap on the grip is an ordinary tap on the block, also right after a drag
      await grip(page, "Gehe 80 vor").tap();
      await expect(blockButton(page, "Gehe 80 vor")).toHaveAttribute("aria-pressed", "true");
    });

    test("the palette takes blocks back, one tap brings them back", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletLandscape);
      const finger = await Finger.on(page);
      const start = await centerOf(grip(page, "Wiederhole 6 mal"));
      const palette = page.locator("#oide-blocks-palette-drawer");

      await finger.down(start);
      await finger.move(start, await centerOf(palette));
      await expect(palette.getByText("Hier loslassen zum Löschen")).toBeVisible();
      await finger.up();
      await expectStructure(page).toBe("Stiftfarbe Blau, Stiftdicke 3, Sage Sechseck fertig!");

      const card = page.locator(".oide-blk-card");
      await expect(card).toContainText("„Wiederhole 6 mal“ samt Inhalt (2 Blöcke) gelöscht.");
      await card.getByRole("button", { name: "Rückgängig" }).tap();
      await expectStructure(page).toBe(HEXAGON);
      await expect(card).toHaveCount(0);

      // The bin button works too, with the palette closed
      await page.getByRole("button", { name: "Bausteine ausblenden" }).tap();
      await finger.drag(
        await centerOf(grip(page, "Stiftdicke 3")),
        await centerOf(toolbarButton(page, "Block löschen")),
      );
      await expect(blockButton(page, "Stiftdicke 3")).toHaveCount(0);
      await expect(card).toBeVisible();
      // The next step ends the offer
      await blockButton(page, "Stiftfarbe Blau").tap();
      await expect(card).toHaveCount(0);
    });

    test("the sheet below the program deletes from its upper edge on, and only one bin lights up", async ({
      page,
    }) => {
      await openBlocks(page, { width: 768, height: 800 });
      const finger = await Finger.on(page);
      const start = await centerOf(grip(page, "Stiftdicke 3"));
      const sheet = page.locator("#oide-blocks-palette-drawer");
      const edge = (await sheet.boundingBox())!;
      const bin = toolbarButton(page, "Block löschen");
      const overlay = page.locator(".oide-blk-bin");
      const scrollTop = () => program(page).evaluate((tree) => tree.scrollTop);

      await finger.down(start);
      await finger.move(start, { x: 384, y: edge.y + 12 });
      const before = await scrollTop();
      await expect(overlay).toHaveAttribute("data-over", "true");
      await expect(bin).toHaveAttribute("data-over", "false");
      await expect(bin).toHaveCSS("opacity", "1"); // nothing is selected, but it takes blocks
      expect(await scrollTop()).toBe(before);

      await finger.move({ x: 384, y: edge.y + 12 }, await centerOf(bin));
      await expect(bin).toHaveAttribute("data-over", "true");
      await expect(overlay).toHaveAttribute("data-over", "false");

      await finger.move(await centerOf(bin), { x: 384, y: edge.y + 12 });
      await finger.up();
      await expect(blockButton(page, "Stiftdicke 3")).toHaveCount(0);
      await expect(page.locator(".oide-blk-card")).toContainText("„Stiftdicke 3“ gelöscht.");
    });

    test("the bin fits into a sheet with a single row of blocks", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      // Tasks with few blocks have no categories and only one row
      await page.addStyleTag({
        content: ".oide-blk-categories, .oide-blocks-palette-btn:nth-child(n+4) { display: none !important; }",
      });
      const finger = await Finger.on(page);
      const start = await centerOf(grip(page, "Stiftdicke 3"));
      const sheet = page.locator("#oide-blocks-palette-drawer");
      const target = await centerOf(sheet);
      expect((await sheet.boundingBox())!.height).toBeLessThan(80);
      await finger.down(start);
      await finger.move(start, target);
      const bin = sheet.locator(".oide-blk-bin");
      await expect(bin).toHaveAttribute("data-over", "true");
      const outer = (await bin.boundingBox())!;
      for (const part of [bin.locator("svg"), bin.getByText("Hier loslassen zum Löschen")]) {
        const inner = (await part.boundingBox())!;
        expect(inner.y).toBeGreaterThanOrEqual(outer.y + 3);
        expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height - 3);
      }
      await finger.up();
      await expect(blockButton(page, "Stiftdicke 3")).toHaveCount(0);
    });

    test("reaches empty bodies, an unopened Sonst and a folded script", async ({ page }) => {
      await page.setViewportSize({ width: 1300, height: 1200 }); // nothing needs scrolling
      const file = await replaceBlocksFile(page, MIXED);
      await loginAsDevStudentOnHome(page);
      await openCourseBlocksTask(page);
      await expect(blockButton(page, "Gehe 1 vor")).toBeVisible();
      await expectStructure(page).toBe(MIXED_STRUCTURE);
      const finger = await Finger.on(page);

      await finger.drag(
        await centerOf(grip(page, "Gehe 1 vor")),
        await centerOf(program(page).getByRole("button", { name: /in „Wiederhole 2 mal“ ganz oben/ })),
      );
      await expectStructure(page).toBe(
        "Wiederhole 2 mal(Gehe 1 vor), Wenn wahr dann(Gehe 2 vor) / Gehe 3 vor",
      );

      await finger.drag(
        await centerOf(grip(page, "Gehe 1 vor")),
        await centerOf(program(page).getByRole("button", { name: /Sonst-Teil öffnen/ })),
      );
      await expectStructure(page).toBe(
        "Wiederhole 2 mal(), Wenn wahr dann(Gehe 2 vor | Gehe 1 vor) / Gehe 3 vor",
      );

      const fold = program(page).getByRole("button", { name: /^Bausteine von „Wenn Signal/ });
      await fold.tap();
      await finger.drag(await centerOf(grip(page, "Wiederhole 2 mal")), await centerOf(fold));
      await expect(fold).toHaveAttribute("aria-expanded", "true");
      await expectStructure(page).toBe(
        "Wenn wahr dann(Gehe 2 vor | Gehe 1 vor) / Wiederhole 2 mal(), Gehe 3 vor",
      );

      // A bracket cannot be dropped into itself
      await finger.drag(
        await centerOf(grip(page, "Wenn wahr dann")),
        await centerOf(seamAfter(page, "Gehe 1 vor")),
      );
      await expectStructure(page).toBe(
        "Wenn wahr dann(Gehe 2 vor | Gehe 1 vor) / Wiederhole 2 mal(), Gehe 3 vor",
      );
      await expect.poll(() => file.writes.length).toBeGreaterThan(0);
    });

    test("scrolls a long program at the edge", async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await replaceBlocksFile(page, LONG);
      await loginAsDevStudentOnHome(page);
      await openCourseBlocksTask(page);
      await expect(blockButton(page, "Gehe 1 vor")).toBeVisible();
      const finger = await Finger.on(page);
      const start = await centerOf(grip(page, "Gehe 1 vor"));
      const area = (await program(page).boundingBox())!;
      await finger.down(start);
      await finger.move(start, { x: start.x, y: area.y + area.height - 6 });
      const last = blockButton(page, "Gehe 30 vor");
      await expect(last).toBeInViewport({ ratio: 1 });
      // The place below the last block comes into reach a little later than the block itself.
      await expect
        .poll(() => program(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeLessThan(1);
      await expect(program(page).locator(".oide-blk-seam[data-active=true]")).toHaveCount(1);
      await finger.up();
      await expectStructure(page).toMatch(/^Gehe 2 vor, .*Gehe 30 vor, Gehe 1 vor$/);
    });
  });

  test("mouse: dragging selects no text, and text selected before does not get in the way", async ({
    page,
  }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const drag = async (from: Point, to: Point) => {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 5 });
      await page.mouse.up();
    };
    const readSelection = () => page.evaluate(() => getSelection()!.toString());
    const start = await centerOf(grip(page, "Gehe 80 vor"));
    await drag(start, { x: start.x + 300, y: 5 });
    await expectStructure(page).toBe(HEXAGON);
    expect(await readSelection()).toBe("");

    // Browsers would rather drag the selected text along than send pointer events
    await program(page).evaluate((root) => getSelection()!.selectAllChildren(root));
    expect(await readSelection()).not.toBe("");
    await drag(start, await centerOf(seamAfter(page, "Stiftfarbe Blau")));
    await expectStructure(page).toMatch(/^Stiftfarbe Blau, Gehe 80 vor, /);
    await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);
  });

  /**
   * Made-up pointer events, so this also runs in WebKit, where Playwright has no moving finger.
   * They cover what browsers do differently at the end of a drag.
   */
  test.describe("order of the pointer events", () => {
    type Step = readonly [type: string, at: Point, buttons: number];

    const send = (page: Page, blockName: string, pointerType: "touch" | "mouse", steps: readonly Step[]) =>
      grip(page, blockName).evaluate(
        async (target, { pointerType, steps }) => {
          target.setPointerCapture = () => {}; // refuses pointers that do not exist
          for (const [type, { x, y }, buttons] of steps) {
            target.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId: 77,
                isPrimary: true,
                pointerType,
                clientX: x,
                clientY: y,
                button: type === "pointermove" ? -1 : 0,
                buttons,
              }),
            );
            if (type === "pointermove") {
              await new Promise(requestAnimationFrame);
            }
          }
        },
        { pointerType, steps },
      );

    const layer = (page: Page) => page.locator(".oide-blk-drag-layer");

    for (const last of [
      ["pointerup", "lostpointercapture"],
      ["lostpointercapture", "pointerup"],
    ]) {
      test(`a finger moves a block (${last.join(", ")})`, async ({ page }) => {
        await openBlocks(page, VIEWPORTS.tabletLandscape);
        const from = await centerOf(grip(page, "Wiederhole 6 mal"));
        const to = await centerOf(seamAfter(page, "Stiftfarbe Blau"));
        await send(page, "Wiederhole 6 mal", "touch", [
          ["pointerdown", from, 1],
          ["pointermove", { x: from.x, y: from.y - 20 }, 1],
          ["pointermove", to, 1],
        ]);
        await expect(layer(page)).toHaveCount(1);
        await send(page, "Wiederhole 6 mal", "touch", last.map((type): Step => [type, to, 0]));
        await expectStructure(page).toBe(
          "Stiftfarbe Blau, Wiederhole 6 mal(Gehe 80 vor, Drehe 60° links), Stiftdicke 3, Sage Sechseck fertig!",
        );
        await expect(layer(page)).toHaveCount(0);
      });
    }

    test("a drag without a release ends without any change", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletLandscape);
      const from = await centerOf(grip(page, "Gehe 80 vor"));
      const to = await centerOf(seamAfter(page, "Stiftfarbe Blau"));
      const start: readonly Step[] = [
        ["pointerdown", from, 1],
        ["pointermove", to, 1],
      ];
      await send(page, "Gehe 80 vor", "touch", start);
      await expect(layer(page)).toHaveCount(1);
      await send(page, "Gehe 80 vor", "touch", [["lostpointercapture", to, 0]]);
      await expect(layer(page)).toHaveCount(0);
      await send(page, "Gehe 80 vor", "touch", [["pointermove", to, 0], ["pointerup", to, 0]]);
      await expectStructure(page).toBe(HEXAGON);

      // The mouse button was released where the browser did not tell
      await send(page, "Gehe 80 vor", "mouse", start);
      await expect(layer(page)).toHaveCount(1);
      await send(page, "Gehe 80 vor", "mouse", [["pointermove", from, 0]]);
      await expect(layer(page)).toHaveCount(0);
      await expectStructure(page).toBe(HEXAGON);
    });
  });

  test("mouse: Escape drops a drag; a frozen program has no grips", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const start = await centerOf(grip(page, "Gehe 80 vor"));
    const target = await centerOf(seamAfter(page, "Stiftfarbe Blau"));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 5 });
    await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);
    await page.mouse.up();
    await expectStructure(page).toBe(HEXAGON);

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 5 });
    await page.mouse.up();
    await expectStructure(page).toMatch(/^Stiftfarbe Blau, Gehe 80 vor, /);
    // The focus is on the moved block, so the keyboard can take over
    await page.keyboard.press("Control+z");
    await expectStructure(page).toBe(HEXAGON);

    await replaceBlocksFile(page, MIXED, { frozen: true });
    await loginAsDevStudentOnHome(page);
    await openCourseBlocksTask(page);
    await expect(blockButton(page, "Gehe 1 vor")).toBeVisible();
    await expect(program(page).locator(".oide-blk-grip")).toHaveCount(0);
    await expect(toolbarButton(page, "Rückgängig")).toHaveCount(0);
  });

  test.describe("by tapping", () => {
    test.use({ hasTouch: true });

    test("puts several blocks into a new bracket", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.phonePortrait);
      await blockButton(page, "Stiftdicke 3").tap();
      await toolbarButton(page, "Blöcke umschließen").tap();
      const card = page.getByRole("group", { name: "Blöcke umschließen" });
      await expect(card).toContainText("1 Block markiert.");
      // A block inside the loop stands for the loop
      await blockButton(page, "Gehe 80 vor").tap();
      await expect(card).toContainText("2 Blöcke markiert.");
      await card.getByRole("button", { name: "In „Wiederhole“" }).tap();
      await expectStructure(page).toBe(
        "Stiftfarbe Blau, Wiederhole 4 mal(Stiftdicke 3, Wiederhole 6 mal(Gehe 80 vor, Drehe 60° links)), " +
          "Sage Sechseck fertig!",
      );
      await expect(blockButton(page, "Wiederhole 4 mal")).toHaveAttribute("aria-pressed", "true");
      await expect(card).toHaveCount(0);
      await toolbarButton(page, "Rückgängig").tap();
      await expectStructure(page).toBe(HEXAGON);
    });

    test("pauses a block: greyed out, skipped, visible in the code", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await blockButton(page, "Wiederhole 6 mal").tap();
      const pause = toolbarButton(page, "Block pausieren");
      await pause.tap();
      const paused = blockButton(page, "Wiederhole 6 mal, pausiert");
      await expect(paused).toBeVisible();
      await expect(program(page).getByText("Pausiert")).toHaveCount(1);
      await expect(pause).toHaveAttribute("aria-pressed", "true");

      // Explicit start (PRIMM: editing does not auto-run the VM)
      const runBtn = page
        .getByRole("toolbar", { name: "Blöcke-Steuerung" })
        .getByRole("button", { name: "Ausführen" });
      await runBtn.tap();
      const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
      await inspector.getByRole("tab", { name: "Code (X-Ray)" }).tap();
      await expect(inspector.getByText("# (deaktiviert) Wiederhole 6 mal")).toBeVisible();

      // The steps are still there after a look at the stage
      await clickMobileNavTab(page, /^Editor$/i);
      await expect(page.getByText("Turtle · 3 Schritte")).toBeVisible();
      await toolbarButton(page, "Rückgängig").tap();
      await expect(blockButton(page, "Wiederhole 6 mal")).toBeVisible();
      await runBtn.tap();
      await clickMobileNavTab(page, /^Editor$/i);
      await expect(page.getByText("Turtle · 16 Schritte")).toBeVisible();
      await toolbarButton(page, "Wiederholen").tap();
      await expect(paused).toBeVisible();
      await assertZeroBrowserStorage(page);
    });
  });

  test("cancelling opens the folded script again, and typing elsewhere keeps the focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1300, height: 1200 }); // nothing needs scrolling
    await replaceBlocksFile(page, MIXED);
    await loginAsDevStudentOnHome(page);
    await openCourseBlocksTask(page);
    const block = blockButton(page, "Gehe 3 vor");
    await block.click();
    await toolbarButton(page, "Blöcke umschließen").click();
    await program(page).getByRole("button", { name: /^Bausteine von „Wenn Signal/ }).click();
    await expect(block).toHaveCount(0);
    await page.locator(".oide-blk-card").getByRole("button", { name: "Abbrechen" }).click();
    await expect(block).toBeFocused();

    const field = program(page).getByLabel("Schritte vorwärts").first();
    await field.click();
    await field.fill("12");
    await expect(blockButton(page, "Gehe 12 vor")).toBeVisible();
    await expect(field).toBeFocused();
  });

  test("turning the device keeps selection, chosen blocks and the insertion mark", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.tabletLandscape);
    const block = blockButton(page, "Stiftdicke 3");
    await block.click();
    await toolbarButton(page, "Blöcke umschließen").click();
    const card = page.locator(".oide-blk-card");
    for (const viewport of [VIEWPORTS.tabletPortrait, VIEWPORTS.phonePortrait, { width: 844, height: 390 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await expect(card).toContainText("1 Block markiert.");
      await expect(block).toHaveAttribute("aria-pressed", "true");
      await expect(seamAfter(page, "Stiftdicke 3")).toHaveAttribute("aria-pressed", "true");
    }
    // Too low for the palette: it closed by itself
    await expect(page.locator("#oide-blocks-palette-drawer")).toHaveCount(0);
    await card.getByRole("button", { name: "In „Wiederhole“" }).click();
    await expectStructure(page).toMatch(/^Stiftfarbe Blau, Wiederhole \d+ mal\(Stiftdicke 3\), /);
  });

  test.describe("undo", () => {
    test("goes back through different kinds of steps; typing a number is one step", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const undo = toolbarButton(page, "Rückgängig");
      const redo = toolbarButton(page, "Wiederholen");
      await expect(undo).toHaveAttribute("aria-disabled", "true");

      const steps = program(page).getByRole("spinbutton", { name: "Schritte vorwärts" });
      await steps.click();
      await steps.press("Control+a");
      await steps.pressSequentially("125");
      await expect(blockButton(page, "Gehe 125 vor")).toBeVisible();
      await blockButton(page, "Stiftdicke 3").click();
      await toolbarButton(page, "Block duplizieren").click();
      await toolbarButton(page, "Block nach unten").click();
      await toolbarButton(page, "Block löschen").click();
      await loadTemplate(page, "maze");
      await expect(blockButton(page, "Solange nicht am Ziel?")).toBeVisible();

      for (let step = 0; step < 4; step += 1) {
        await undo.click();
      }
      await expect(blockButton(page, "Gehe 125 vor")).toBeVisible();
      await expect(blockButton(page, "Stiftdicke 3")).toHaveCount(1);
      await undo.click();
      await expectStructure(page).toBe(HEXAGON);
      await expect(steps).toHaveValue("80");
      await expect(undo).toHaveAttribute("aria-disabled", "true");
      await expect(undo).toBeFocused();

      for (let step = 0; step < 5; step += 1) {
        await redo.click();
      }
      await expect(blockButton(page, "Solange nicht am Ziel?")).toBeVisible();
      await expect(redo).toHaveAttribute("aria-disabled", "true");
      await assertZeroBrowserStorage(page);
    });

    test("never takes back what was changed outside the editor", async ({ page }) => {
      const file = await replaceBlocksFile(page, MIXED);
      await page.setViewportSize(VIEWPORTS.laptop);
      await loginAsDevStudentOnHome(page);
      await openCourseBlocksTask(page);
      await blockButton(page, "Gehe 1 vor").click();
      await toolbarButton(page, "Block duplizieren").click();
      const undo = toolbarButton(page, "Rückgängig");
      await expect(undo).toHaveAttribute("aria-disabled", "false");

      // The beamer protection is written into the same file, but not by the editor
      await page.getByRole("button", { name: /Beamer-Schutz/ }).first().click();
      await expect(undo).toHaveAttribute("aria-disabled", "true");
      await page.keyboard.press("Control+z");
      await expect(blockButton(page, "Gehe 1 vor")).toHaveCount(2);

      // Later steps can be undone, back to that change and no further
      await blockButton(page, "Gehe 3 vor").click();
      await toolbarButton(page, "Block löschen").click();
      await undo.click();
      await expect(blockButton(page, "Gehe 3 vor")).toBeVisible();
      await expect(undo).toHaveAttribute("aria-disabled", "true");
      await expect.poll(() => file.writes.length).toBeGreaterThan(0);
    });
  });

  test.describe("tablet with a keyboard", () => {
    test.use({ hasTouch: true });

    for (const isSafari of [true, false]) {
      test(`keys work on the tapped block${isSafari ? ", also where taps give no focus" : ""}`, async ({
        page,
      }) => {
        if (isSafari) {
          await imitateSafariFocus(page);
        }
        await openBlocks(page, VIEWPORTS.tabletLandscape);
        const name = blockButton(page, "Stiftdicke 3");
        await name.tap();
        await expect(name).toBeFocused();
        await page.keyboard.press("Alt+ArrowUp");
        await expectStructure(page).toMatch(/^Stiftdicke 3, Stiftfarbe Blau, /);
        await page.keyboard.press("Control+z");
        await expectStructure(page).toBe(HEXAGON);

        await grip(page, "Stiftdicke 3").tap();
        await expect(name).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(blockButton(page, "Wiederhole 6 mal")).toBeFocused();

        // Beside the name, on the coloured part of the row
        await name.locator("xpath=..").tap({ position: { x: 300, y: 26 } });
        await expect(name).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page.locator(".oide-blk-palette-items button").first()).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(name).toBeFocused();
        await page.keyboard.press("Delete");
        await expect(name).toHaveCount(0);

        // A field keeps the focus: tapping it does not select the block
        const field = program(page).getByLabel("Schritte vorwärts").first();
        await field.tap();
        await expect(field).toBeFocused();
      });
    }
  });

  test("keyboard alone: walk, insert, wrap, delete and undo", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const status = page.locator(".oide-blk-editor").getByRole("status");
    await blockButton(page, "Stiftfarbe Blau").focus();
    const press = async (...keys: readonly string[]) => {
      for (const key of keys) {
        await page.keyboard.press(key);
        await waitForLayoutSettle(page);
      }
    };

    // Walk line by line, into the loop and out of it
    await press("ArrowDown", "ArrowDown");
    await expect(blockButton(page, "Wiederhole 6 mal")).toBeFocused();
    await press("ArrowRight");
    await expect(blockButton(page, "Gehe 80 vor")).toBeFocused();
    await press("ArrowDown", "ArrowDown", "ArrowDown");
    await expect(seamAfter(page, "Sage Sechseck fertig!")).toBeFocused();
    await press("ArrowUp", "ArrowUp");
    await expect(blockButton(page, "Drehe 60° links")).toBeFocused();
    await press("ArrowLeft");
    await expect(blockButton(page, "Wiederhole 6 mal")).toBeFocused();

    // "+" goes to the palette, inserting comes back; an empty loop leads into itself
    await press("ArrowDown", "+");
    await expect(paletteButton(page, "Gehe 60 vor")).toBeFocused();
    await press("Enter");
    await expect(blockButton(page, "Gehe 60 vor")).toBeFocused();
    await expectStructure(page).toContain("(Gehe 80 vor, Gehe 60 vor, Drehe 60° links)");

    // Enter selects first; on the selected block it opens the closed palette. Escape goes back.
    await page.getByRole("button", { name: "Bausteine ausblenden" }).click();
    await blockButton(page, "Gehe 80 vor").focus();
    await press("Enter");
    await expect(blockButton(page, "Gehe 80 vor")).toBeFocused();
    await press("Enter");
    await expect(paletteButton(page, "Gehe 60 vor")).toBeFocused();
    await press("Escape");
    await expect(blockButton(page, "Gehe 80 vor")).toBeFocused();

    // Mark two neighbours and put them into a condition
    await press("Shift+ArrowDown");
    await expect(status).toHaveText("2 Blöcke zum Umschließen markiert.");
    await press("Enter", "Tab", "Enter");
    await expectStructure(page).toContain(
      "Wiederhole 6 mal(Wenn wahr dann(Gehe 80 vor, Gehe 60 vor), Drehe 60° links)",
    );
    await expect(blockButton(page, "Wenn wahr dann")).toBeFocused();

    await press("Delete");
    await expect(status).toHaveText("„Wenn wahr dann“ samt Inhalt (2 Blöcke) gelöscht.");
    await press("Control+z");
    await expect(blockButton(page, "Wenn wahr dann")).toBeFocused();
    await press("Control+z", "Control+z");
    await expectStructure(page).toBe(HEXAGON);
    await press("Control+Shift+z");
    await expectStructure(page).toContain("Gehe 60 vor");

    // Escape gives up marking without a change
    await blockButton(page, "Stiftdicke 3").focus();
    await press("Shift+ArrowUp");
    await expect(page.getByRole("group", { name: "Blöcke umschließen" })).toBeVisible();
    await press("Escape");
    await expect(page.getByRole("group", { name: "Blöcke umschließen" })).toHaveCount(0);
    await expect(blockButton(page, "Stiftdicke 3")).toBeFocused();
  });
});
