import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  loginAsDevStudentOnHome,
  openCourseBlocksTask,
  replaceBlocksFile,
  trackPageErrors,
  waitForLayoutSettle,
} from "./helpers.js";
import {
  blockButton,
  imitateSafariFocus,
  openBlocks,
  program,
  readStructure,
} from "./blocks-helpers.js";

const field = (page: Page, name: string): Locator =>
  program(page).getByRole("spinbutton", { name, exact: true });
const box = (page: Page, name: string): Locator => page.getByRole("dialog", { name, exact: true });

/** Opens the pupil's file with these start blocks. */
async function openProgram(
  page: Page,
  mode: "turtle" | "grid",
  blocks: readonly object[],
  options: { readonly frozen?: boolean } = {},
): Promise<void> {
  const source = JSON.stringify({
    schema: "oide.blocks.v1",
    mode,
    fibers: [{ id: "main", trigger: "on_start", blocks }],
  });
  await page.setViewportSize({ width: 1024, height: 768 });
  await replaceBlocksFile(page, source, options);
  await loginAsDevStudentOnHome(page);
  await openCourseBlocksTask(page);
  await expect(program(page)).toBeVisible();
}

const num = (value: number) => ({ kind: "number", value });
const ref = (name: string) => ({ kind: "var", name });
const bin = (left: object, op: string, right: object) => ({ kind: "binary", op, left, right });

test.describe("Blocks value slots (#150)", () => {
  // A save may still be on its way when a test is over.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

  test.describe("by touch", () => {
    test.use({ hasTouch: true });

    test("the number pad edits the value without the screen keyboard and without selecting the block", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      const mark = program(page).getByRole("button", { name: /nach „Stiftfarbe Blau“$/ });
      await mark.tap();

      const steps = field(page, "Schritte vorwärts");
      await expect(steps).toHaveAttribute("inputmode", "none");
      await steps.tap();
      const pad = box(page, "Schritte vorwärts");
      const press = (name: string) => pad.getByRole("button", { name, exact: true }).tap();
      // The old value is selected: the first key replaces it.
      await press("1");
      await expect(blockButton(page, "Gehe 1 vor")).toBeVisible();
      for (const key of ["2", "Komma", "5"]) await press(key);
      await expect(steps).toHaveValue("12,5");
      await expect(blockButton(page, "Gehe 12,5 vor")).toBeVisible();
      await press("Vorzeichen wechseln");
      await expect(blockButton(page, "Gehe −12,5 vor")).toBeVisible();
      await press("Vorzeichen wechseln");
      for (let i = 0; i < 4; i += 1) await press("Löschen");
      // Empty is not a number: nothing is saved, and the old value comes back.
      await expect(steps).toHaveValue("");
      await expect(blockButton(page, "Gehe 1 vor")).toBeVisible();
      await expect(steps).toBeFocused();
      await press("Fertig");
      await expect(pad).toHaveCount(0);
      await expect(steps).toHaveValue("1");
      await expect(steps).toBeFocused();
      await expect(mark).toHaveAttribute("aria-pressed", "true");
      await expect(program(page).locator("[data-selected=true]")).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    });

    test("whole and positive numbers offer no useless keys", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await field(page, "Wiederholungen").tap();
      const loops = box(page, "Wiederholungen");
      await expect(loops.getByRole("button", { name: "Komma" })).toHaveCount(0);
      await expect(loops.getByRole("button", { name: "Vorzeichen wechseln" })).toHaveCount(0);

      // Tapping another field closes the first pad and opens its own.
      await field(page, "Stiftdicke").tap();
      await expect(loops).toHaveCount(0);
      const width = box(page, "Stiftdicke");
      await width.getByRole("button", { name: "0", exact: true }).tap();
      await expect(blockButton(page, "Stiftdicke 3")).toBeVisible();
      // A tap next to the box ends the input: the thinnest pen is 1.
      await page.getByText("Wenn Start geklickt").tap();
      await expect(width).toHaveCount(0);
      await expect(blockButton(page, "Stiftdicke 1")).toBeVisible();
      await expect(field(page, "Stiftdicke")).toHaveValue("1");
    });

    for (const { template, name, unit, side, down } of [
      { template: undefined, name: "Grad links", unit: "° links", side: "links", down: -1 },
      { template: "spiral", name: "Grad rechts", unit: "° rechts", side: "rechts", down: 1 },
    ] as const) {
      test(`the angle dial turns to the side of its block (${side})`, async ({ page }) => {
        await openBlocks(page, VIEWPORTS.tabletPortrait, template);
        await field(page, name).tap();
        const dial = page.getByRole("slider", { name: `Winkelscheibe: ${name}` });
        const { x, y, width } = (await dial.boundingBox())!;
        const at = (degrees: number) => {
          const angle = (degrees * down * Math.PI) / 180;
          const radius = width * 0.4;
          return { x: width / 2 + Math.cos(angle) * radius, y: width / 2 + Math.sin(angle) * radius };
        };
        // Right angles point straight down or up, like the turtle that starts looking right.
        for (const [touched, stop] of [[90, 90], [33, 30], [50, 45], [62, 60], [118, 120], [178, 180]] as const) {
          await dial.tap({ position: at(touched) });
          await expect(blockButton(page, `Drehe ${stop}${unit}`)).toBeVisible();
          await expect(dial).toHaveAttribute("aria-valuetext", `${stop} Grad nach ${side}`);
          await expect(field(page, name)).toHaveValue(String(stop));
        }
        // Dragging follows the finger, also outside of the dial.
        const start = at(170);
        await page.mouse.move(x + start.x, y + start.y);
        await page.mouse.down();
        await page.mouse.move(x + width / 2, y + width / 2 + down * width, { steps: 4 });
        await page.mouse.up();
        await expect(blockButton(page, `Drehe 90${unit}`)).toBeVisible();
      });
    }

    for (const viewport of [
      VIEWPORTS.phonePortrait,
      VIEWPORTS.phoneLandscape,
      VIEWPORTS.tabletPortrait,
      VIEWPORTS.tabletLandscape,
    ]) {
      test(`boxes stay on the screen with 48 px targets (${viewport.width}x${viewport.height})`, async ({
        page,
      }) => {
        await openBlocks(page, viewport);
        const check = async (label: string, trigger: Locator) => {
          await trigger.tap();
          const popover = box(page, label);
          await expect(popover).toBeVisible();
          await waitForLayoutSettle(page);
          // Measured before it is placed, so its size must not depend on the place. Safari starts
          // at the slot, where less room is left than at the edge of the screen.
          const widths = await popover.evaluate((element: HTMLElement) => {
            const { left } = element.style;
            const measured = ["0px", "120px", "300px"].map((start) => {
              element.style.left = start;
              return element.offsetWidth;
            });
            element.style.left = left;
            return measured;
          });
          expect(new Set(widths).size, `widths of ${label}: ${widths.join(", ")}`).toBe(1);
          const slot = (await trigger.boundingBox())!;
          const outer = (await popover.boundingBox())!;
          expect(outer.x).toBeGreaterThanOrEqual(8);
          expect(outer.y).toBeGreaterThanOrEqual(8);
          expect(outer.x + outer.width).toBeLessThanOrEqual(viewport.width - 8 + 0.5);
          expect(outer.y + outer.height).toBeLessThanOrEqual(viewport.height - 8 + 0.5);
          const coversSlot =
            outer.x < slot.x + slot.width &&
            outer.x + outer.width > slot.x &&
            outer.y < slot.y + slot.height &&
            outer.y + outer.height > slot.y;
          expect(coversSlot, `${label} covers its slot`).toBe(false);
          for (const target of await popover.getByRole("button").all()) {
            const size = (await target.boundingBox())!;
            const name = await target.innerText();
            expect(Math.round(size.width), name).toBeGreaterThanOrEqual(48);
            expect(Math.round(size.height), name).toBeGreaterThanOrEqual(48);
            // Nothing has to be scrolled into view first.
            expect(size.y + size.height, name).toBeLessThanOrEqual(outer.y + outer.height);
          }
          await page.keyboard.press("Escape");
          await expect(popover).toHaveCount(0);
          await expect(trigger).toBeFocused();
        };
        for (const label of ["Stiftdicke", "Wiederholungen", "Schritte vorwärts", "Grad links"]) {
          await check(label, field(page, label));
        }
        await page.getByLabel("Block-Vorlage auswählen").selectOption("maze");
        await page.getByRole("button", { name: "Programm ersetzen" }).click();
        for (const name of ["Bedingung: nicht am Ziel?", "Bedingung: rechts frei?"]) {
          await check("Bedingung", blockButton(page, name));
        }
      });
    }

    test("a long expression keeps its box on a narrow screen", async ({ page }) => {
      const long = bin(bin(bin(ref("laenge"), "+", num(10)), "<", num(100)), "and", bin(ref("punkte"), ">=", num(-2.5)));
      await openProgram(page, "turtle", [
        { id: "if", kind: "if_else", cond: long, thenBody: [
          { id: "go", kind: "turtle_forward", steps: bin(bin(ref("laenge"), "+", ref("abstand")), "*", ref("vergroesserung")) },
        ], elseBody: [] },
      ]);
      await page.setViewportSize(VIEWPORTS.phonePortrait);
      for (const [label, trigger] of [
        ["Bedingung", /^Bedingung:/],
        ["Schritte vorwärts", /^Schritte vorwärts:/],
      ] as const) {
        await program(page).getByRole("button", { name: trigger }).tap();
        const outer = (await box(page, label).boundingBox())!;
        expect(outer.x, label).toBeGreaterThanOrEqual(8);
        expect(outer.x + outer.width, label).toBeLessThanOrEqual(VIEWPORTS.phonePortrait.width - 7.5);
        await page.keyboard.press("Escape");
      }
    });

    test("tapping a slot again closes its box, also where tapped buttons take no focus", async ({
      page,
    }) => {
      await imitateSafariFocus(page);
      await openProgram(page, "grid", [
        { id: "if", kind: "if_else", cond: { kind: "sensor", sensor: "grid_on_goal" }, thenBody: [], elseBody: [] },
        { id: "loop", kind: "repeat", times: ref("runden"), body: [] },
      ]);
      for (const name of ["Bedingung: am Ziel?", "Wiederholungen: runden"]) {
        const slot = blockButton(page, name);
        await slot.tap();
        await expect(slot).toHaveAttribute("aria-expanded", "true");
        await slot.tap();
        await waitForLayoutSettle(page);
        await expect(slot).toHaveAttribute("aria-expanded", "false");
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(slot).toBeFocused();
      }

      // Everything inside the box works without focus on the tapped button as well.
      const question = program(page).getByRole("button", { name: /^Bedingung:/ });
      await question.tap();
      await box(page, "Bedingung").getByRole("button", { name: "nicht", exact: true }).tap();
      await expect(question).toHaveAccessibleName("Bedingung: nicht am Ziel?");
      await box(page, "Bedingung").getByRole("button", { name: "markiert?" }).tap();
      await expect(question).toHaveAccessibleName("Bedingung: nicht markiert?");
      await expect(question).toBeFocused();

      await blockButton(page, "Wiederholungen: runden").tap();
      const pad = box(page, "Wiederholungen");
      await pad.getByRole("button", { name: "Stattdessen eine Zahl eingeben" }).tap();
      await expect(field(page, "Wiederholungen")).toBeFocused();
      for (const digit of ["1", "2"]) await pad.getByRole("button", { name: digit, exact: true }).tap();
      await expect(field(page, "Wiederholungen")).toBeFocused();
      await expect(blockButton(page, "Wiederhole 12 mal")).toBeVisible();
      await question.tap();
      await expect(pad).toHaveCount(0);
      await expect(box(page, "Bedingung")).toBeVisible();
      await page.getByText("Wenn Start geklickt").tap();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    test("a question is picked from the sensors, with and without nicht", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait, "maze");
      await blockButton(page, "Bedingung: nicht am Ziel?").tap();
      const questions = box(page, "Bedingung").getByRole("group", { name: "Ja/Nein-Fragen" });
      await expect(questions.getByRole("button")).toHaveText([
        "vor mir frei?",
        "links frei?",
        "rechts frei?",
        "Gegenstand hier?",
        "am Ziel?",
        "markiert?",
        "wahr",
        "falsch",
      ]);
      await questions.getByRole("button", { name: "markiert?" }).tap();
      await expect(box(page, "Bedingung")).toHaveCount(0);
      await expect(blockButton(page, "Solange nicht markiert?")).toBeVisible();
      await blockButton(page, "Bedingung: nicht markiert?").tap();
      await box(page, "Bedingung").getByRole("button", { name: "nicht", exact: true }).tap();
      await expect(blockButton(page, "Solange markiert?")).toBeVisible();
      await expect(program(page).locator("[data-selected=true]")).toHaveCount(0);

      // The turtle has no sensors that answer yes or no.
      await openBlocks(page, VIEWPORTS.tabletPortrait);
      await page.locator("#oide-blocks-palette-drawer").getByRole("button", { name: "Wenn / Sonst" }).tap();
      await blockButton(page, "Bedingung: wahr").tap();
      await expect(questions.getByRole("button")).toHaveText(["wahr", "falsch"]);
    });

    test("the robot marks a field, sees the mark and removes it", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletPortrait, "maze");
      await program(page).getByRole("button", { name: "Hier einfügen: am Anfang des Programms" }).tap();
      const palette = page.locator("#oide-blocks-palette-drawer");
      await palette.getByRole("button", { name: "Markieren", exact: true }).tap();
      await palette.getByRole("button", { name: "Wenn / Sonst" }).tap();
      await blockButton(page, "Bedingung: vor mir frei?").first().tap();
      await box(page, "Bedingung").getByRole("button", { name: "markiert?" }).tap();
      await palette.getByRole("button", { name: "Markierung entfernen", exact: true }).tap();
      await expect(blockButton(page, "Wenn markiert? dann")).toBeVisible();
      await page.getByRole("button", { name: "Ausführen" }).tap();
      await page.getByRole("tab", { name: /^Code/ }).tap();
      const code = page.locator(".oide-console-pre");
      await expect(code).toContainText("if bot.is_marked():");
      await expect(code).toContainText("bot.unmark()");
      await page.getByRole("button", { name: "Java (Sek II)" }).tap();
      await expect(code).toContainText("if (bot.isMarked()) {");
      await expect(code).toContainText("bot.unmark();");
    });
  });

  test("keyboard: a number is stepped, typed and dialled without a mouse", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop);
    const angle = field(page, "Grad links");
    await angle.focus();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("ArrowUp");
    await expect(blockButton(page, "Drehe 61° links")).toBeVisible();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("7a2,5x");
    await expect(angle).toHaveValue("72,5");
    await expect(blockButton(page, "Drehe 72,5° links")).toBeVisible();

    await page.keyboard.press("Enter");
    const pad = box(page, "Grad links");
    await expect(pad).toBeVisible();
    await expect(angle).toBeFocused();
    await page.keyboard.press("Tab");
    const dial = pad.getByRole("slider");
    await expect(dial).toBeFocused();
    await page.keyboard.press("PageUp");
    await expect(angle).toHaveValue("90");
    await page.keyboard.press("ArrowLeft");
    await expect(dial).toHaveAttribute("aria-valuenow", "89");
    await page.keyboard.press("PageDown");
    await expect(blockButton(page, "Drehe 60° links")).toBeVisible();
    // At the last stop nothing happens, and the page does not scroll instead.
    await page.evaluate(() => {
      window.addEventListener("keydown", (event) => {
        document.body.dataset["lastKey"] = `${event.key} ${event.defaultPrevented}`;
      });
    });
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("PageUp");
    await expect(angle).toHaveValue("180");
    await expect(page.locator("body")).toHaveAttribute("data-last-key", "PageUp true");
    await page.keyboard.press("Escape");
    await expect(pad).toHaveCount(0);
    await expect(angle).toBeFocused();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("1,1");
    await page.keyboard.press("Enter");
    await dial.focus();
    await page.keyboard.press("ArrowDown");
    await expect(angle).toHaveValue("0,1");
    await page.keyboard.press("PageDown");
    await expect(page.locator("body")).toHaveAttribute("data-last-key", "PageDown true");
    await page.keyboard.press("Escape");

    // Leaving with Tab from the last key closes the box as well.
    await page.keyboard.press("Enter");
    await pad.getByRole("button", { name: "Fertig" }).focus();
    await page.keyboard.press("Tab");
    await expect(pad).toHaveCount(0);
  });

  test("keyboard: a question is chosen and the focus returns to the slot", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop, "maze");
    const slot = program(page).getByRole("button", { name: /^Bedingung:/ }).first();
    await slot.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "am Ziel?", exact: true })).toBeFocused();
    await expect(slot).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(slot).toBeFocused();
    await expect(slot).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(slot).toHaveAccessibleName("Bedingung: nicht markiert?");
    await expect(slot).toBeFocused();
  });

  test("expressions stay complete, can give way to a number and come back", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    const steps = bin(bin(ref("laenge"), "+", num(10)), "*", num(2));
    const cond = bin(bin(ref("x"), "<", num(100)), "and", bin(ref("y"), ">", num(0)));
    await openProgram(page, "turtle", [
      { id: "go", kind: "turtle_forward", steps },
      { id: "if", kind: "if_else", cond, thenBody: [], elseBody: [] },
    ]);
    const saved: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().includes("/files/")) {
        saved.push(String((request.postDataJSON() as { content?: unknown }).content));
      }
    });

    // Looking at it, or starting to type and giving up, changes nothing.
    const go = blockButton(page, "Schritte vorwärts: (laenge + 10) × 2");
    await go.click();
    const pad = box(page, "Schritte vorwärts");
    const typeNumber = pad.getByRole("button", { name: "Stattdessen eine Zahl eingeben" });
    await expect(typeNumber).toBeFocused();
    await typeNumber.click();
    await expect(field(page, "Schritte vorwärts")).toBeFocused();
    await expect(field(page, "Schritte vorwärts")).toHaveValue("");
    await page.keyboard.type("-");
    await page.keyboard.press("Escape");
    await expect(go).toBeFocused();
    expect(saved).toEqual([]);

    await go.press("Enter");
    await typeNumber.press("Enter");
    await page.keyboard.type("50");
    await expect(blockButton(page, "Gehe 50 vor")).toBeVisible();
    await pad.getByRole("button", { name: "Wieder „(laenge + 10) × 2“ einsetzen" }).click();
    await expect(blockButton(page, "Gehe (laenge + 10) × 2 vor")).toBeVisible();
    await expect(go).toBeFocused();

    const question = program(page).getByRole("button", { name: /^Bedingung:/ });
    await question.click();
    const choices = box(page, "Bedingung");
    await choices.getByRole("button", { name: "nicht", exact: true }).click();
    await expect(question).toHaveAccessibleName("Bedingung: nicht ((x < 100) und (y > 0))");
    await choices.getByRole("button", { name: "nicht", exact: true }).click();
    await choices.getByRole("button", { name: "falsch" }).click();
    await expect(question).toHaveAccessibleName("Bedingung: falsch");
    await question.click();
    await choices.getByRole("button", { name: /^Wieder „\(x < 100\)/ }).click();
    await expect(question).toHaveAccessibleName("Bedingung: (x < 100) und (y > 0)");

    await expect
      .poll(() => {
        const file = JSON.parse(saved.at(-1) ?? "{}") as {
          fibers?: { blocks: { steps?: unknown; cond?: unknown }[] }[];
        };
        return file.fibers?.[0]?.blocks.map((block) => block.steps ?? block.cond);
      })
      .toEqual([steps, cond]);
    expect(pageErrors).toEqual([]);
  });

  test("a value of the wrong kind is explained until it is replaced", async ({ page }) => {
    await openProgram(page, "grid", [
      { id: "if", kind: "if_else", cond: num(5), thenBody: [], elseBody: [] },
      { id: "loop", kind: "repeat", times: { kind: "sensor", sensor: "grid_on_item" }, body: [] },
    ]);
    const questionHint = program(page).getByText("Hier brauchst du eine Ja/Nein-Frage.");
    const numberHint = program(page).getByText("Hier brauchst du eine Zahl.");
    await expect(questionHint).toBeVisible();
    await expect(numberHint).toBeVisible();

    const question = blockButton(page, "Bedingung: 5");
    await expect(question).toHaveAccessibleDescription("Hier brauchst du eine Ja/Nein-Frage.");
    await question.click();
    const negation = box(page, "Bedingung").getByRole("button", { name: "nicht", exact: true });
    await expect(negation).toBeDisabled();
    await box(page, "Bedingung").getByRole("button", { name: "vor mir frei?" }).click();
    await expect(questionHint).toHaveCount(0);
    // What did not fit is not offered again.
    const restore = page.getByRole("button", { name: /^Wieder „/ });
    await blockButton(page, "Bedingung: vor mir frei?").click();
    await expect(negation).toBeEnabled();
    await expect(restore).toHaveCount(0);
    await page.keyboard.press("Escape");

    await blockButton(page, "Wiederholungen: Gegenstand hier?").click();
    await box(page, "Wiederholungen").getByRole("button", { name: /eine Zahl eingeben/ }).click();
    await page.keyboard.type("3");
    await expect(blockButton(page, "Wiederhole 3 mal")).toBeVisible();
    await expect(numberHint).toHaveCount(0);
    await expect(box(page, "Wiederholungen")).toBeVisible();
    await expect(restore).toHaveCount(0);
  });

  test("restoring an expression drops a number that is still too small", async ({ page }) => {
    await page.addInitScript(() => {
      const versions: string[] = [];
      Object.assign(window, { versions });
      const stringify = JSON.stringify;
      JSON.stringify = (...args: Parameters<typeof JSON.stringify>) => {
        const text = stringify(...args);
        if ((args[0] as { schema?: unknown } | null)?.schema === "oide.blocks.v1") versions.push(text);
        return text;
      };
    });
    await openProgram(page, "turtle", [{ id: "w", kind: "turtle_width", width: ref("dicke") }]);
    await blockButton(page, "Stiftdicke: dicke").click();
    await page.evaluate(() => {
      (window as unknown as { versions: string[] }).versions.length = 0;
    });
    const pad = box(page, "Stiftdicke");
    await pad.getByRole("button", { name: "Stattdessen eine Zahl eingeben" }).click();
    await page.keyboard.type("5");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("0");
    await pad.getByRole("button", { name: "Wieder „dicke“ einsetzen" }).click();
    await expect(blockButton(page, "Stiftdicke: dicke")).toBeFocused();
    const widths = await page.evaluate(() =>
      (window as unknown as { versions: string[] }).versions.map(
        (text) =>
          (JSON.parse(text) as { fibers: { blocks: { width: unknown }[] }[] }).fibers[0]!.blocks[0]!
            .width,
      ),
    );
    expect(widths).toEqual([num(5), ref("dicke")]);
  });

  test("a frozen program shows its values and explanations, but nothing to change", async ({
    page,
  }) => {
    await openProgram(
      page,
      "grid",
      [
        { id: "if", kind: "if_else", cond: num(5), thenBody: [], elseBody: [] },
        { id: "loop", kind: "repeat", times: num(4), body: [] },
      ],
      { frozen: true },
    );
    await expect(program(page).getByText("Hier brauchst du eine Ja/Nein-Frage.")).toBeVisible();
    await expect(program(page).getByRole("spinbutton")).toHaveCount(0);
    await expect(program(page).getByRole("button", { name: /^Bedingung/ })).toHaveCount(0);
    // Tapping a value selects its block, like the rest of the row.
    await program(page).locator(".oide-blk-value", { hasText: "4" }).click();
    await expect(blockButton(page, "Wiederhole 4 mal")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test.describe("together with dragging, pausing and undo (#149)", () => {
    const undoButton = (page: Page): Locator =>
      page.getByRole("button", { name: "Rückgängig", exact: true }).first();
    const dialogs = (page: Page): Locator => page.getByRole("dialog");

    /** Turns the dial with the mouse from stop to stop, without letting go in between. */
    async function turnDial(page: Page, degrees: readonly number[]): Promise<void> {
      const dial = (await dialogs(page).getByRole("slider").boundingBox())!;
      const at = (angle: number): [number, number] => [
        dial.x + dial.width / 2 + Math.cos((angle * Math.PI) / 180) * dial.width * 0.35,
        dial.y + dial.height / 2 - Math.sin((angle * Math.PI) / 180) * dial.height * 0.35,
      ];
      await page.mouse.move(...at(degrees[0]!));
      await page.mouse.down();
      for (const angle of degrees.slice(1)) await page.mouse.move(...at(angle), { steps: 4 });
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);
      await page.mouse.up();
    }

    test("one turn of the dial and one number from the pad are one undo step each", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const angle = field(page, "Grad links");
      await angle.click();
      await turnDial(page, [60, 90, 120, 180]);
      await expect(angle).toHaveValue("180");
      await page.keyboard.press("Escape");

      const steps = field(page, "Schritte vorwärts");
      await steps.click();
      const pad = box(page, "Schritte vorwärts");
      for (const name of ["1", "2", "5", "Fertig"]) {
        await pad.getByRole("button", { name, exact: true }).click();
      }
      await steps.click(); // a second visit to the same value is a step of its own
      await pad.getByRole("button", { name: "7", exact: true }).click();
      await expect(blockButton(page, "Gehe 7 vor")).toBeVisible();

      const undo = undoButton(page);
      await undo.click();
      await expect(dialogs(page)).toHaveCount(0);
      await expect(steps).toHaveValue("125");
      await undo.click();
      await expect(steps).toHaveValue("80");
      await undo.click();
      await expect(angle).toHaveValue("60");
      await expect(undo).toHaveAttribute("aria-disabled", "true");
    });

    test("keyboard: turning the dial is one step, and Strg+Z works in the box and in the field", async ({
      page,
    }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const angle = field(page, "Grad links");
      await angle.click();
      await dialogs(page).getByRole("slider").focus();
      for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowUp");
      await expect(angle).toHaveValue("64");
      await page.keyboard.press("Control+z");
      await expect(angle).toHaveValue("60");
      await expect(dialogs(page)).toHaveCount(0);
      await expect(angle).toBeFocused();
      await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");

      await page.keyboard.press("Control+Shift+z");
      await expect(angle).toHaveValue("64");
      await angle.click();
      await turnDial(page, [60, 90, 120]);
      await expect(angle).toHaveValue("120");
      await page.keyboard.press("Control+z"); // the field still has the focus
      await expect(angle).toHaveValue("64");
      await expect(angle).toBeFocused();
    });

    test("putting an expression back and undo do not contradict each other", async ({ page }) => {
      await openProgram(page, "turtle", [{ id: "go", kind: "turtle_forward", steps: ref("laenge") }]);
      const slot = blockButton(page, "Schritte vorwärts: laenge");
      const pad = box(page, "Schritte vorwärts");
      const restore = pad.getByRole("button", { name: "Wieder „laenge“ einsetzen" });
      const undo = undoButton(page);
      const replace = async () => {
        await slot.click();
        await pad.getByRole("button", { name: "Stattdessen eine Zahl eingeben" }).click();
        await page.keyboard.type("50");
        await expect(blockButton(page, "Gehe 50 vor")).toBeVisible();
      };
      // In one go nothing has happened, so there is nothing to undo
      await replace();
      await restore.click();
      await expect(slot).toBeVisible();
      await expect(undo).toHaveAttribute("aria-disabled", "true");

      // Later it is a step like any other
      await replace();
      await pad.getByRole("button", { name: "Fertig" }).click();
      await field(page, "Schritte vorwärts").click();
      await restore.click();
      await expect(slot).toBeVisible();
      await undo.click();
      await expect(blockButton(page, "Gehe 50 vor")).toBeVisible();
      await undo.click();
      await expect(slot).toBeVisible();
      await expect(undo).toHaveAttribute("aria-disabled", "true");
      await slot.click();
      await expect(restore).toHaveCount(0);
    });

    for (const hasBox of [true, false]) {
      test(`a grip drags right away while a number is unfinished (${hasBox ? "box" : "field only"})`, async ({
        page,
      }) => {
        await openBlocks(page, VIEWPORTS.laptop);
        const width = field(page, "Stiftdicke");
        if (hasBox) {
          await width.click();
        } else {
          await width.focus();
        }
        await page.keyboard.press("Control+a");
        await page.keyboard.type("0"); // too small: becomes 1 on leaving
        const grip = (await program(page).locator(".oide-blk-grip").nth(1).boundingBox())!;
        const target = (await program(page)
          .getByRole("button", { name: "Hier einfügen: am Anfang des Programms" })
          .boundingBox())!;
        await page.mouse.move(grip.x + 24, grip.y + 24);
        await page.mouse.down();
        await expect(dialogs(page)).toHaveCount(0);
        await page.mouse.move(target.x + 10, target.y + target.height / 2, { steps: 6 });
        await page.mouse.up();
        await expect.poll(() => readStructure(page)).toMatch(/^Stiftdicke 1, Stiftfarbe Blau, /);
      });
    }

    test("the box closes with everything that turns to the block itself", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const steps = field(page, "Schritte vorwärts");
      const name = blockButton(page, "Gehe 80 vor");
      await name.click();
      const openBox = async () => {
        await steps.click();
        await expect(dialogs(page)).toHaveCount(1);
      };
      for (const action of ["Block pausieren", "Blöcke umschließen", "Block duplizieren"]) {
        await openBox();
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect(dialogs(page), action).toHaveCount(0);
      }
      // The keyboard of the slot does not reach the block: nothing is moved, wrapped or deleted
      const before = await readStructure(page);
      await program(page).getByRole("spinbutton", { name: "Schritte vorwärts" }).first().click();
      for (const key of ["Shift+ArrowDown", "Delete", "+"]) await page.keyboard.press(key);
      await page.keyboard.press("Escape");
      await expect(page.locator(".oide-blk-card")).toHaveCount(0);
      await expect.poll(() => readStructure(page).then((now) => now.split(",").length)).toBe(
        before.split(",").length,
      );
    });

    test("turning the device keeps the box on the screen and at its slot", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.tabletLandscape);
      await field(page, "Schritte vorwärts").click();
      for (const viewport of [VIEWPORTS.tabletPortrait, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await waitForLayoutSettle(page);
        const outer = (await dialogs(page).boundingBox())!;
        expect(outer.x).toBeGreaterThanOrEqual(7.5);
        expect(outer.y).toBeGreaterThanOrEqual(7.5);
        expect(outer.x + outer.width).toBeLessThanOrEqual(viewport.width - 7.5);
        expect(outer.y + outer.height).toBeLessThanOrEqual(viewport.height - 7.5);
      }
      await dialogs(page).getByRole("button", { name: "4", exact: true }).click();
      await expect(blockButton(page, "Gehe 804 vor").or(blockButton(page, "Gehe 4 vor"))).toBeVisible();
    });

    test("paused blocks keep their values readable and editable", async ({ page }) => {
      await openProgram(page, "grid", [
        { id: "if", kind: "if_else", disabled: true, cond: { kind: "sensor", sensor: "grid_is_marked" },
          thenBody: [{ id: "un", kind: "grid_unmark" }], elseBody: [] },
        { id: "loop", kind: "repeat", times: num(4), disabled: true, body: [] },
      ]);
      await field(page, "Wiederholungen").fill("6");
      await expect(blockButton(page, "Wiederhole 6 mal, pausiert")).toBeVisible();
      await blockButton(page, "Bedingung: markiert?").click();
      await box(page, "Bedingung").getByRole("button", { name: "nicht", exact: true }).click();
      await expect(blockButton(page, "Wenn nicht markiert? dann, pausiert")).toBeVisible();
    });
  });
});
