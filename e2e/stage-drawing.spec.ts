import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

interface CanvasCalls {
  stroke: number;
  fillRect: number;
  drawImage: number;
}

/** Counts canvas calls. Unlike timings, the counts do not depend on the load of the machine. */
async function countCanvasCalls(page: Page): Promise<() => Promise<CanvasCalls>> {
  await page.addInitScript(() => {
    const counts = { stroke: 0, fillRect: 0, drawImage: 0 };
    (window as unknown as Record<string, unknown>)["__canvasCalls"] = counts;
    const proto = CanvasRenderingContext2D.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    for (const name of Object.keys(counts) as (keyof typeof counts)[]) {
      const original = proto[name]!;
      proto[name] = function (this: unknown, ...args: unknown[]) {
        counts[name]++;
        return original.apply(this, args);
      };
    }
  });
  return () =>
    page.evaluate(() => ({
      ...((window as unknown as Record<string, unknown>)["__canvasCalls"] as CanvasCalls),
    }));
}

async function runProgram(page: Page, workshop: string, toolbar: string, code: string): Promise<void> {
  await page.goto(`/app/werkstatt/${workshop}`, { waitUntil: "domcontentloaded" });
  const editorContent = page.locator(".cm-editor .cm-content").first();
  await editorContent.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(code);
  await page
    .locator(`[aria-label="${toolbar}"]`)
    .getByRole("button", { name: "Ausführen" })
    .click();
}

test.describe("Stage — long drawings stay cheap to paint", () => {
  test("Java turtle with 30,000 lines is painted per run, not per packet", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    const canvasCalls = await countCanvasCalls(page);
    const lines = 30_000;

    await runProgram(
      page,
      "java",
      "Java-Steuerung",
      `public class Main {
  public static void main(String[] args) {
    Turtle t = new Turtle();
    for (int i = 0; i < ${lines}; i++) { t.forward(2); t.left(91); }
  }
}`,
    );

    await expect
      .poll(async () => (await canvasCalls()).stroke, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(lines);
    await expect(page.getByLabel("Zeitachse", { exact: true })).toBeVisible();
    // Mounting and layout may repaint a few times; one paint per packet needs many times more
    expect((await canvasCalls()).stroke).toBeLessThan(5 * lines);
    expect(pageErrors).toEqual([]);
  });

  test("Python pixel image is painted as one image, not pixel by pixel", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    const canvasCalls = await countCanvasCalls(page);

    await runProgram(
      page,
      "python",
      "Python-Werkzeugleiste",
      `from werkstatt import PixelCanvas
img = PixelCanvas(200, 200)
img.fill(200, 30, 30)
img.flush()
`,
    );

    await expect.poll(async () => (await canvasCalls()).drawImage).toBeGreaterThan(0);
    // Painting pixel by pixel needs 40,000 rectangles
    expect((await canvasCalls()).fillRect).toBeLessThan(1_000);
    expect(pageErrors).toEqual([]);
  });
});
