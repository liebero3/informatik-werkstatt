import { expect, test, type Page } from "@playwright/test";
import { VIEWPORTS, assertNoHorizontalOverflow, trackPageErrors } from "./helpers.js";

const SOURCE = `import java.util.*;

public class Main {
  record Person(String name, int alter) { }
  public static void main(String[] args) {
    ArrayList<Person> liste = new ArrayList<>();
    liste.add(new Person("Mia", 16));
    liste.add(new Person("Ben", 12));
    liste.add(new Person("Ada", 16));
    int grenze = 13;
    liste.sort(Comparator.comparing(Person::alter).thenComparing(Person::name));
    liste.removeIf(p -> p.alter() < grenze);
    liste.forEach(p -> {
      String text = p.name() + " ab " + grenze;
      System.out.println(text);
    });
  }
}
`;

async function openWorkshop(page: Page, source: string): Promise<void> {
  await page.setViewportSize(VIEWPORTS.laptop);
  await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toContainText("public class Main");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(source);
}

const control = (page: Page) => page.locator('[aria-label="Java-Steuerung"]');
const inspectorOf = (page: Page) => page.locator('section[aria-label="Bühne und Inspektor"]');

test.describe("Java: lambda expressions and method references (#224)", () => {
  test("runs functions on a list and stops at a breakpoint inside one", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, SOURCE);
    const inspector = inspectorOf(page);
    await control(page).getByRole("button", { name: "Ausführen" }).click();
    await expect(inspector).toContainText("Ada ab 13");
    await expect(inspector).toContainText("Mia ab 13");
    await expect(inspector).not.toContainText("Ben ab 13");

    await control(page).getByRole("button", { name: /Schrittweise|Debug/ }).first().click();
    const line = await page.locator(".cm-line", { hasText: "println(text)" }).boundingBox();
    const gutter = await page.locator(".oide-cm6-debug-gutter").boundingBox();
    await page.mouse.click(gutter!.x + gutter!.width / 2, line!.y + line!.height / 2);
    await expect(page.locator('.cm-line[data-debug-breakpoint="true"]')).toContainText("println(text)");
    await inspector.getByRole("button", { name: /Bis Haltepunkt/ }).click();
    await expect(page.locator('.cm-line[data-debug-active-line="true"]')).toContainText("println(text)");
    await expect(inspector).toContainText("Main.main (Lambda)");
    await expect(inspector.getByRole("cell", { name: "grenze", exact: true })).toBeVisible();
    await expect(inspector.getByRole("cell", { name: '"Ada ab 13"' })).toBeVisible();
    await expect(inspector).not.toContainText("$$Lambda");
    await assertNoHorizontalOverflow(page, "Java debugger inside a lambda expression");
    expect(pageErrors).toEqual([]);
  });

  test("explains why a changing variable cannot be used", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, SOURCE.replace("    liste.forEach", "    grenze++;\n    liste.forEach"));
    await control(page).getByRole("button", { name: "Ausführen" }).click();
    await expect(page.getByText("Der Lambda-Ausdruck kann 'grenze' nicht verwenden").first()).toBeVisible();
    await expect(inspectorOf(page)).not.toContainText("Mia ab 13");
    expect(pageErrors).toEqual([]);
  });

  test("offers the methods of the parameter while typing", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, SOURCE);
    await page.locator(".cm-line", { hasText: "liste.removeIf" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("liste.forEach(p -> p.");
    const list = page.locator(".cm-tooltip-autocomplete");
    await expect(list).toContainText("alter");
    await expect(list).toContainText("name");
    expect(pageErrors).toEqual([]);
  });

  test("suggests methods as soon as `::` is typed", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, SOURCE);
    await page.locator(".cm-line", { hasText: "liste.removeIf" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("liste.sort(Comparator.comparing(Person::");
    const list = page.locator(".cm-tooltip-autocomplete");
    await expect(list).toContainText("alter");
    await expect(list).toContainText("new");
    expect(pageErrors).toEqual([]);
  });

  test("completes names with umlauts behind `::`", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, SOURCE.replace("record Person(", "record Übung(int größe) { }\n  record Person("));
    await page.locator(".cm-line", { hasText: "liste.removeIf" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("java.util.function.Function<Übung, Integer> f = Übung::grö");
    const list = page.locator(".cm-tooltip-autocomplete");
    await expect(list.getByRole("option")).toHaveCount(1);
    await expect(list).toContainText("größe");
    await page.keyboard.type("ß");
    await list.getByRole("option", { name: "größe" }).click();
    await expect(page.locator(".cm-line", { hasText: "Übung::" })).toHaveText(/= Übung::größe$/);
    expect(pageErrors).toEqual([]);
  });
});
