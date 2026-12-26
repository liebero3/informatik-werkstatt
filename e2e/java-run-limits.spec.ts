import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

async function runJava(page: Page, body: string): Promise<void> {
  const editorContent = page.locator(".cm-editor .cm-content").first();
  await editorContent.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(
    `public class Main {\n  public static void main(String[] args) {\n    ${body}\n  }\n}\n`,
  );
  await page
    .locator('[aria-label="Java-Steuerung"]')
    .getByRole("button", { name: "Ausführen" })
    .click();
}

test.describe("Java: long runs and endless loops (#185)", () => {
  test("finishes long runs, stops endless loops by button and explains endless output", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');

    await runJava(
      page,
      `long summe = 0; for (int i = 0; i < 2000000; i++) { summe += i; } System.out.println("Summe " + summe);`,
    );
    await expect(output).toContainText("Summe 1999999000000");
    await expect(output).toContainText("Erfolgreich");

    await runJava(page, `while (true) { }`);
    await page.getByRole("button", { name: "Stopp" }).click();
    await expect(output).toContainText("Abgebrochen");

    await runJava(page, `while (true) { System.out.println("Hallo"); }`);
    await expect(output.getByRole("alert")).toContainText("Es hat zu viel Text ausgegeben");
    await expect(output.getByRole("alert")).toBeInViewport();
    expect(pageErrors).toEqual([]);
  });

  test("shows the message about full memory above a long output", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');

    await runJava(
      page,
      `for (int i = 0; i < 200; i++) { System.out.println("Zeile " + i); } int[][] a = new int[1000][]; for (int i = 0; i < 1000; i++) { a[i] = new int[100000]; }`,
    );
    await expect(output).toContainText("Zeile 199");
    await expect(output.getByRole("alert")).toContainText("Der Speicher ist voll");
    await expect(output.getByRole("alert")).toBeInViewport();
  });
});
