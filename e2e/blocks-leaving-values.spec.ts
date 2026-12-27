import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  loginAsDevStudentOnHome,
  openCourseBlocksTask,
  replaceBlocksFile,
  trackPageErrors,
  type ServedBlocksFile,
} from "./helpers.js";
import { blockButton, imitateSafariFocus, openBlocks, program } from "./blocks-helpers.js";

/**
 * Every way to leave a value, combined with everything that can stand in it: what is in the program
 * afterwards, and how many steps the undo button takes back.
 */

const field = (page: Page, name: string): Locator =>
  program(page).getByRole("spinbutton", { name, exact: true });
const dialogs = (page: Page): Locator => page.getByRole("dialog");
const undoButton = (page: Page): Locator =>
  page.getByRole("button", { name: "Rückgängig", exact: true }).first();

/** Leaving the value can make the button active in the same tap, so Playwright must not wait. */
const tapUndo = (page: Page): Promise<void> => undoButton(page).click({ force: true });

/** Takes back everything and lists what the program was after each step. */
async function undoAll(page: Page, read: () => Promise<string | null>): Promise<(string | null)[]> {
  const seen: (string | null)[] = [];
  while ((await undoButton(page).getAttribute("aria-disabled")) === "false") {
    await undoButton(page).click();
    seen.push(await read());
    expect(seen.length).toBeLessThan(10);
  }
  return seen;
}

/** Remembers every version of the program that is written, also those nobody gets to see. */
async function recordVersions(page: Page): Promise<() => Promise<string[]>> {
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
  return () =>
    page.evaluate(() => (window as unknown as { versions: string[] }).versions.splice(0));
}

const WAYS: Readonly<Record<string, (page: Page) => Promise<void>>> = {
  Tab: async (page) => {
    // Through the whole box, if there is one, and out of it
    do {
      await page.keyboard.press("Tab");
    } while (await page.evaluate(() => document.activeElement?.closest(".oide-blk-slot") != null));
  },
  "tap elsewhere": (page) => page.getByText("Wenn Start geklickt").click(),
  "touch a grip": async (page) => {
    const grip = (await program(page).locator(".oide-blk-grip").first().boundingBox())!;
    await page.mouse.move(grip.x + 24, grip.y + 24);
    await page.mouse.down();
    await page.mouse.up();
  },
  Escape: (page) => page.keyboard.press("Escape"),
};
const DONE = (page: Page): Promise<void> =>
  dialogs(page).getByRole("button", { name: "Fertig", exact: true }).click();

test.describe("Leaving a value of a block (#149, #150)", () => {
  // A save may still be on its way when a test is over.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

  test.describe("number field: Stiftdicke 3, at least 1", () => {
    const DRAFTS = [
      { name: "valid", keys: ["5"], value: "5", steps: ["3"] },
      { name: "too small", keys: ["0"], value: "1", steps: ["3"] },
      { name: "valid, then too small", keys: ["5", "Backspace", "0"], value: "1", steps: ["3"] },
      { name: "empty", keys: ["Backspace"], value: "3", steps: [] },
      { name: "not a number", keys: ["Backspace", ","], value: "3", steps: [] },
      { name: "typed the same", keys: ["3"], value: "3", steps: [] },
      { name: "there and back", keys: ["5", "Backspace", "3"], value: "3", steps: [] },
      { name: "unchanged", keys: [], value: "3", steps: [] },
    ] as const;

    async function type(page: Page, hasBox: boolean, keys: readonly string[]): Promise<Locator> {
      const width = field(page, "Stiftdicke");
      if (hasBox) {
        await width.click();
        await expect(dialogs(page)).toHaveCount(1);
      } else {
        await width.focus();
      }
      if (keys.length > 0) await page.keyboard.press("Control+a");
      for (const key of keys) await page.keyboard.press(key);
      return width;
    }

    for (const hasBox of [true, false]) {
      const ways = hasBox ? { ...WAYS, Fertig: DONE } : WAYS;
      for (const [way, leave] of Object.entries(ways)) {
        if (!hasBox && way === "Escape") continue; // nothing to close: the field stays as it is
        test(`${way}, ${hasBox ? "box open" : "field only"}`, async ({ page }) => {
          await openBlocks(page, VIEWPORTS.laptop);
          for (const { name, keys, value, steps } of DRAFTS) {
            const width = await type(page, hasBox, keys);
            await leave(page);
            await expect(dialogs(page), name).toHaveCount(0);
            await expect(width, name).toHaveValue(value);
            await expect(blockButton(page, `Stiftdicke ${value}`), name).toBeVisible();
            expect(await undoAll(page, () => width.inputValue()), name).toEqual(steps);
            await expect(width, name).toHaveValue("3");
          }
        });
      }

      test(`undo button, ${hasBox ? "box open" : "field only"}`, async ({ page }) => {
        await openBlocks(page, VIEWPORTS.laptop);
        for (const { name, keys } of DRAFTS) {
          const width = await type(page, hasBox, keys);
          await tapUndo(page);
          await expect(dialogs(page), name).toHaveCount(0);
          await expect(width, name).toHaveValue("3");
          await expect(undoButton(page), name).toHaveAttribute("aria-disabled", "true");
        }
      });

      test(`Strg+Z, ${hasBox ? "box open" : "field only"}`, async ({ page }) => {
        const readVersions = await recordVersions(page);
        await openBlocks(page, VIEWPORTS.laptop);
        const color = program(page).getByLabel("Stiftfarbe wählen");
        const before = await color.inputValue();
        for (const { name, keys, value } of DRAFTS) {
          await color.selectOption({ index: 1 });
          const after = await color.inputValue();
          expect(after).not.toBe(before);
          const width = await type(page, hasBox, keys);
          await readVersions();
          await page.keyboard.press("Control+z");
          await expect(width, name).toHaveValue("3");
          await expect(dialogs(page), name).toHaveCount(0);
          await expect(width, name).toBeFocused();
          expect(await readVersions(), `${name}: nothing in between is saved`).toEqual([]);
          // What was typed goes first. If it changed nothing, the step before is taken back
          const hasTyped = value !== "3" || ["empty", "not a number"].includes(name);
          await expect(color, name).toHaveValue(hasTyped ? after : before);
          if (hasTyped) await page.keyboard.press("Control+z");
          await expect(color, name).toHaveValue(before);
          await expect(undoButton(page), name).toHaveAttribute("aria-disabled", "true");
        }
      });
    }

    test("Strg+Z drops an unfinished number although there is no step yet", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      for (const keys of [["0"], ["Backspace"], ["Backspace", ","]]) {
        const width = await type(page, false, keys);
        await page.keyboard.press("Control+z");
        await expect(width).toHaveValue("3");
        await expect(width).toBeFocused();
      }
    });

    test("Strg+Z right after a key knows what that key has changed", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const width = await type(page, false, ["5"]);
      await expect(blockButton(page, "Stiftdicke 5")).toBeVisible();
      // Quicker than the next frame: 7 is saved, and Strg+Z follows at once
      await width.evaluate(async (input: HTMLInputElement) => {
        input.value = "7";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      });
      await expect(width).toHaveValue("3");
      await page.keyboard.press("Control+Shift+z");
      await expect(width).toHaveValue("7");
    });

    /** Safari takes the focus from everything, or a tap leaves it in the field. */
    const TAPS: Readonly<Record<string, (page: Page) => Promise<unknown>>> = {
      "takes the focus from everything": imitateSafariFocus,
      "leaves the focus where it is": (page) =>
        page.addInitScript(() => {
          window.addEventListener("mousedown", (event) => {
            if ((event.target as Element).closest("input") === null) event.preventDefault();
          });
        }),
    };
    for (const [focus, imitate] of Object.entries(TAPS)) {
      for (const hasBox of [true, false]) {
        for (const isUndo of [true, false]) {
          test(`where tapping a button ${focus}: ${isUndo ? "undo button" : "another block"}, ${hasBox ? "box open" : "field only"}`, async ({
            page,
          }) => {
            await imitate(page);
            await openBlocks(page, VIEWPORTS.laptop);
            for (const { name, keys, value, steps } of DRAFTS) {
              const width = await type(page, hasBox, keys);
              await (isUndo ? tapUndo(page) : blockButton(page, "Gehe 80 vor").click());
              await expect(width, name).toHaveValue(isUndo ? "3" : value);
              expect(await undoAll(page, () => width.inputValue()), name).toEqual(isUndo ? [] : steps);
            }
          });
        }
      }
    }
  });

  test.describe("input that a block rounds, limits or does not take", () => {
    const FIELDS = [
      // Whole numbers from 0: a comma or a minus does not even appear
      { name: "Wiederholungen", start: "6", results: { "6": "6", "06": "6", " 6 ": "6", "6.0": "6", "6,5": "6", "007": "7", "0": "0" } },
      { name: "Stiftdicke", start: "3", results: { "03": "3", "3,0": "3", "3.": "3", "0,4": "1", "2,50": "2,5" } },
      { name: "Grad links", start: "60", results: { "060": "60", "60,0": "60", "360": "360", "−90": "−90", "-0": "0" } },
    ] as const;

    for (const { name, start, results } of FIELDS) {
      test(`${name}: pasted text changes the program or nothing at all`, async ({ page }) => {
        const readVersions = await recordVersions(page);
        await openBlocks(page, VIEWPORTS.laptop);
        const value = field(page, name);
        const color = program(page).getByLabel("Stiftfarbe wählen");
        const redo = page.getByRole("button", { name: "Wiederholen", exact: true }).first();
        // One step to undo and one to redo: losing either of them would show
        const before = await color.inputValue();
        await color.selectOption({ label: "Grün" });
        const green = await color.inputValue();
        await color.selectOption({ label: "Orange" });
        await undoButton(page).click();
        await readVersions();

        for (const [typed, result] of Object.entries(results).sort(
          ([, a], [, b]) => Number(b === start) - Number(a === start),
        )) {
          await value.click();
          await page.keyboard.press("Control+a");
          await page.keyboard.insertText(typed); // arrives at once, like pasted text
          // What the program does not use is not left standing in the field
          await page.keyboard.press("Escape");
          await expect(value, typed).toHaveValue(result);
          const isChanged = result !== start;
          expect(await readVersions(), `${typed}: written`).toHaveLength(isChanged ? 1 : 0);
          await expect(redo, typed).toHaveAttribute("aria-disabled", String(isChanged));
          if (isChanged) {
            await undoButton(page).click();
            await expect(value, typed).toHaveValue(start);
          }
        }
        await expect(color).toHaveValue(green);
        await undoButton(page).click();
        await expect(color).toHaveValue(before);
        await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
      });
    }

    test("a whole number shows what the program uses, however the text gets in", async ({
      page,
      browserName,
    }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const loops = field(page, "Wiederholungen");
      await loops.click();
      await page.keyboard.press("End");
      for (const key of [",", ".", "-", "5"]) await page.keyboard.press(key);
      await expect(loops).toHaveValue("65");
      await expect(blockButton(page, "Wiederhole 65 mal")).toBeVisible();
      await page.keyboard.press("Control+z");
      await expect(loops).toHaveValue("6");

      // Real clipboard: the text is refused as a whole, not turned into 75
      if (browserName === "chromium") {
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        for (const [text, result] of [["7,5", "6"], ["-7", "6"], ["7 mal", "6"], ["7", "7"]] as const) {
          await page.evaluate((value) => navigator.clipboard.writeText(value), text);
          await loops.press("Control+a");
          await loops.press("Control+v");
          await expect(loops, text).toHaveValue(result);
        }
      }
      await loops.press("Control+a");
      await page.keyboard.press("8");
      await expect(blockButton(page, "Wiederhole 8 mal")).toBeVisible();

      // Some screen keyboards cannot be stopped. Then it counts as unfinished, never as 9
      await loops.evaluate((input: HTMLInputElement) => {
        input.value = "9,5";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      });
      await expect(blockButton(page, "Wiederhole 8 mal")).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(loops).toHaveValue("8");
      expect(await undoAll(page, () => loops.inputValue())).toEqual(["6"]);
    });

    test("a drag back to the start is no step", async ({ page }) => {
      await openBlocks(page, VIEWPORTS.laptop);
      const redo = page.getByRole("button", { name: "Wiederholen", exact: true }).first();
      await program(page).getByLabel("Stiftfarbe wählen").selectOption({ label: "Grün" });
      await undoButton(page).click();
      const readRedo = () => redo.getAttribute("aria-disabled");
      expect(await readRedo()).toBe("false");

      // Dragged over another place and back again
      const grip = (await program(page).locator(".oide-blk-grip").nth(1).boundingBox())!;
      await page.mouse.move(grip.x + 24, grip.y + 24);
      await page.mouse.down();
      await page.mouse.move(grip.x + 30, grip.y + 160, { steps: 6 });
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(1);
      await page.mouse.move(grip.x + 26, grip.y + 26, { steps: 6 });
      await page.mouse.up();
      await expect(page.locator(".oide-blk-drag-layer")).toHaveCount(0);
      await expect(blockButton(page, "Stiftdicke 3")).toBeVisible();
      expect(await readRedo()).toBe("false");
      await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    });
  });

  const UNDO_WAYS: typeof WAYS = {
    "undo button": tapUndo,
    "Strg+Z": (page) => page.keyboard.press("Control+z"),
  };

  for (const isChanged of [true, false]) {
    const state = isChanged ? "changed" : "unchanged";

    for (const [way, leave] of Object.entries({ ...WAYS, Fertig: DONE, ...UNDO_WAYS })) {
      test(`angle dial, ${state}: ${way}`, async ({ page }) => {
        await openBlocks(page, VIEWPORTS.laptop);
        const angle = field(page, "Grad links");
        await angle.click();
        if (isChanged) {
          await dialogs(page).getByRole("slider").focus();
          for (const key of ["PageUp", "PageUp", "ArrowUp"]) await page.keyboard.press(key);
          await expect(angle).toHaveValue("121");
        }
        await leave(page);
        const isTakenBack = way in UNDO_WAYS || !isChanged;
        await expect(angle).toHaveValue(isTakenBack ? "60" : "121");
        if (isChanged || way !== "Strg+Z") await expect(dialogs(page)).toHaveCount(0);
        expect(await undoAll(page, () => angle.inputValue())).toEqual(isTakenBack ? [] : ["60"]);
      });
    }

    for (const [way, leave] of Object.entries({ ...WAYS, ...UNDO_WAYS })) {
      test(`condition, ${state}: ${way}`, async ({ page }) => {
        await openBlocks(page, VIEWPORTS.laptop, "maze");
        const old = blockButton(page, "Bedingung: nicht am Ziel?");
        await old.click();
        if (isChanged) {
          const not = dialogs(page).getByRole("button", { name: "nicht", exact: true });
          for (let i = 0; i < 3; i += 1) await not.click();
          await expect(blockButton(page, "Solange am Ziel?")).toBeVisible();
        }
        await leave(page);
        await expect(dialogs(page)).toHaveCount(0);
        const isTakenBack = way in UNDO_WAYS;
        // Loading the maze is the step before. Without a change it is the one to take back
        await expect(old).toHaveCount(isTakenBack === isChanged ? 1 : 0);
        const steps = await undoAll(page, async () => String(await old.count()));
        expect(steps).toEqual(isTakenBack ? (isChanged ? ["0"] : []) : isChanged ? ["1", "0"] : ["0"]);
      });
    }
  }

  test("condition: turning it around and choosing another question are one step", async ({ page }) => {
    await openBlocks(page, VIEWPORTS.laptop, "maze");
    const old = blockButton(page, "Bedingung: nicht am Ziel?");
    await old.click();
    await dialogs(page).getByRole("button", { name: "nicht", exact: true }).click();
    await dialogs(page).getByRole("button", { name: "markiert?", exact: true }).click();
    await expect(dialogs(page)).toHaveCount(0);
    await expect(blockButton(page, "Solange markiert?")).toBeVisible();
    // A second visit is a step of its own
    await blockButton(page, "Bedingung: markiert?").click();
    await dialogs(page).getByRole("button", { name: "wahr", exact: true }).click();
    await undoButton(page).click();
    await expect(blockButton(page, "Solange markiert?")).toBeVisible();
    await undoButton(page).click();
    await expect(old).toBeVisible();
  });

  for (const way of ["folding the script", "going to the home page"]) {
    test(`${way} completes the number and closes the box`, async ({ page }) => {
      const go = (id: string) => ({ id, kind: "turtle_forward", steps: { kind: "number", value: 1 } });
      const file = await replaceBlocksFile(
        page,
        JSON.stringify({
          schema: "oide.blocks.v1",
          mode: "turtle",
          fibers: [
            { id: "main", trigger: "on_start", blocks: [go("a")] },
            {
              id: "signal",
              trigger: "on_broadcast",
              eventName: "los",
              blocks: [{ id: "w", kind: "turtle_width", width: { kind: "number", value: 3 } }],
            },
          ],
        }),
      );
      const saved: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "PUT" && request.url().includes("/files/")) {
          saved.push(request.postData() ?? "");
        }
      });
      await page.setViewportSize(VIEWPORTS.laptop);
      await loginAsDevStudentOnHome(page);
      await openCourseBlocksTask(page);
      const width = field(page, "Stiftdicke");
      await width.click();
      await page.keyboard.press("Control+a");
      await page.keyboard.press("0");
      if (way === "folding the script") {
        const fold = program(page).getByRole("button", { name: /^Bausteine von „Wenn Signal/ });
        await fold.press("Enter"); // the box can lie on top of the button
        await expect(width).toHaveCount(0);
        await expect(dialogs(page)).toHaveCount(0);
        await fold.click();
        await expect(width).toHaveValue("1");
        expect(await undoAll(page, () => width.inputValue())).toEqual(["3"]);
        // Folding belongs to the view: it neither makes a step nor takes one away
        await fold.press("Enter");
        await fold.press("Enter");
        await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
        await page.keyboard.press("Control+Shift+z");
        await expect(width).toHaveValue("1");
      } else {
        await page.getByRole("button", { name: "Startseite", exact: true }).first().click();
        await expect(program(page)).toHaveCount(0);
        await expect.poll(() => saved.at(-1) ?? "").toMatch(/width[^}]*value\W+1\b/);
      }
      expect(file.replacements).toBeGreaterThan(0);
    });
  }

  test.describe("the program changes from outside", () => {
    const num = (value: number) => ({ kind: "number", value });
    const ref = (name: string) => ({ kind: "var", name });
    const is = (value: boolean) => ({ kind: "boolean", value });
    const fileWith = (width: object | null, steps: object, deg: object, cond: object): string =>
      JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "turtle",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              ...(width === null ? [] : [{ id: "w", kind: "turtle_width", width }]),
              { id: "go", kind: "turtle_forward", steps },
              { id: "left", kind: "turtle_turn_left", deg },
              { id: "if", kind: "if_else", cond, thenBody: [], elseBody: [] },
            ],
          },
        ],
      });

    /**
     * Restores an older version, but lets the answer wait: meanwhile the pupil goes on working.
     * The function it returns delivers the answer.
     */
    async function startRestoring(page: Page, file: ServedBlocksFile): Promise<() => void> {
      const snapshot = {
        id: "7", label: "Älterer Stand", kind: "manual", commitSha: "a".repeat(40),
        createdAt: "2026-12-01T10:00:00.000Z", fileCount: 1,
      };
      let deliver = () => {};
      const isReady = new Promise<void>((resolve) => (deliver = resolve));
      await page.route("**/workspaces/*/snapshots**", async (route) => {
        const workspaceId = /workspaces\/([^/]+)/.exec(route.request().url())![1]!;
        await route.fulfill({ json: { workspaceId, snapshots: [snapshot] } });
      });
      await page.route("**/workspaces/*/snapshots/7", async (route) => {
        const files = [
          { path: "blocks.json", content: file.content, sizeBytes: 1, contentSha256: "0".repeat(64) },
        ];
        await route.fulfill({ json: { workspaceId: "x", snapshot, files } });
      });
      await page.route("**/workspaces/*/snapshots/7/restore", async (route) => {
        await isReady;
        const workspace = JSON.parse(opened) as { files: { content: string }[]; frozen: boolean };
        for (const entry of workspace.files) entry.content = file.content;
        workspace.frozen = file.frozen ?? false;
        await route.fulfill({
          json: { workspace, restoredSnapshotId: "7", safetySnapshotId: "8" },
        });
      });
      let opened = "";
      page.on("response", async (response) => {
        if (/\/assignments\/[^/]+\/open$/.test(response.url())) opened = await response.text();
      });
      await loginAsDevStudentOnHome(page);
      await openCourseBlocksTask(page);
      await expect(program(page)).toBeVisible();
      await expect.poll(() => opened).not.toBe("");
      await page.getByRole("button", { name: "Weitere Aktionen" }).first().click();
      await page.getByText("Verlauf / Snapshots", { exact: true }).click();
      const history = page.getByRole("dialog");
      await history.getByRole("button", { name: "Wiederherstellen", exact: true }).click();
      await history.getByRole("button", { name: "Jetzt wiederherstellen" }).click();
      await history.getByRole("button", { name: "Verlauf schließen" }).click();
      await expect(history).toHaveCount(0);
      return deliver;
    }

    const OLD = fileWith(num(3), num(80), num(60), is(true));
    const DRAFTS = [
      { name: "Stiftdicke", keys: ["0"], next: num(8), text: "8", block: "Stiftdicke 8" },
      { name: "Stiftdicke", keys: ["5"], next: num(8), text: "8", block: "Stiftdicke 8" },
      { name: "Stiftdicke", keys: ["Backspace"], next: num(8), text: "8", block: "Stiftdicke 8" },
      { name: "Stiftdicke", keys: ["0"], next: ref("dicke"), text: null, block: "Stiftdicke dicke" },
      { name: "Stiftdicke", keys: ["0"], next: null, text: null, block: null },
    ] as const;

    for (const hasBox of [true, false]) {
      for (const { name, keys, next, text, block } of DRAFTS) {
        test(`typed ${keys[0]}, then ${block ?? "the block is gone"} (${hasBox ? "box open" : "field only"})`, async ({
          page,
        }) => {
          const pageErrors = trackPageErrors(page);
          await page.setViewportSize(VIEWPORTS.laptop);
          const file = await replaceBlocksFile(page, OLD);
          const deliver = await startRestoring(page, file);
          const width = field(page, name);
          await (hasBox ? width.click() : width.focus());
          await page.keyboard.press("Control+a");
          for (const key of keys) await page.keyboard.press(key);

          file.content = fileWith(next, num(80), num(60), is(true));
          deliver();
          await expect(program(page).locator("[data-block-id=w]")).toHaveCount(next === null ? 0 : 1);
          if (block !== null) await expect(blockButton(page, block)).toBeVisible();
          await expect(dialogs(page)).toHaveCount(0);
          if (text !== null) await expect(width).toHaveValue(text);
          // The keyboard stays where it was
          if (next !== null) {
            await expect(program(page).locator("[data-block-id=w] [data-slot-trigger]")).toBeFocused();
          }
          const versions = file.writes.length;
          await page.getByText("Wenn Start geklickt").click();
          await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
          if (block !== null) await expect(blockButton(page, block)).toBeVisible();
          expect(file.writes.length).toBe(versions);
          expect(pageErrors).toEqual([]);
        });
      }
    }

    test("an expression that was replaced before is not offered in the new program", async ({ page }) => {
      await page.setViewportSize(VIEWPORTS.laptop);
      const file = await replaceBlocksFile(page, fileWith(num(3), ref("laenge"), num(60), is(true)));
      const deliver = await startRestoring(page, file);
      await blockButton(page, "Schritte vorwärts: laenge").click();
      await dialogs(page).getByRole("button", { name: "Stattdessen eine Zahl eingeben" }).click();
      await page.keyboard.type("50");
      await expect(dialogs(page).getByRole("button", { name: /^Wieder/ })).toBeVisible();
      file.content = fileWith(num(3), num(7), num(60), is(true));
      deliver();
      const steps = field(page, "Schritte vorwärts");
      await expect(steps).toHaveValue("7");
      await expect(dialogs(page)).toHaveCount(0);
      await steps.click();
      await expect(dialogs(page).getByRole("button", { name: "Fertig" })).toBeVisible();
      await expect(dialogs(page).getByRole("button", { name: /^Wieder/ })).toHaveCount(0);
    });

    test("the boxes of angle and condition close and show the new values", async ({ page }) => {
      await page.setViewportSize(VIEWPORTS.laptop);
      const file = await replaceBlocksFile(page, OLD);
      const deliver = await startRestoring(page, file);
      await field(page, "Grad links").click();
      await dialogs(page).getByRole("slider").focus();
      await page.keyboard.press("PageUp");
      file.content = fileWith(num(3), num(80), num(45), is(false));
      deliver();
      await expect(field(page, "Grad links")).toHaveValue("45");
      await expect(dialogs(page)).toHaveCount(0);
      await expect(field(page, "Grad links")).toBeFocused();
      await expect(blockButton(page, "Wenn falsch dann")).toBeVisible();
      await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    });

    test("an open condition closes too", async ({ page }) => {
      await page.setViewportSize(VIEWPORTS.laptop);
      const file = await replaceBlocksFile(page, OLD);
      const deliver = await startRestoring(page, file);
      await blockButton(page, "Bedingung: wahr").click();
      await dialogs(page).getByRole("button", { name: "nicht", exact: true }).click();
      file.content = fileWith(num(3), num(80), num(60), is(false));
      deliver();
      await expect(blockButton(page, "Bedingung: falsch")).toBeFocused();
      await expect(dialogs(page)).toHaveCount(0);
      await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    });

    for (const hasBox of [true, false]) {
      test(`freezing keeps the last saved number (${hasBox ? "box open" : "field only"})`, async ({
        page,
      }) => {
        await page.setViewportSize(VIEWPORTS.laptop);
        const file = await replaceBlocksFile(page, OLD);
        const deliver = await startRestoring(page, file);
        const width = field(page, "Stiftdicke");
        await (hasBox ? width.click() : width.focus());
        await page.keyboard.press("Control+a");
        await page.keyboard.press("0");
        file.frozen = true;
        deliver();
        await expect(program(page).getByRole("spinbutton")).toHaveCount(0);
        await expect(dialogs(page)).toHaveCount(0);
        await expect(blockButton(page, "Stiftdicke 3")).toBeVisible();
        const versions = file.writes.length;
        await page.getByText("Wenn Start geklickt").click();
        await expect(blockButton(page, "Stiftdicke 3")).toBeVisible();
        expect(file.writes.length).toBe(versions);
      });
    }
  });
});
