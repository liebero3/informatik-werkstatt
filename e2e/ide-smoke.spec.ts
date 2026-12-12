import { expect, test, type Page } from "@playwright/test";

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => {
    errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });
  return errors;
}

async function waitForLayoutSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

test.describe("Viewport matrix — zero horizontal document overflow", () => {
  const viewports = [
    { name: "iPhone (390x844)", width: 390, height: 844 },
    { name: "iPad (1024x768)", width: 1024, height: 768 },
    { name: "Desktop (1440x900)", width: 1440, height: 900 },
  ] as const;

  for (const vp of viewports) {
    test(`/app (Home Start Page) loads cleanly without horizontal overflow on ${vp.name}`, async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({ width: vp.width, height: vp.height });

      await page.goto("/app", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
      await expect(page.locator('section[aria-label="Freie Werkstätten"]')).toBeVisible();
      await waitForLayoutSettle(page);

      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));

      expect(
        metrics.scrollWidth,
        `Document scrollWidth (${metrics.scrollWidth}px) must not exceed innerWidth (${metrics.innerWidth}px) on ${vp.name}`,
      ).toBeLessThanOrEqual(metrics.innerWidth);
      expect(pageErrors).toEqual([]);
    });

    test(`/app/werkstatt/java loads cleanly without horizontal overflow on ${vp.name}`, async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      await page.setViewportSize({ width: vp.width, height: vp.height });

      await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
      await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();
      await expect(page.locator(".cm-editor").first()).toBeVisible();
      await waitForLayoutSettle(page);

      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));

      expect(
        metrics.scrollWidth,
        `Document scrollWidth (${metrics.scrollWidth}px) must not exceed innerWidth (${metrics.innerWidth}px) on ${vp.name}`,
      ).toBeLessThanOrEqual(metrics.innerWidth);
      expect(pageErrors).toEqual([]);
    });
  }
});

test.describe("IDE core regressions, URL router & teacher cockpit smoke", () => {
  test("rapid typing in Java CodeMirror editor stays responsive (#40)", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/app/werkstatt/java", { waitUntil: "domcontentloaded" });
    const editorContent = page.locator(".cm-editor .cm-content").first();
    await expect(editorContent).toBeVisible();

    await editorContent.click();
    await page.keyboard.press("Enter");
    const snippet = "int z = 7;";
    await page.keyboard.type(snippet, { delay: 0 });

    await expect(editorContent).toContainText(snippet);
    expect(pageErrors).toEqual([]);
  });

  test("Home Start Page -> Web-Werkstatt sandbox handshake (#44) and Back/Forward URL routing (#71)", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/app", { waitUntil: "domcontentloaded" });
    const workshopsSection = page.locator('section[aria-label="Freie Werkstätten"]');
    await expect(workshopsSection).toBeVisible();

    await workshopsSection.getByRole("button", { name: "Web", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/werkstatt\/web$/);
    await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

    const previewFrame = page.locator('iframe[title="Web-Vorschau (Zone-4 Sandbox)"]');
    await expect(previewFrame).toBeVisible();
    await expect(page.getByText("Sandbox bereit")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Verbinde…")).toHaveCount(0);

    // Browser Back returns cleanly to Home Start Page (/app)
    await page.goBack();
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
    await expect(workshopsSection).toBeVisible();

    // Browser Forward returns cleanly to /app/werkstatt/web
    await page.goForward();
    await expect(page).toHaveURL(/\/app\/werkstatt\/web$/);
    await expect(page.locator('header[aria-label="Werkzeugleiste"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("Teacher Cockpit Dev-Login renders seeded courses", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
    const devLoginBtn = page.getByRole("button", { name: /Dev-Login/i }).first();
    await expect(devLoginBtn).toBeVisible();
    await devLoginBtn.click();

    await expect(page.getByText(/Kl\. 6 — Informatik spielerisch/i).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText(/Q1\/Q2 — Java 21/i).first()).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
});
