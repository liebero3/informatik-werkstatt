import { expect, test, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  installVirtualKeyboardMock,
  setVirtualKeyboardInset,
  waitForLayoutSettle,
} from "./helpers.js";

const KEYBOARD_PX = 336;
/** iOS zooms the 13.5px phone code font to 16px on focus. */
const FOCUS_ZOOM = 16 / 13.5;
const SYMBOL_BAR = '[aria-label="Programmiersymbole einfügen"]';

async function verticalEdges(
  page: Page,
  selector: string,
): Promise<{ readonly top: number; readonly bottom: number }> {
  return page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
    });
}

async function expectActiveLineAboveSymbolBar(page: Page): Promise<void> {
  await expect(page.locator(SYMBOL_BAR)).toBeVisible();
  await expect
    .poll(async () => {
      const line = await verticalEdges(page, ".cm-activeLine");
      const bar = await verticalEdges(page, SYMBOL_BAR);
      // Either of them scrolls, so the lower top edge is where the bars above the editor end.
      const pane = await verticalEdges(page, ".oide-workspace-pane");
      const scroller = await verticalEdges(page, ".cm-scroller");
      return line.top >= Math.max(pane.top, scroller.top) && line.bottom <= bar.top;
    }, "The active line must be visible between the bars above the editor and the symbol bar")
    .toBe(true);
}

test.describe("Workbench stays inside the viewport", () => {
  for (const moduleKind of ["java", "python", "sql", "web"]) {
    test(`${moduleKind}: the document is exactly as high as the window`, async ({ page }) => {
      await page.setViewportSize({
        width: VIEWPORTS.laptop.width,
        height: VIEWPORTS.laptop.height,
      });
      await page.goto(`/app/werkstatt/${moduleKind}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".cm-content").first()).toBeVisible();

      // Wheel over the top bar: nothing there scrolls, so any overflow would move the page.
      await page.mouse.move(500, 20);
      await page.mouse.wheel(0, 900);
      await waitForLayoutSettle(page);

      const metrics = await page.evaluate(() => ({
        overflowPx: document.documentElement.scrollHeight - window.innerHeight,
        scrollY: window.scrollY,
      }));
      expect(metrics).toEqual({ overflowPx: 0, scrollY: 0 });
      const editor = await verticalEdges(page, ".cm-editor");
      expect(editor.bottom - editor.top).toBeGreaterThan(200);
    });
  }

  test.describe("Virtual keyboard", () => {
    test.use({ hasTouch: true });

    test("shrinks the workbench and keeps the typed line above the symbol bar", async ({ page }) => {
      await installVirtualKeyboardMock(page);
      const { width, height } = VIEWPORTS.phonePortrait;
      await page.setViewportSize({ width, height });
      await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
      // The default scheme: its theme block once overrode the measured viewport height.
      await expect(page.locator(".oide-shell")).toHaveAttribute("data-theme", "light");

      await page.locator(".cm-content").first().click();
      await page.keyboard.press("ControlOrMeta+End");
      for (let i = 0; i < 40; i += 1) {
        await page.keyboard.press("Enter");
      }

      await setVirtualKeyboardInset(page, KEYBOARD_PX);
      expect(await verticalEdges(page, ".oide-shell")).toEqual({
        top: 0,
        bottom: height - KEYBOARD_PX,
      });
      await expectActiveLineAboveSymbolBar(page);

      // CodeMirror scrolls after Enter, the browser itself while typing: both must respect the bar.
      await page.keyboard.press("Enter");
      await expectActiveLineAboveSymbolBar(page);
      await page.keyboard.type("print(1)");
      await expectActiveLineAboveSymbolBar(page);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // The browser may move the visible area by the whole keyboard height: the workbench follows.
      await setVirtualKeyboardInset(page, KEYBOARD_PX, { panPx: KEYBOARD_PX });
      expect(await verticalEdges(page, ".oide-shell")).toEqual({ top: KEYBOARD_PX, bottom: height });
      await expectActiveLineAboveSymbolBar(page);
      expect((await verticalEdges(page, SYMBOL_BAR)).bottom).toBe(height);

      // iOS zooms in on focus and moves to the caret. The bar sits at the lower edge of the visible
      // area, while the workbench keeps its unzoomed height.
      const visibleHeight = Math.round((height - KEYBOARD_PX) / FOCUS_ZOOM);
      for (const panPx of [0, 300]) {
        await setVirtualKeyboardInset(page, KEYBOARD_PX, { scale: FOCUS_ZOOM, panPx });
        expect(await verticalEdges(page, ".oide-shell")).toEqual({
          top: panPx,
          bottom: panPx + height - KEYBOARD_PX,
        });
        expect((await verticalEdges(page, SYMBOL_BAR)).bottom).toBe(panPx + visibleHeight);
        await expectActiveLineAboveSymbolBar(page);
        await page.keyboard.press("Enter");
        await page.keyboard.type("print(2)");
        await expectActiveLineAboveSymbolBar(page);
      }

      // Zooming without a keyboard leaves the layout alone.
      await setVirtualKeyboardInset(page, 0, { scale: 1.8, panPx: 200 });
      await expect(page.locator(SYMBOL_BAR)).toHaveCount(0);
      expect(await verticalEdges(page, ".oide-shell")).toEqual({ top: 0, bottom: height });
    });

    for (const moduleKind of ["java", "python", "sql", "web"]) {
      test(`${moduleKind}: landscape phone keeps the active line above the symbol bar`, async ({
        page,
      }) => {
        await installVirtualKeyboardMock(page);
        await page.setViewportSize({ width: 812, height: 375 });
        await page.goto(`/app/werkstatt/${moduleKind}`, { waitUntil: "domcontentloaded" });
        await page.locator(".cm-content").first().click();
        await page.keyboard.press("ControlOrMeta+End");

        // Nothing is typed before each check: opening the keyboard and the bar itself must suffice.
        for (const scale of [1, FOCUS_ZOOM]) {
          await setVirtualKeyboardInset(page, 0);
          await setVirtualKeyboardInset(page, 195, { scale });
          await expectActiveLineAboveSymbolBar(page);
          await page.locator(SYMBOL_BAR).getByRole("button").first().click();
          await waitForLayoutSettle(page);
          await expectActiveLineAboveSymbolBar(page);
        }
      });
    }
  });
});
