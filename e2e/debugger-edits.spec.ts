import { expect, test, type Page } from "@playwright/test";
import { VIEWPORTS, trackPageErrors } from "./helpers.js";

/** What the debugger does when the program changes, and where breakpoints end up (#183). */

const COUNTING_MAIN = `public class Main {
  public static void main(String[] args) {
    int a = 1;
    a = 2;
    a = 3;
    System.out.println(a);
  }
}
`;

const CHANGED_NOTICE = "Programm geändert. Bitte den Debugger neu starten.";

async function openWorkshop(page: Page, kind: "java" | "python", source: string): Promise<void> {
  await page.setViewportSize(VIEWPORTS.laptop);
  await page.goto(`/app/werkstatt/${kind}`, { waitUntil: "domcontentloaded" });
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toBeVisible();
  await editor.fill(source);
}

async function addJavaFile(page: Page, name: string, source: string): Promise<void> {
  await page.getByRole("button", { name: "+ Neue Datei" }).click();
  await page.getByLabel("Dateiname für neue Java-Datei").fill(name);
  await page.getByRole("button", { name: "Datei anlegen" }).click();
  const editor = page.locator(".cm-editor .cm-content").first();
  await expect(editor).toContainText(`public class ${name.replace(".java", "")}`);
  await editor.fill(source);
}

const inspector = (page: Page) => page.locator('section[aria-label="Bühne und Inspektor"]');
const activeLine = (page: Page) => page.locator('.cm-line[data-debug-active-line="true"]');
const breakpointLines = (page: Page) => page.locator('.cm-line[data-debug-breakpoint="true"]');
const fileTab = (page: Page, name: string) =>
  page.getByRole("tablist", { name: "Java-Projektdateien" }).getByRole("tab", { name });
const step = (page: Page, name: string) =>
  inspector(page).getByRole("button", { name, exact: true });

async function startJavaDebugger(page: Page): Promise<void> {
  await page
    .locator('[aria-label="Java-Steuerung"]')
    .getByRole("button", { name: /Schrittweise/ })
    .click();
  await expect(step(page, "Stopp")).toBeVisible();
}

/** Clicks the breakpoint gutter at the height of the first line containing `text`. */
async function clickGutter(page: Page, text: string): Promise<void> {
  const line = await page.locator(".cm-line", { hasText: text }).first().boundingBox();
  const gutter = await page.locator(".oide-cm6-debug-gutter").boundingBox();
  await page.mouse.click(gutter!.x + gutter!.width / 2, line!.y + line!.height / 2);
}

/** Opens an inspector tab, which may sit in the "Mehr" menu depending on the space available. */
async function openInspectorTab(page: Page, name: RegExp): Promise<void> {
  const tab = inspector(page).getByRole("tab", { name });
  if ((await tab.count()) > 0) {
    await tab.click();
    return;
  }
  await inspector(page).getByRole("button", { name: "Mehr Ansichten" }).click();
  await page.getByRole("menuitemradio", { name }).click();
}

async function insertLineAbove(page: Page, text: string, inserted: string): Promise<void> {
  await page.locator(".cm-line", { hasText: text }).first().click();
  await page.keyboard.press("Home");
  await page.keyboard.insertText(`${inserted}\n    `);
}

test.describe("Changing the program while debugging (#183)", () => {
  test("editing the program ends the debugger with a notice", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "java", COUNTING_MAIN);
    await startJavaDebugger(page);
    await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    a = 2;");

    await insertLineAbove(page, "int a = 1;", "int neu = 9;");
    await expect(inspector(page)).toContainText(CHANGED_NOTICE);
    await expect(activeLine(page)).toHaveCount(0);
    await expect(step(page, "Weiter")).toHaveCount(0);

    await startJavaDebugger(page);
    await expect(activeLine(page)).toHaveText("    int neu = 9;");
    await expect(inspector(page)).not.toContainText(CHANGED_NOTICE);
    expect(pageErrors).toEqual([]);
  });

  test("renaming or deleting a file ends the debugger, switching tabs does not", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  public static void main(String[] args) {\n    A a = new A();\n    a.f();\n    a.f();\n  }\n}\n",
    );
    await addJavaFile(page, "A.java", "public class A {\n  void f() {\n    int x = 1;\n    x++;\n  }\n}\n");
    await clickGutter(page, "x++;");
    await startJavaDebugger(page);

    await fileTab(page, "A.java").click();
    await fileTab(page, "Main.java").click();
    await expect(activeLine(page)).toHaveText("    A a = new A();");
    await addJavaFile(page, "Neu.java", "public class Neu {\n}\n");
    await expect(step(page, "Weiter")).toBeVisible();

    await fileTab(page, "A.java").click();
    await page.getByRole("button", { name: "A.java umbenennen" }).click();
    const nameField = page.locator('input[aria-label*="ateiname"]').last();
    await nameField.fill("Aneu.java");
    await nameField.press("Enter");
    await expect(fileTab(page, "Aneu.java")).toBeVisible();
    await expect(inspector(page)).toContainText(CHANGED_NOTICE);

    // The breakpoint moved along with the file and works after the restart.
    await startJavaDebugger(page);
    await step(page, "Bis Haltepunkt / Ende").click();
    await expect(activeLine(page)).toHaveText("    x++;");
    await expect(inspector(page)).toContainText("Aneu.java, Zeile 4");
    expect(pageErrors).toEqual([]);
  });

  test("breakpoints stay on their line of code when lines are inserted or deleted", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "java", COUNTING_MAIN);
    await clickGutter(page, "a = 3;");
    await expect(breakpointLines(page)).toHaveText("    a = 3;");

    await insertLineAbove(page, "int a = 1;", "int neu = 9;");
    await expect(breakpointLines(page)).toHaveText("    a = 3;");
    await startJavaDebugger(page);
    await step(page, "Bis Haltepunkt / Ende").click();
    await expect(inspector(page)).toContainText("Zeile 6");
    await expect(activeLine(page)).toHaveText("    a = 3;");

    // Enter in front of the statement leaves the indentation on the line above.
    await page.locator(".cm-line", { hasText: "a = 3;" }).click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(breakpointLines(page)).toHaveText("    a = 3;");

    await page.locator(".cm-line", { hasText: "int neu = 9;" }).click();
    await page.keyboard.press("Control+Shift+K");
    await expect(breakpointLines(page)).toHaveText("    a = 3;");
    await page.locator(".cm-line", { hasText: "a = 3;" }).click();
    await page.keyboard.press("Control+Shift+K");
    await expect(breakpointLines(page)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("Python breakpoints also move with their line, and an edit ends stepping", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(page, "python", "a = 1\na = 2\na = 3\nprint(a)\n");
    await clickGutter(page, "a = 3");
    await page.locator(".cm-line", { hasText: "a = 1" }).click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("neu = 9\n");
    await expect(breakpointLines(page)).toHaveText("a = 3");

    await page.getByRole("button", { name: "Schrittweise starten" }).first().click();
    await expect(activeLine(page)).toHaveText("neu = 9");
    await page.getByRole("button", { name: "Bis Haltepunkt oder Ende" }).click();
    await expect(activeLine(page)).toHaveText("a = 3");

    await page.locator(".cm-line", { hasText: "neu = 9" }).click();
    await page.keyboard.press("Control+Shift+K");
    await expect(breakpointLines(page)).toHaveText("a = 3");
    await expect(activeLine(page)).toHaveCount(0);
    await expect(inspector(page)).toContainText(CHANGED_NOTICE);
    expect(pageErrors).toEqual([]);
  });
});

test.describe("Breakpoints, stage and long runs in the Java debugger (#183)", () => {
  test("a breakpoint on a line without a statement moves to the next one", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  public static void main(String[] args) {\n    // Kommentar\n    int a = 1;\n    a = 2;\n  }\n}\n// Ende\n",
    );
    await clickGutter(page, "// Kommentar");
    await clickGutter(page, "// Ende");
    await startJavaDebugger(page);
    await expect(breakpointLines(page)).toHaveText(["    int a = 1;", "// Ende"]);
    await expect(inspector(page)).toContainText("Zeile 8 in Main.java");

    // While stepping, a new breakpoint moves right away.
    await clickGutter(page, "public static void main");
    await expect(breakpointLines(page)).toHaveText(["    int a = 1;", "// Ende"]);
    expect(pageErrors).toEqual([]);
  });

  test("a breakpoint in code that runs before main is hit at the start", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  static int start = doppelt(4);\n  static int g = start > 5 ? 1 : 2;\n  static int doppelt(int n) {\n    return n * 2;\n  }\n  public static void main(String[] args) {\n    int x = start;\n  }\n}\n",
    );
    await clickGutter(page, "static int g = ");
    await startJavaDebugger(page);
    await expect(breakpointLines(page)).toHaveText("    return n * 2;");
    await expect(activeLine(page)).toHaveText("    return n * 2;");
    await expect(inspector(page)).toContainText("Zeile 5");
    await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    int x = start;");
    expect(pageErrors).toEqual([]);
  });

  test("stepping back also takes back what was drawn", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  public static void main(String[] args) {\n    Turtle t = new Turtle();\n    t.forward(50);\n    t.right(90);\n    t.forward(50);\n    int z = 1;\n  }\n}\n",
    );
    await startJavaDebugger(page);
    /** Number of drawing commands on the stage. */
    const drawnCommands = async (): Promise<string | null> => {
      await openInspectorTab(page, /Bühne/);
      const timeline = inspector(page).getByLabel("Zeitachse", { exact: true });
      await expect(timeline).toBeEnabled();
      const count = await timeline.getAttribute("max");
      await openInspectorTab(page, /Debug|Time-Travel/);
      return count;
    };
    await step(page, "Weiter").click();
    await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    t.right(90);");
    const oneLine = await drawnCommands();
    await step(page, "Weiter").click();
    await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    int z = 1;");
    const twoLines = await drawnCommands();
    expect(twoLines).not.toBe(oneLine);

    await step(page, "Zurück").click();
    await step(page, "Zurück").click();
    expect(await drawnCommands()).toBe(oneLine);
    await step(page, "Weiter").click();
    await step(page, "Weiter").click();
    expect(await drawnCommands()).toBe(twoLines);
    expect(pageErrors).toEqual([]);
  });

  test("stepping back to before the first drawing empties the stage next to a kept run", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  public static void main(String[] args) {\n    int a = 1;\n    Turtle t = new Turtle();\n    t.forward(50);\n    int z = 1;\n  }\n}\n",
    );
    /** The stage has no drawing commands of the current run. */
    const expectEmptyStage = async (empty: boolean): Promise<void> => {
      await openInspectorTab(page, /Bühne/);
      await inspector(page).getByRole("button", { name: "Aktuell", exact: true }).click();
      const timeline = inspector(page).getByLabel("Zeitachse", { exact: true });
      await expect(timeline).toBeEnabled({ enabled: !empty });
      await openInspectorTab(page, /Debug|Time-Travel/);
    };
    await startJavaDebugger(page);
    await step(page, "Bis Haltepunkt / Ende").click();
    await expect(inspector(page)).toContainText("(beendet)");
    await openInspectorTab(page, /Konsole/);
    await page.getByRole("button", { name: "Lauf als Vergleich festhalten" }).click();

    // A new run starts without the drawing of the last one.
    await openInspectorTab(page, /Debug|Time-Travel/);
    await startJavaDebugger(page);
    await expect(activeLine(page)).toHaveText("    int a = 1;");
    await expectEmptyStage(true);
    for (let i = 0; i < 3; i++) await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    int z = 1;");
    await expectEmptyStage(false);
    for (let i = 0; i < 3; i++) await step(page, "Zurück").click();
    await expect(activeLine(page)).toHaveText("    int a = 1;");
    await expectEmptyStage(true);
    expect(pageErrors).toEqual([]);
  });

  test("neither the variables nor the pointer camera show names of the virtual machine", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      `public class Main {
  static int summe = 0;
  static abstract class Tier {
    int schritte;
    abstract void bewege();
  }
  static class Hund extends Tier {
    void bewege() {
      schritte += 2;
      schritte += 1;
    }
  }
  static class Katze extends Tier {
    void bewege() {
    }
  }
  static void zaehle() {
    summe += 1;
  }
  public static void main(String[] args) {
    Tier t = new Hund();
    t.bewege();
    zaehle();
  }
}
`,
    );
    await startJavaDebugger(page);
    const internalName = /\br\d+\b|\$vdisp|\$Statics|<init>/;
    for (const line of ["Tier t = new Hund();", "t.bewege();", "schritte += 2;", "schritte += 1;"]) {
      await expect(activeLine(page)).toContainText(line);
      await expect(inspector(page)).not.toContainText(internalName);
      await openInspectorTab(page, /Zeiger-Kamera/);
      const graph = page.getByRole("img", { name: "Live-Heap Objekt- und Zeigergraph" });
      if (line.startsWith("schritte")) {
        await expect(graph).toContainText("Hund.bewege.this");
        await expect(graph).toContainText("Main.main.t");
        await expect(inspector(page)).not.toContainText("Aliasing-Effekt");
      }
      await expect(inspector(page)).not.toContainText(internalName);
      await openInspectorTab(page, /Debug|Time-Travel/);
      await step(page, "Weiter").click();
    }
    await expect(activeLine(page)).toHaveText("    }");
    for (let i = 0; i < 2; i++) await step(page, "Weiter").click();
    await expect(activeLine(page)).toHaveText("    summe += 1;");
    await expect(inspector(page)).toContainText("Main.zaehle");
    await expect(inspector(page).getByText(/^r\d+$/)).toHaveCount(0);
    await step(page, "Bis Haltepunkt / Ende").click();
    await expect(inspector(page)).toContainText("Programm (beendet)");
    expect(pageErrors).toEqual([]);
  });

  test("a long run explains why it paused and continues on request", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await openWorkshop(
      page,
      "java",
      "public class Main {\n  public static void main(String[] args) {\n    int s = 0;\n    for (int i = 0; i < 1500; i++) {\n      s += i;\n    }\n    System.out.println(s);\n  }\n}\n",
    );
    await startJavaDebugger(page);
    const run = step(page, "Bis Haltepunkt / Ende");
    await run.click();
    await expect(inspector(page)).toContainText("macht hier eine Pause");
    await run.click();
    await expect(inspector(page)).toContainText("(beendet)");
    await expect(inspector(page)).not.toContainText("macht hier eine Pause");
    expect(pageErrors).toEqual([]);
  });
});
