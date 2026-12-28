import { expect, test, type Locator, type Page } from "@playwright/test";
import { trackPageErrors, VIEWPORTS } from "./helpers.js";

/** Ctrl+Z takes back the last change of the shown file, and only of that file. */

const MAIN = [
  "public class Main {",
  "  public static void main(String[] args) {",
  "    new Hund();",
  "  }",
  "}",
];
const HUND = ["public class Hund {", "  String name;", "}"];

const editor = (page: Page) => page.locator(".cm-editor .cm-content").first();
const fileTab = (page: Page, name: string) =>
  page.getByRole("tablist", { name: "Java-Projektdateien" }).getByRole("tab", { name });

async function expectText(page: Page, lines: readonly string[]): Promise<void> {
  await expect(page.locator(".cm-line")).toHaveText([...lines]);
}

async function openWorkshop(page: Page, kind: string): Promise<void> {
  await page.setViewportSize(VIEWPORTS.laptop);
  await page.goto(`/app/werkstatt/${kind}`, { waitUntil: "domcontentloaded" });
  await expect(editor(page)).toBeVisible();
}

/** Repeats `fill` if the editor, still loading, dropped the selection before the text arrived. */
async function setText(page: Page, lines: readonly string[]): Promise<void> {
  await expect(async () => {
    await editor(page).fill(lines.join("\n"));
    await expect(page.locator(".cm-line")).toHaveText([...lines], { timeout: 1_000 });
  }).toPass();
}

/** Signs in and opens a new Java project in "Meine Projekte". */
async function openProject(page: Page, files: Readonly<Record<string, readonly string[]>>) {
  await page.setViewportSize(VIEWPORTS.laptop);
  await page.goto("/app", { waitUntil: "domcontentloaded" });
  const loginResponse = page.waitForResponse(/\/api\/v2\/auth\/dev-login$/);
  await page.getByRole("button", { name: "Dev: Schüler" }).click();
  const { accessToken } = (await (await loginResponse).json()) as { accessToken: string };
  const res = await page.request.post("/api/v2/workspaces", {
    headers: { authorization: `Bearer ${accessToken}` },
    data: {
      title: "Hunde",
      moduleKind: "java",
      files: Object.entries(files).map(([path, lines]) => ({ path, content: lines.join("\n") })),
    },
  });
  expect(res.ok()).toBe(true);
  await page.goto(`/app/workspace/${((await res.json()) as { id: string }).id}`);
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  await expect(fileTab(page, "Main.java")).toBeVisible();
}

const scrollTop = (page: Page) =>
  page.locator(".cm-scroller").first().evaluate((el) => Math.round(el.scrollTop));

async function renameFile(page: Page, from: string, to: string): Promise<void> {
  await page.getByRole("button", { name: `${from} umbenennen` }).click();
  const nameField = page.locator('input[aria-label*="ateiname"]').last();
  await nameField.fill(to);
  await nameField.press("Enter");
  await expect(fileTab(page, to)).toBeVisible();
}

async function deleteLine(page: Page, text: string): Promise<void> {
  await page.locator(".cm-line", { hasText: text }).click();
  await page.keyboard.press("ControlOrMeta+Shift+K");
}

/** Types and takes it back, so that only the undo steps tell the file from an untouched one. */
async function typeAndUndo(target: Locator): Promise<void> {
  const before = await target.innerText();
  await target.click();
  await target.page().keyboard.insertText("weg");
  await expect(target).toContainText("weg");
  await target.page().keyboard.press("ControlOrMeta+z");
  expect(await target.innerText()).toBe(before);
}

async function expectNothingLeft(target: Locator, key: string): Promise<void> {
  const before = await target.innerText();
  await target.focus();
  await target.page().keyboard.press(key);
  expect(await target.innerText()).toBe(before);
}

test.describe("Undo stays in its file", () => {
  test("each Java file has its own undo steps and cursor, also after renaming", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openProject(page, { "Main.java": MAIN, "Hund.java": HUND });
    await fileTab(page, "Main.java").click();
    await deleteLine(page, "new Hund();");
    const shortMain = MAIN.filter((line) => !line.includes("new Hund"));
    await expectText(page, shortMain);

    await fileTab(page, "Hund.java").click();
    await expectText(page, HUND);
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expectText(page, HUND);
    await deleteLine(page, "String name;");
    await expectText(page, [HUND[0]!, "}"]);

    // Back in Main.java: the line comes back, and typing goes on where the cursor stood.
    await fileTab(page, "Main.java").click();
    await expectText(page, shortMain);
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expectText(page, MAIN);
    await page.keyboard.press("End");
    await page.keyboard.type("//");
    await expectText(page, MAIN.map((line) => (line.includes("new Hund") ? `${line}//` : line)));

    await fileTab(page, "Hund.java").click();
    await renameFile(page, "Hund.java", "Katze.java");
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expectText(page, HUND);
    expect(pageErrors).toEqual([]);
  });

  test("renaming a file without an account keeps its undo steps and scroll position", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "java");
    await setText(page, [...MAIN, ...Array.from({ length: 60 }, () => "//")]);
    await page.keyboard.press("ControlOrMeta+Home");
    await deleteLine(page, "new Hund();");
    await expect(editor(page)).not.toContainText("new Hund();");
    await page.locator(".cm-scroller").first().evaluate((el) => el.scrollTo(0, 300));
    await expect.poll(() => scrollTop(page)).toBe(300);

    await renameFile(page, "Main.java", "Mein.java");
    await expect.poll(() => scrollTop(page)).toBe(300);
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor(page)).toContainText("new Hund();");
    expect(pageErrors).toEqual([]);
  });

  test("a file with Windows line endings opens unchanged and with nothing to undo", async ({ page }) => {
    await openProject(page, { "Main.java": [HUND.join("\r\n")] });
    await expectText(page, HUND);
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expectText(page, HUND);
  });

  test("web files keep their undo steps and scroll position when the tab changes", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "web");
    const files = page.getByRole("tablist", { name: "Projektdateien" });
    await files.getByRole("tab", { name: "style.css" }).click();
    const css = page.getByRole("textbox", { name: "Quelltext von style.css" });
    await css.click();
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.insertText(`/* neu */${"\n".repeat(60)}`);
    await expect(css).toContainText("/* neu */");
    await page.locator(".cm-scroller").first().evaluate((el) => el.scrollTo(0, 300));
    await expect.poll(() => scrollTop(page)).toBe(300);

    await files.getByRole("tab", { name: "index.html" }).click();
    const html = page.getByRole("textbox", { name: "Quelltext von index.html" });
    const before = await html.innerText();
    await html.focus();
    await page.keyboard.press("ControlOrMeta+z");
    expect(await html.innerText()).toBe(before);

    await files.getByRole("tab", { name: "style.css" }).click();
    await expect.poll(() => scrollTop(page)).toBe(300);
    await expect(css).toContainText("/* neu */");
    await css.focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(css).not.toContainText("/* neu */");
    expect(pageErrors).toEqual([]);
  });

  test.describe("a new file does not take over the steps of a deleted one with the same name", () => {
    test("java", async ({ page }) => {
      await openWorkshop(page, "java");
      const addFile = async () => {
        await page.getByRole("button", { name: "+ Neue Datei" }).click();
        await page.getByLabel("Dateiname für neue Java-Datei").fill("Hund.java");
        await page.getByRole("button", { name: "Datei anlegen" }).click();
        await expect(editor(page)).toContainText("class Hund");
      };
      await addFile();
      await typeAndUndo(editor(page));
      await page.getByRole("button", { name: "Hund.java löschen" }).click();
      await page
        .getByRole("region", { name: "Datei löschen bestätigen" })
        .getByRole("button", { name: "Bestätigen" })
        .click();
      await expect(editor(page)).toContainText("class Main");
      await addFile();
      await expectNothingLeft(editor(page), "ControlOrMeta+Shift+Z");
    });

    test("web", async ({ page }) => {
      await openWorkshop(page, "web");
      const newFile = page.getByRole("textbox", { name: "Quelltext von neu.css" });
      const addFile = async () => {
        const nameField = page.getByRole("textbox", { name: "Neuer Dateiname" });
        await nameField.fill("neu.css");
        await nameField.press("Enter");
        await expect(newFile).toBeVisible();
      };
      await addFile();
      await typeAndUndo(editor(page));
      await page.getByRole("button", { name: "neu.css löschen" }).click();
      await page.getByRole("button", { name: "Datei löschen", exact: true }).click();
      await expect(newFile).toHaveCount(0);
      await addFile();
      await expectNothingLeft(editor(page), "ControlOrMeta+Shift+Z");
    });
  });

  for (const kind of ["java", "web"]) {
    test(`resetting the free workshop (${kind}) leaves nothing to undo`, async ({ page }) => {
      await openWorkshop(page, kind);
      const template = await editor(page).innerText();
      await editor(page).click();
      await page.keyboard.insertText("weg");
      await expect(editor(page)).toContainText("weg");
      await page.getByRole("button", { name: "Weitere Aktionen" }).first().click();
      await page.getByRole("menuitem", { name: "Auf Vorlage zurücksetzen" }).click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Auf Vorlage zurücksetzen" })
        .click();
      await expect(editor(page)).not.toContainText("weg");
      expect(await editor(page).innerText()).toBe(template);
      await expectNothingLeft(editor(page), "ControlOrMeta+z");
    });
  }

  test("after loading a web template there is nothing to undo or redo from the previous project", async ({ page }) => {
    await openWorkshop(page, "web");
    const template = page.getByRole("combobox", { name: "Web-Vorlage auswählen" });
    const files = page.getByRole("tablist", { name: "Projektdateien" });
    const css = page.getByRole("textbox", { name: "Quelltext von style.css" });
    await files.getByRole("tab", { name: "style.css" }).click();
    await typeAndUndo(css);
    await files.getByRole("tab", { name: "index.html" }).click();

    const first = await template.inputValue();
    const values = await template
      .locator("option")
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    await template.selectOption(values.find((value) => value !== "" && value !== first)!);
    await expect(editor(page)).not.toContainText("Kim Beispiel");
    await expectNothingLeft(editor(page), "ControlOrMeta+z");

    await template.selectOption(first);
    await expect(editor(page)).toContainText("Kim Beispiel");
    await files.getByRole("tab", { name: "style.css" }).click();
    await expectNothingLeft(css, "ControlOrMeta+Shift+Z");
  });

  test("leaving a task takes its undo steps along", async ({ page }) => {
    await openProject(page, { "Main.java": MAIN });
    const saved = page.waitForResponse((res) => res.request().method() === "PUT");
    await deleteLine(page, "new Hund();");
    await saved;
    // The free workshop also calls its file Main.java.
    await page.evaluate(() => {
      window.history.pushState({}, "", "/app/werkstatt/java");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(editor(page)).toContainText("Hallo");
    const template = await editor(page).innerText();
    await editor(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await editor(page).innerText()).toBe(template);
  });
});

test.describe("Quick fixes in the editor", () => {
  /** Applies the fix offered at the line of the only gutter mark. */
  async function applyFix(page: Page, title: RegExp): Promise<void> {
    await page.locator(".oide-cm6-gutter-marker").first().click();
    await page.locator(".oide-cm6-diag-quickfix-btn", { hasText: title }).first().click();
  }

  test("one Ctrl+Z takes back exactly the fix", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "java");
    const typed = [
      "public class Main {",
      "  public static void main(String[] args) {",
      '    String s = "a";',
      '    if (s == "b") s = "c";',
      "  }",
      "}",
    ];
    await setText(page, [...typed.slice(0, 3), ...typed.slice(4)]);
    await page.locator(".cm-line", { hasText: "String s" }).click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(`\n${typed[3]}`);
    await expectText(page, typed);

    await applyFix(page, /equals/);
    const fixed = typed.map((line) => line.replace('s == "b"', 's.equals("b")'));
    await expectText(page, fixed);
    await page.keyboard.press("ControlOrMeta+z");
    await expectText(page, typed);
    await page.keyboard.press("ControlOrMeta+Shift+Z");
    await expectText(page, fixed);
    expect(pageErrors).toEqual([]);
  });

  test("typing goes on behind the inserted semicolon", async ({ page }) => {
    await openWorkshop(page, "java");
    await setText(page, MAIN.filter((line) => !line.includes("new Hund")));
    await page.locator(".cm-line", { hasText: "void main" }).click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("\n    int x = 3");
    await applyFix(page, /Semikolon|;/);
    await expect(page.locator(".cm-line").nth(2)).toHaveText("    int x = 3;");
    await expect(editor(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.type("int y = 4;");
    await expect(page.locator(".cm-line").nth(2)).toHaveText("    int x = 3;");
    await expect(page.locator(".cm-line").nth(3)).toHaveText("    int y = 4;");
  });
});
