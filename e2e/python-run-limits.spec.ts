import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

async function runPython(page: Page, source: string, button = "Ausführen"): Promise<void> {
  await page.locator(".cm-editor .cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(source);
  await page
    .getByRole("toolbar", { name: "Python-Werkzeugleiste" })
    .getByRole("button", { name: button })
    .click();
}

test.describe("Python: long runs, deep recursion and endless loops", () => {
  test("finishes ordinary programs and explains why others were stopped", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');

    // The nested blocks need much of the worker's small JavaScript stack in every call.
    await runPython(
      page,
      `def summe(n):
    for i in range(1):
        if n > 0:
            if True:
                rest = max(0, summe(n - 1))
                return n + rest
    return 0

s = 0
for i in range(300000):
    s += i
print("Schleife", s)
print("Rekursion", summe(150))
`,
    );
    await expect(output).toContainText("Schleife 44999850000");
    await expect(output).toContainText("Rekursion 11325");
    await expect(output).toContainText("Erfolgreich beendet");

    await runPython(page, `def f(n):\n    return f(n + 1)\nf(0)\n`);
    await expect(output).toContainText("Rekursionstiefe überschritten");

    await runPython(page, `while True:\n    print("Hallo")\n`);
    await expect(output).toContainText("Zu viel Ausgabe (Endlosschleife?)");
    await expect(page.getByText("mehr als 65.536 Zeichen ausgegeben").first()).toBeVisible();

    await runPython(
      page,
      `from werkstatt import Turtle\nt = Turtle()\nwhile True:\n    t.forward(1)\n`,
    );
    await expect(output).toContainText("Zu viel auf der Bühne (Endlosschleife?)");

    // Searching a long list takes so long that the step limit does not help within the test.
    await runPython(page, `xs = list(range(10000))\nwhile True:\n    -1 in xs\n`);
    await page.getByRole("button", { name: "Ausführung stoppen" }).first().click();
    await expect(output).toContainText("Abgebrochen");
    expect(pageErrors).toEqual([]);
  });

  test("runs to the end when stepping and says how much was recorded", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
    await runPython(
      page,
      `s = 0\nfor i in range(5000):\n    s += i\nprint("Summe", s)\n`,
      "Schrittweise starten",
    );
    const output = page.locator('section[aria-label="Bühne und Inspektor"]');
    await expect(output).toContainText("Aufgezeichnet sind nur die ersten 2.000 Schritte.");
    await expect(page.getByRole("toolbar", { name: "Python-Werkzeugleiste" })).toContainText(
      "Erfolgreich beendet",
    );

    // The sum is printed after the recorded steps, so it only shows once stepping has ended.
    await expect(output).toContainText("Die ganze Ausgabe siehst du nach „Stopp“ in der Konsole.");
    await page
      .getByRole("toolbar", { name: "Python Zeitreise-Steuerung" })
      .getByRole("button", { name: "Debug stoppen" })
      .click();
    // Without enough space the tab sits in the "Mehr" menu.
    const consoleTab = output.getByRole("tab", { name: "Konsole" });
    if ((await consoleTab.count()) > 0) {
      await consoleTab.click();
    } else {
      await output.getByRole("button", { name: "Mehr Ansichten" }).click();
      await page.getByRole("menuitemradio", { name: "Konsole" }).click();
    }
    await expect(output).toContainText("Summe 12497500");
  });
});
