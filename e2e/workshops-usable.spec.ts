import { expect, test } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertUsableBox,
  clickMobileNavTab,
  installVirtualKeyboardMock,
  loginAsDevStudentOnHome,
  setVirtualKeyboardInset,
  trackPageErrors,
} from "./helpers.js";

test.describe("All 7 workshops — usable surfaces & real actions (Touch + Desktop)", () => {
  test.describe("Touch / Coarse-pointer workshops", () => {
    test.use({ hasTouch: true });

    test("Java on 390x844 (Touch): type code, run, inspect output & return to editor", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });

      await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const editor = page.locator(".cm-editor").first();
      await assertUsableBox(page, editor, {
        minHeight: 160,
        minWidth: 260,
        label: "Java editor (390x844)",
      });

      const editorContent = editor.locator(".cm-content");
      await editorContent.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      const marker = "// e2e-java-touch";
      await page.keyboard.type(marker, { delay: 0 });
      await expect(editorContent).toContainText(marker);

      const runBtn = page
        .locator('[aria-label="Java-Steuerung"]')
        .getByRole("button", { name: "Ausführen" });
      await expect(runBtn).toBeVisible();
      await runBtn.click();

      // Switch/confirm mobile output view ("Bühne" or "Ausgabe") and verify console output is usable
      await clickMobileNavTab(page, /^(Bühne|Ausgabe)$/i);
      const inspectorSection = page.locator('section[aria-label="Bühne und Inspektor"]');
      await assertUsableBox(page, inspectorSection, {
        minHeight: 160,
        minWidth: 260,
        label: "Java output inspector (390x844)",
      });
      await expect(inspectorSection).toContainText(/Erfolgreich|Hallo Informatik-Werkstatt/i, {
        timeout: 10_000,
      });

      // Return to Editor and verify editor is still usable and keeps typed content
      await clickMobileNavTab(page, /^Editor$/i);
      await assertUsableBox(page, editor, {
        minHeight: 160,
        minWidth: 260,
        label: "Java editor after output return (390x844)",
      });
      await expect(editorContent).toContainText(marker);

      await assertNoHorizontalOverflow(page, "Java on 390x844");
      expect(pageErrors).toEqual([]);
    });

    test("Python on 768x1024 (Tablet Portrait Touch): edit code, run & verify visible output", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.tabletPortrait.width,
        height: VIEWPORTS.tabletPortrait.height,
      });

      await page.goto("/app/werkstatt/python", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const editor = page.locator(".cm-editor").first();
      await assertUsableBox(page, editor, {
        minHeight: 180,
        minWidth: 320,
        label: "Python editor (768x1024)",
      });

      const editorContent = editor.locator(".cm-content");
      await editorContent.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type('print("E2E_PY_OK")', { delay: 0 });
      await expect(editorContent).toContainText("E2E_PY_OK");

      const runBtn = page
        .locator('[aria-label="Python-Werkzeugleiste"]')
        .getByRole("button", { name: "Ausführen" });
      await expect(runBtn).toBeVisible();
      await runBtn.click();

      // On 768px (< 840px compact breakpoint), open output tab and inspect console output
      await clickMobileNavTab(page, /^(Bühne|Ausgabe)$/i);
      const inspectorSection = page.locator('section[aria-label="Bühne und Inspektor"]');
      const consoleTab = inspectorSection.getByRole("tab", { name: "Konsole" });
      if (await consoleTab.isVisible()) {
        await consoleTab.click();
      }
      await expect(inspectorSection.getByText("E2E_PY_OK")).toBeVisible({ timeout: 10_000 });

      await assertNoHorizontalOverflow(page, "Python on 768x1024");
      expect(pageErrors).toEqual([]);
    });

    test("Web on 390x844 (Touch): CodeSymbolBar inserts symbol, open preview & return (#103, #106)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      const consoleIssues: string[] = [];
      page.on("console", (msg) => {
        const text = msg.text();
        if (
          /Content Security Policy|blob:null|Permissions policy violation.*unload/i.test(text)
        ) {
          consoleIssues.push(`[${msg.type()}] ${text}`);
        }
      });
      await installVirtualKeyboardMock(page);
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });

      await page.goto("/app/werkstatt/web", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const editor = page.locator(".cm-editor").first();
      await assertUsableBox(page, editor, {
        minHeight: 140,
        minWidth: 260,
        label: "Web editor (390x844)",
      });

      const editorContent = editor.locator(".cm-content");
      await editorContent.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("<!-- e2e-sym:", { delay: 0 });

      // Simulate iOS/iPadOS virtual keyboard opening (260px inset > 120px threshold)
      await setVirtualKeyboardInset(page, 260);
      const symbolBar = page.locator('[aria-label="Programmiersymbole einfügen"]');
      await expect(symbolBar).toBeVisible();
      const braceBtn = symbolBar.getByRole("button", { name: "Symbol { einfügen" });
      await expect(braceBtn).toBeVisible();
      await braceBtn.click();

      await expect(editorContent).toContainText("<!-- e2e-sym:{");
      // Close the HTML comment so the rest of index.html (#toggle-btn) stays intact in preview
      await page.keyboard.insertText(" -->");
      await setVirtualKeyboardInset(page, 0);

      // „Ausführen“ starts the JavaScript and reveals the preview
      await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
      await expect(page.locator('iframe[title^="Web-Vorschau"]')).toBeVisible();
      await clickMobileNavTab(page, /^Editor$/i);

      // Open preview tab on mobile and verify sandbox iframe has usable height
      await clickMobileNavTab(page, /^(Ausgabe|Vorschau|Bühne)$/i);
      const previewFrame = page.locator('iframe[title^="Web-Vorschau"]');
      await assertUsableBox(page, previewFrame, {
        minHeight: 140,
        minWidth: 240,
        label: "Web sandbox preview iframe (390x844)",
      });
      await expect(page.getByText("Sandbox bereit")).toBeVisible({ timeout: 10_000 });

      // Verify CSS & JS actually execute inside nested Zone-4 sandbox -> inner srcdoc iframe
      const innerPreview = page
        .frameLocator('iframe[title^="Web-Vorschau"]')
        .frameLocator('iframe[title="Vorschau"]');
      const card = innerPreview.locator(".card");
      await expect(card).toBeVisible({ timeout: 10_000 });
      const cardStyles = await card.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { borderRadius: cs.borderRadius, backgroundColor: cs.backgroundColor };
      });
      expect(cardStyles.borderRadius).toBe("16px");
      expect(cardStyles.backgroundColor).toBe("rgb(255, 255, 255)");

      const toggleBtn = innerPreview.locator("#toggle-btn");
      await expect(toggleBtn).toBeVisible();
      await toggleBtn.click();
      await expect(card).toHaveClass(/\baccent\b/);
      await expect(innerPreview.locator("#status")).toContainText("Farbwechsel: 1× geklickt");

      // Return to Editor
      await clickMobileNavTab(page, /^Editor$/i);
      await assertUsableBox(page, editor, {
        minHeight: 140,
        minWidth: 260,
        label: "Web editor after preview return (390x844)",
      });
      await expect(editorContent).toContainText("<!-- e2e-sym:{");

      await assertNoHorizontalOverflow(page, "Web on 390x844");
      expect(consoleIssues).toEqual([]);
      expect(pageErrors).toEqual([]);
    });

    test("SQL on 1024x768 (Tablet Landscape Touch): guest notice blocks blind run, then Dev-Login executes query (#107, #124)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.tabletLandscape.width,
        height: VIEWPORTS.tabletLandscape.height,
      });

      let sqlExecuteCallsWhileGuest = 0;
      await page.route("**/api/v2/sql/execute", async (route) => {
        sqlExecuteCallsWhileGuest += 1;
        await route.continue();
      });

      await page.goto("/app/werkstatt/sql", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      // Guest notice banner must be visible and Run button disabled to prevent blind guest runs
      const guestBanner = page.locator('[aria-label="Hinweis zum Gastmodus in SQL"]');
      await expect(guestBanner).toBeVisible();
      await expect(guestBanner).toContainText("Gastmodus:");

      const sqlEditor = page.locator(".cm-editor").first();
      await assertUsableBox(page, sqlEditor, {
        minHeight: 140,
        minWidth: 300,
        label: "SQL editor in guest mode (1024x768)",
      });

      const runBtn = page
        .locator('[aria-label="SQL-Steuerung"]')
        .getByRole("button", { name: "Ausführen" });
      await expect(runBtn).toBeVisible();
      await expect(runBtn).toBeDisabled();
      expect(sqlExecuteCallsWhileGuest, "Guest SQL view must not call /api/v2/sql/execute").toBe(0);

      // Sign in as Dev Student and run a real query against the seeded school DB
      await page.unroute("**/api/v2/sql/execute");
      await loginAsDevStudentOnHome(page);

      const workshopsSection = page.locator('section[aria-label="Freie Werkstätten"]');
      await workshopsSection.getByRole("button", { name: "SQL", exact: true }).click();
      await expect(page).toHaveURL(/\/app\/werkstatt\/sql$/);
      await expect(guestBanner).toHaveCount(0);

      await assertUsableBox(page, sqlEditor, {
        minHeight: 140,
        minWidth: 300,
        label: "SQL editor after Dev-Login (1024x768)",
      });

      const loggedInRunBtn = page
        .locator('[aria-label="SQL-Steuerung"]')
        .getByRole("button", { name: "Ausführen" });
      await expect(loggedInRunBtn).toBeEnabled();
      await loggedInRunBtn.click();

      const resultTable = page.locator('table[aria-label="SQL-Ergebnistabelle"]');
      await assertUsableBox(page, resultTable, {
        minHeight: 80,
        minWidth: 200,
        label: "SQL result table (1024x768)",
      });

      await assertNoHorizontalOverflow(page, "SQL on 1024x768");
      expect(pageErrors).toEqual([]);
    });

    test("Blocks on 844x390 & 320x568 (Touch): palette inserts block & block stack stays usable (#104)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);

      // 1) Tight landscape height (844x390)
      await page.setViewportSize({
        width: VIEWPORTS.phoneLandscape.width,
        height: VIEWPORTS.phoneLandscape.height,
      });
      await page.goto("/app/werkstatt/blocks", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const blockStack = page
        .getByText("Wenn Start geklickt")
        .locator("xpath=ancestor::section[1]/parent::div");
      await assertUsableBox(page, blockStack, {
        minHeight: 90,
        minWidth: 220,
        label: "Blocks stack (844x390)",
      });

      // Open collapsible palette and insert a block
      const paletteToggle = page.getByRole("button", { name: /\+ Bausteine einfügen/i });
      await expect(paletteToggle).toBeVisible();
      await paletteToggle.click();

      const paletteDrawer = page.locator("#oide-blocks-palette-drawer");
      await expect(paletteDrawer).toBeVisible();
      const beforeCount = await page.getByRole("button", { name: "Block löschen" }).count();
      const firstPaletteBlock = paletteDrawer.locator("button.oide-blocks-palette-btn").first();
      await expect(firstPaletteBlock).toBeVisible();
      await firstPaletteBlock.click();
      await expect(page.getByRole("button", { name: "Block löschen" })).toHaveCount(
        beforeCount + 1,
      );

      // Close palette and verify stack remains usable
      await page.getByRole("button", { name: /Bausteine ausblenden/i }).click();
      await assertUsableBox(page, blockStack, {
        minHeight: 90,
        minWidth: 220,
        label: "Blocks stack after insert (844x390)",
      });
      await assertNoHorizontalOverflow(page, "Blocks on 844x390");

      // 2) Narrowest phone portrait (320x568)
      await page.setViewportSize({
        width: VIEWPORTS.smallPhone.width,
        height: VIEWPORTS.smallPhone.height,
      });
      await assertUsableBox(page, blockStack, {
        minHeight: 140,
        minWidth: 240,
        label: "Blocks stack (320x568)",
      });
      await assertNoHorizontalOverflow(page, "Blocks on 320x568");
      expect(pageErrors).toEqual([]);
    });

    test("Struktogramm on 844x390 (Touch): visible, usable height & Pseudocode toggle works (#104)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.phoneLandscape.width,
        height: VIEWPORTS.phoneLandscape.height,
      });

      await page.goto("/app/werkstatt/struktogramm", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const toolbar = page.locator('[role="toolbar"][aria-label="Struktogramm-Ansicht"]');
      await expect(toolbar).toBeVisible();

      const editorHost = page.locator('[aria-label="Struktogramm-Editor"]');
      await assertUsableBox(page, editorHost, {
        minHeight: 140,
        minWidth: 300,
        label: "Struktogramm editor host (844x390)",
      });

      // On compact 390px height, code pane starts hidden -> button toggles "Pseudocode anzeigen/ausblenden"
      const toggleBtn = toolbar.getByRole("button", {
        name: /Pseudocode (anzeigen|ausblenden)/i,
      });
      await expect(toggleBtn).toBeVisible();
      const initialPressed = await toggleBtn.getAttribute("aria-pressed");
      await toggleBtn.click();
      await expect(toggleBtn).toHaveAttribute(
        "aria-pressed",
        initialPressed === "true" ? "false" : "true",
      );

      // Toggle back and verify editor host remains usable
      await toggleBtn.click();
      await expect(toggleBtn).toHaveAttribute("aria-pressed", initialPressed ?? "false");
      await assertUsableBox(page, editorHost, {
        minHeight: 140,
        minWidth: 300,
        label: "Struktogramm editor host after toggle (844x390)",
      });

      await assertNoHorizontalOverflow(page, "Struktogramm on 844x390");
      expect(pageErrors).toEqual([]);
    });

    test("Automata on 844x390 & 390x844 (Touch): SVG canvas fitted, state reachable & transition can be added (#105)", async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({
        width: VIEWPORTS.phoneLandscape.width,
        height: VIEWPORTS.phoneLandscape.height,
      });

      await page.goto("/app/werkstatt/automata", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

      const svgCanvas = page.locator('svg[aria-label^="Automat ("]');
      await assertUsableBox(page, svgCanvas, {
        minHeight: 100,
        minWidth: 240,
        label: "Automata SVG canvas (844x390)",
      });

      // Click a state node on the canvas
      const firstState = svgCanvas.locator('g[role="button"][aria-label^="Zustand "]').first();
      await expect(firstState).toBeVisible();
      await firstState.click();
      await expect(firstState).toHaveAttribute("aria-pressed", "true");

      // Open transition creation form and add a transition
      const openTransitionBtn = page.getByRole("button", { name: "+ Übergang anlegen" });
      await expect(openTransitionBtn).toBeVisible();
      await openTransitionBtn.click();

      const symbolInput = page.getByLabel("Übergangssymbol (leer oder ε für Epsilon)");
      await expect(symbolInput).toBeVisible();
      await symbolInput.fill("b");
      await page.getByRole("button", { name: "+ Hinzufügen" }).click();
      await expect(svgCanvas.locator('g[aria-label="Übergänge"]')).toContainText("b");

      await assertNoHorizontalOverflow(page, "Automata on 844x390");

      // Check portrait orientation (390x844) as well
      await page.setViewportSize({
        width: VIEWPORTS.phonePortrait.width,
        height: VIEWPORTS.phonePortrait.height,
      });
      await assertUsableBox(page, svgCanvas, {
        minHeight: 160,
        minWidth: 260,
        label: "Automata SVG canvas (390x844)",
      });
      await assertNoHorizontalOverflow(page, "Automata on 390x844");
      expect(pageErrors).toEqual([]);
    });
  });

  test("Java on 1366x768 (Laptop Desktop): type, run & verify side-by-side usable editor and console", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

    const editor = page.locator(".cm-editor").first();
    await assertUsableBox(page, editor, {
      minHeight: 220,
      minWidth: 360,
      label: "Java editor (1366x768)",
    });

    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    await assertUsableBox(page, inspector, {
      minHeight: 220,
      minWidth: 260,
      label: "Java inspector pane (1366x768)",
    });

    const editorContent = editor.locator(".cm-content");
    await editorContent.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    const marker = "// e2e-java-desktop";
    await page.keyboard.type(marker, { delay: 0 });
    await expect(editorContent).toContainText(marker);

    const runBtn = page
      .locator('[aria-label="Java-Steuerung"]')
      .getByRole("button", { name: "Ausführen" });
    await runBtn.click();
    await expect(inspector).toContainText(/ms|Ausführung|Hallo|Erfolgreich/i, { timeout: 10_000 });

    await assertNoHorizontalOverflow(page, "Java on 1366x768");
    expect(pageErrors).toEqual([]);
  });

  test("Web on 1366x768 (Laptop Desktop): CSS, JS click & console bridge work with zero CSP/blob:null/unload errors", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    const consoleIssues: string[] = [];
    page.on("console", (msg) => {
      const text = msg.text();
      if (
        /Content Security Policy|blob:null|Permissions policy violation.*unload/i.test(text)
      ) {
        consoleIssues.push(`[${msg.type()}] ${text}`);
      }
    });

    await page.setViewportSize({
      width: VIEWPORTS.laptop.width,
      height: VIEWPORTS.laptop.height,
    });

    await page.goto("/app/werkstatt/web", { waitUntil: "domcontentloaded" });
    await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();
    await expect(page.getByText("Sandbox bereit")).toBeVisible({ timeout: 10_000 });

    const innerPreview = page
      .frameLocator('iframe[title^="Web-Vorschau"]')
      .frameLocator('iframe[title="Vorschau"]');

    // 1. CSS really applies (.card has 16px border-radius and white background)
    const card = innerPreview.locator(".card");
    await expect(card).toBeVisible({ timeout: 10_000 });
    const cardStyles = await card.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { borderRadius: cs.borderRadius, backgroundColor: cs.backgroundColor };
    });
    expect(cardStyles.borderRadius).toBe("16px");
    expect(cardStyles.backgroundColor).toBe("rgb(255, 255, 255)");

    // 2. JS really executes after „Ausführen“ (clicking #toggle-btn toggles .accent and updates #status)
    const runBtn = page.getByRole("button", { name: "Ausführen", exact: true }).first();
    await expect(page.getByText("JavaScript startet erst mit „Ausführen“")).toBeVisible();
    await runBtn.click();
    await expect(page.getByText("JavaScript startet erst mit „Ausführen“")).toHaveCount(0);
    await innerPreview.locator("#toggle-btn").click();
    await expect(card).toHaveClass(/\baccent\b/);
    await expect(innerPreview.locator("#status")).toContainText("Farbwechsel: 1× geklickt");

    // 3. Console bridge receives student console.log output
    await page.getByRole("tab", { name: "app.js" }).click();
    const editorContent = page.locator(".cm-editor .cm-content").first();
    await editorContent.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText('console.log("E2E_WEB_LOG_OK");');
    await runBtn.click();

    const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
    await inspector.getByRole("tab", { name: /Konsole/i }).click();
    await expect(inspector).toContainText("E2E_WEB_LOG_OK", { timeout: 10_000 });

    await assertNoHorizontalOverflow(page, "Web on 1366x768");
    expect(consoleIssues).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
