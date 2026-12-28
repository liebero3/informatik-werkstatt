import { expect, test, type Page } from "@playwright/test";
import { VIEWPORTS, assertNoHorizontalOverflow, trackPageErrors } from "./helpers.js";

const SOURCE = `public class Main {
  static class KontoException extends Exception {
    KontoException(String text) {
      super(text);
    }
  }
  static void abheben(int betrag) throws KontoException {
    try {
      if (betrag > 10) {
        throw new KontoException("Nur 10 Euro da");
      }
    } finally {
      System.out.println("geprüft");
    }
  }
  public static void main(String[] args) throws KontoException {
    try {
      abheben(20);
    } catch (KontoException e) {
      System.out.println("Gefangen: " + e.getMessage());
      e.printStackTrace();
    }
    abheben(30);
  }
}
`;

async function openWorkshop(page: Page, source: string): Promise<void> {
  await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toContainText("public class Main");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(source);
}

test.describe("Java: throwing and catching exceptions (#222)", () => {
  test("runs the catch block and shows an uncaught exception with its line", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openWorkshop(page, SOURCE);
    const controls = page.locator('[aria-label="Java-Steuerung"]');
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');

    await controls.getByRole("button", { name: "Ausführen" }).click();
    await expect(output).toContainText("Gefangen: Nur 10 Euro da");
    await expect(output).toContainText("at Main.abheben(Main.java:10)");
    await expect(output.getByRole("alert")).toHaveText(
      "Laufzeitfehler in Main.java, Zeile 10 (KontoException): Nur 10 Euro da",
    );
    await assertNoHorizontalOverflow(page, "Java workshop with an uncaught exception");
    expect(pageErrors).toEqual([]);
  });

  test("the debugger goes from throw over finally to catch", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openWorkshop(page, SOURCE);
    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    const activeLine = page.locator('.cm-line[data-debug-active-line="true"]');
    const next = inspector.getByRole("button", { name: "Weiter", exact: true });

    await page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: /Schrittweise|Debug/ })
      .first()
      .click();
    for (const line of [
      "abheben(20);",
      "if (betrag > 10) {",
      'throw new KontoException("Nur 10 Euro da");',
      "super(text);",
      "}",
      'throw new KontoException("Nur 10 Euro da");',
      'System.out.println("geprüft");',
      "}",
      "} catch (KontoException e) {",
      'System.out.println("Gefangen: " + e.getMessage());',
      "e.printStackTrace();",
    ]) {
      await expect(activeLine).toHaveText(new RegExp(`^\\s*${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
      await next.click();
    }
    await expect(activeLine).toContainText("abheben(30);");
    await inspector.getByRole("tab", { name: "Konsole" }).click();
    await expect(inspector).toContainText("at Main.abheben(Main.java:10)");
    expect(pageErrors).toEqual([]);
  });
});
