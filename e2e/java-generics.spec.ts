import { expect, test, type Page } from "@playwright/test";
import { VIEWPORTS, assertNoHorizontalOverflow, trackPageErrors } from "./helpers.js";

const SOURCE = `import java.util.ArrayList;

public class Main {
  static <T extends Comparable<T>> T groesstes(ArrayList<T> liste) {
    T bisher = liste.get(0);
    for (T element : liste) {
      if (element.compareTo(bisher) > 0) {
        bisher = element;
      }
    }
    return bisher;
  }
  public static void main(String[] args) {
    ArrayList<Double> preise = new ArrayList<>();
    preise.add(2.5);
    preise.add(9.75);
    preise.add(4.0);
    System.out.println("Teuerster: " + groesstes(preise));
    Integer a = 128;
    Integer b = 128;
    System.out.println((a == b) + " " + a.equals(b));
    for (double preis : preise) {
      preise.remove(preis);
    }
  }
}
`;

async function openWorkshop(page: Page): Promise<void> {
  await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toContainText("public class Main");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(SOURCE);
}

test.describe("Java: lists of numbers and generic methods (#223)", () => {
  test("runs loops over lists and stops when the list changes meanwhile", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openWorkshop(page);
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');
    await page.locator('[aria-label="Java-Steuerung"]').getByRole("button", { name: "Ausführen" }).click();
    await expect(output).toContainText("Teuerster: 9.75");
    await expect(output).toContainText("false true");
    await expect(output.getByRole("alert")).toHaveText(
      "Laufzeitfehler in Main.java, Zeile 22 (ConcurrentModificationException): " +
        "Die Sammlung wurde verändert, während eine Schleife sie durchläuft.",
    );
    await assertNoHorizontalOverflow(page, "Java workshop with a loop over a list");
    expect(pageErrors).toEqual([]);
  });

  test("the debugger tells two equal numbers apart", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.laptop);
    await openWorkshop(page);
    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    const activeLine = page.locator('.cm-line[data-debug-active-line="true"]');
    await page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: /Schrittweise|Debug/ })
      .first()
      .click();
    const line = await page.locator(".cm-line", { hasText: "(a == b)" }).boundingBox();
    const gutter = await page.locator(".oide-cm6-debug-gutter").boundingBox();
    await page.mouse.click(gutter!.x + gutter!.width / 2, line!.y + line!.height / 2);
    await expect(page.locator('.cm-line[data-debug-breakpoint="true"]')).toContainText("(a == b)");
    await inspector.getByRole("button", { name: /Bis Haltepunkt/ }).click();
    await expect(activeLine).toContainText("(a == b)");
    const values = inspector.getByRole("cell", { name: /^128 \(Integer #\d+\)/ });
    await expect(values).toHaveCount(2);
    const numbers = (await values.allInnerTexts()).map((text) => /#\d+/.exec(text)?.[0]);
    expect(new Set(numbers).size).toBe(2);
    expect(pageErrors).toEqual([]);
  });
});
