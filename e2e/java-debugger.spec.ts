import { expect, test, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  clickMobileNavTab,
  trackPageErrors,
} from "./helpers.js";

const MAIN_SOURCE = `public class Main {
  public static void main(String[] args) {
    Zaehler z = new Zaehler();
    int x = z.doppelt(4);
    System.out.println(x);
  }
}
`;

/** The methods start far below the first screen, so the editor has to scroll to them. */
const COUNTER_SOURCE = `public class Zaehler {
${"  // Platzhalter\n".repeat(60)}  public int doppelt(int wert) {
    int ergebnis = wert * 2;
    return ergebnis;
  }
}
`;

async function openTwoFileProject(page: Page): Promise<void> {
  await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toBeVisible();
  await editor.fill(MAIN_SOURCE);
  await page.getByRole("button", { name: "+ Neue Datei" }).click();
  await page.getByLabel("Dateiname für neue Java-Datei").fill("Zaehler.java");
  await page.getByRole("button", { name: "Datei anlegen" }).click();
  await expect(editor).toContainText("public class Zaehler");
  await editor.fill(COUNTER_SOURCE);
}

function fileTab(page: Page, name: string) {
  return page.getByRole("tablist", { name: "Java-Projektdateien" }).getByRole("tab", { name });
}

test.describe("Java debugger across project files (#183)", () => {
  test("stepping opens the file that runs, marks its line and returns, forward and backward", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openTwoFileProject(page);

    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    const activeLine = page.locator('.cm-line[data-debug-active-line="true"]');
    const gutterArrow = page.locator(".oide-cm6-debug-marker--active");
    const preview = inspector.getByLabel("Aktuelle Quelltext-Vorschau");
    const next = inspector.getByRole("button", { name: "Weiter", exact: true });
    const back = inspector.getByRole("button", { name: "Zurück", exact: true });

    const expectPosition = async (file: string, line: number, text: string): Promise<void> => {
      await expect(fileTab(page, file)).toHaveAttribute("aria-selected", "true");
      await expect(activeLine).toHaveCount(1);
      await expect(activeLine).toHaveText(text);
      await expect(activeLine).toBeInViewport();
      await expect(gutterArrow).toHaveText("▶");
      await expect(gutterArrow).toBeInViewport();
      // Following the line scrolls the editor, never the page around it.
      await expect(page.getByRole("banner").first()).toBeInViewport({ ratio: 1 });
      await expect(preview).toContainText(text.trim());
      await expect(inspector).toContainText(`${file}, Zeile ${line}`);
    };

    // The second file is open; starting must bring up Main.java.
    await expect(fileTab(page, "Zaehler.java")).toHaveAttribute("aria-selected", "true");
    await page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: /Schrittweise|Debug/ })
      .click();
    await expectPosition("Main.java", 3, "    Zaehler z = new Zaehler();");
    await next.click();
    await expectPosition("Main.java", 4, "    int x = z.doppelt(4);");
    await next.click();
    await expectPosition("Zaehler.java", 63, "    int ergebnis = wert * 2;");
    await next.click();
    await expectPosition("Zaehler.java", 64, "    return ergebnis;");
    await next.click();
    await expectPosition("Main.java", 4, "    int x = z.doppelt(4);");
    await expect(inspector).toContainText("Zurück aus Zaehler.doppelt");
    await back.click();
    await expectPosition("Zaehler.java", 64, "    return ergebnis;");
    await next.click();
    await next.click();
    await expectPosition("Main.java", 5, "    System.out.println(x);");

    expect(pageErrors).toEqual([]);
  });

  test("breakpoints belong to their file and keep working after switching files", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openTwoFileProject(page);

    // CodeMirror hides its gutters from the accessibility tree, hence no role selector here.
    const gutterMarker = (line: number) =>
      page.locator(`.oide-cm6-debug-marker[aria-label^="Haltepunkt in Zeile ${line} "]`);
    /** Clicks the breakpoint gutter at the height of a source line, as a learner would. */
    const clickGutter = async (text: string): Promise<void> => {
      const line = await page.locator(".cm-line", { hasText: text }).boundingBox();
      const gutter = await page.locator(".oide-cm6-debug-gutter").boundingBox();
      await page.mouse.click(gutter!.x + gutter!.width / 2, line!.y + line!.height / 2);
    };
    const breakpointLines = page.locator('.cm-line[data-debug-breakpoint="true"]');
    await fileTab(page, "Main.java").click();
    await clickGutter("System.out.println(x);");
    await expect(gutterMarker(5)).toHaveText("●");
    await expect(breakpointLines).toHaveText("    System.out.println(x);");
    await fileTab(page, "Zaehler.java").click();
    await expect(page.locator(".cm-editor .cm-content").first()).toContainText("class Zaehler");
    await expect(breakpointLines).toHaveCount(0);
    // Scroll to the end of the second file and stop there on its return statement.
    await page.locator(".cm-editor .cm-content").first().press("Control+End");
    await clickGutter("return ergebnis;");
    await expect(gutterMarker(64)).toHaveText("●");
    await expect(breakpointLines).toHaveText("    return ergebnis;");
    await fileTab(page, "Main.java").click();
    await expect(breakpointLines).toHaveText("    System.out.println(x);");

    await page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: /Schrittweise|Debug/ })
      .click();
    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    const run = inspector.getByRole("button", { name: "Bis Haltepunkt / Ende" });
    await run.click();
    await expect(inspector).toContainText("Zaehler.java, Zeile 64");
    await expect(fileTab(page, "Zaehler.java")).toHaveAttribute("aria-selected", "true");
    await run.click();
    await expect(inspector).toContainText("Main.java, Zeile 5");
    await expect(fileTab(page, "Main.java")).toHaveAttribute("aria-selected", "true");
    expect(pageErrors).toEqual([]);
  });

  test.describe("Touch", () => {
    test.use({ hasTouch: true });

    test("on a phone the source preview follows into the second file", async ({ page }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize(VIEWPORTS.phonePortrait);
      await openTwoFileProject(page);
      await clickMobileNavTab(page, /^Bühne$/i);

      const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
      await inspector.getByRole("button", { name: "Mehr Ansichten" }).click();
      await page.getByRole("menuitemradio", { name: /Time-Travel/ }).click();
      await inspector.getByRole("button", { name: "Schrittweise starten" }).click();
      const next = inspector.getByRole("button", { name: "Weiter", exact: true });
      await next.click();
      await next.click();
      await expect(inspector).toContainText("Zaehler.java, Zeile 63");
      await expect(inspector.getByLabel("Aktuelle Quelltext-Vorschau")).toContainText(
        "int ergebnis = wert * 2;",
      );
      await assertNoHorizontalOverflow(page, "Java debugger on 390x844");
      await clickMobileNavTab(page, /^Editor$/i);
      await expect(page.locator('.cm-line[data-debug-active-line="true"]')).toBeInViewport();
      expect(pageErrors).toEqual([]);
    });
  });
});
