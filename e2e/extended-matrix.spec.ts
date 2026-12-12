import { expect, test } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertUsableBox,
  trackPageErrors,
} from "./helpers.js";

test.describe("Extended E2E matrix @extended", () => {
  test("12 long filenames in Web workspace keep file selector and editor usable without horizontal overflow @extended", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await page.goto("/app/werkstatt/web", { waitUntil: "domcontentloaded" });
    await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

    const newFileInput = page.getByLabel("Neuer Dateiname");
    const addFileBtn = page.getByRole("button", { name: "+ Datei", exact: true });
    await expect(newFileInput).toBeVisible();

    const longNames: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const idx = String(i).padStart(2, "0");
      const fileName = `projekt_modul_komponente_sehr_langer_name_${idx}.js`;
      longNames.push(fileName);
      await newFileInput.fill(fileName);
      await addFileBtn.click();
    }

    const fileSelect = page.getByLabel("Projektdatei direkt wählen");
    await expect(fileSelect).toBeVisible();
    const lastFile = longNames[longNames.length - 1]!;
    await fileSelect.selectOption(lastFile);

    const editor = page.locator(".cm-editor").first();
    await assertUsableBox(page, editor, {
      minHeight: 160,
      minWidth: 300,
      label: "Web editor with 12 long filenames (1366x768)",
    });
    await assertNoHorizontalOverflow(page, "Web 12 long filenames (1366x768)");

    // Shrink to phone width and verify zero horizontal overflow & usable editor
    await page.setViewportSize({
      width: VIEWPORTS.phonePortrait.width,
      height: VIEWPORTS.phonePortrait.height,
    });
    await assertUsableBox(page, editor, {
      minHeight: 120,
      minWidth: 240,
      label: "Web editor with 12 long filenames (390x844)",
    });
    await assertNoHorizontalOverflow(page, "Web 12 long filenames (390x844)");
    expect(pageErrors).toEqual([]);
  });

  test("Zoom / ultra-tight height (640x360) keeps key workshops usable without overflow @extended", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 640, height: 360 });

    const cases = [
      {
        path: "/app/werkstatt/java",
        locator: ".cm-editor",
        minHeight: 80,
        label: "Java editor (640x360)",
      },
      {
        path: "/app/werkstatt/web",
        locator: ".cm-editor",
        minHeight: 80,
        label: "Web editor (640x360)",
      },
      {
        path: "/app/werkstatt/struktogramm",
        locator: '[aria-label="Struktogramm-Editor"]',
        minHeight: 110,
        label: "Struktogramm editor (640x360)",
      },
      {
        path: "/app/werkstatt/automata",
        locator: 'svg[aria-label^="Automat ("]',
        minHeight: 90,
        label: "Automata SVG (640x360)",
      },
    ] as const;

    for (const c of cases) {
      await page.goto(c.path, { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();
      await assertUsableBox(page, page.locator(c.locator).first(), {
        minHeight: c.minHeight,
        minWidth: 240,
        label: c.label,
      });
      await assertNoHorizontalOverflow(page, c.label);
    }

    expect(pageErrors).toEqual([]);
  });

  test("Narrowest phone (320x568) across all text & visual workshops stays usable @extended", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.smallPhone.width,
      height: VIEWPORTS.smallPhone.height,
    });

    const cases = [
      { path: "/app/werkstatt/java", locator: ".cm-editor", minHeight: 120, label: "Java (320x568)" },
      {
        path: "/app/werkstatt/python",
        locator: ".cm-editor",
        minHeight: 120,
        label: "Python (320x568)",
      },
      { path: "/app/werkstatt/web", locator: ".cm-editor", minHeight: 100, label: "Web (320x568)" },
      { path: "/app/werkstatt/sql", locator: ".cm-editor", minHeight: 100, label: "SQL (320x568)" },
      {
        path: "/app/werkstatt/struktogramm",
        locator: '[aria-label="Struktogramm-Editor"]',
        minHeight: 120,
        label: "Struktogramm (320x568)",
      },
      {
        path: "/app/werkstatt/automata",
        locator: 'svg[aria-label^="Automat ("]',
        minHeight: 120,
        label: "Automata (320x568)",
      },
    ] as const;

    for (const c of cases) {
      await page.goto(c.path, { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();
      await assertUsableBox(page, page.locator(c.locator).first(), {
        minHeight: c.minHeight,
        minWidth: 180,
        label: c.label,
      });
      await assertNoHorizontalOverflow(page, c.label);
    }

    expect(pageErrors).toEqual([]);
  });
});
