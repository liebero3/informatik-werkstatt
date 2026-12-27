import { expect, test, type FrameLocator, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

const EDITOR_LABEL = "Eingebetteter Code-Editor";
const JAVA_TASK = "public class Main { /* Grüße: Meine Aufgabe */ }";
const TURTLE_TASK = "from turtle import *\nforward(100)";

/** Serves a synthetic learning page that embeds the workshop via `<oide-embed>`. */
async function openHostPage(
  page: Page,
  options: { readonly head?: string; readonly body: string },
): Promise<FrameLocator> {
  await page.route("**/lernseite.html", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html lang="de"><head>${options.head ?? ""}</head><body>${options.body}</body></html>`,
    }),
  );
  await page.goto("/lernseite.html");
  return page.frameLocator("oide-embed iframe");
}

const DEFER_LOADER = '<script src="/loader.js" defer></script>';
const SYNC_LOADER = '<script src="/loader.js"></script>';

test.describe("<oide-embed> on a learning page", () => {
  for (const lazy of ["true", "false"]) {
    test(`keeps the task code when the loader runs synchronously in <head> (lazy=${lazy})`, async ({
      page,
    }) => {
      const pageErrors = trackPageErrors(page);
      const frame = await openHostPage(page, {
        head: SYNC_LOADER,
        body: `<oide-embed module="java" lazy="${lazy}"><pre><code>${JAVA_TASK}</code></pre></oide-embed>`,
      });
      await expect(frame.getByLabel(EDITOR_LABEL)).toHaveValue(JAVA_TASK);
      await expect(page.locator("oide-embed iframe")).toHaveCount(1);
      await expect(page.locator("oide-embed iframe")).toHaveAttribute("src", /#s=v1\./);
      expect(pageErrors).toEqual([]);
    });
  }

  test("shows the requested stage demo", async ({ page }) => {
    const frame = await openHostPage(page, {
      head: DEFER_LOADER,
      body: '<oide-embed module="stage" demo="grid" height="600"></oide-embed>',
    });
    await expect(page.locator("oide-embed iframe")).toHaveAttribute(
      "src",
      /\/e\/stage\?.*demo=grid/,
    );
    await expect(frame.getByLabel("Eingebettete Grafik-Bühne").first()).toBeVisible();
    await expect(frame.getByLabel("Bühnen-Demo auswählen")).toHaveValue("grid-maze");
    await expect(frame.getByLabel(EDITOR_LABEL)).toHaveCount(0);
  });

  for (const [name, attrs, notice] of [
    ["without demo", 'module="stage"', "eigenen Code nicht ausführen"],
    ["with demo", 'module="stage" demo="grid"', "eigenen Code nicht ausführen"],
    ["with template", 'module="stage" template="diff9-python/turtle-bluete"', "turtle-bluete"],
  ] as const) {
    test(`keeps the page code of a stage embed instead of playing a demo (${name})`, async ({
      page,
    }) => {
      const frame = await openHostPage(page, {
        head: DEFER_LOADER,
        body: `<oide-embed ${attrs}><pre><code>${TURTLE_TASK}</code></pre></oide-embed>`,
      });
      await expect(frame.getByLabel(EDITOR_LABEL)).toHaveValue(TURTLE_TASK);
      await expect(frame.getByRole("note")).toContainText(notice);
      await expect(frame.getByRole("link", { name: /Werkbank öffnen/ })).toHaveCount(1);
      await expect(frame.getByLabel("Eingebettete Grafik-Bühne")).toHaveCount(0);
    });
  }

  test("keeps notice, link and code visible in a low embed on a narrow phone", async ({ browser }) => {
    // Touch devices get 44 px buttons, so a narrow desktop window would not show the problem.
    const context = await browser.newContext({
      viewport: { width: 320, height: 568 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    const template = 'module="python" template="diff9-python/turtle-bluete"';
    const withCode = await openHostPage(page, {
      head: DEFER_LOADER,
      body: `<oide-embed ${template} height="320"><pre><code>${TURTLE_TASK}</code></pre></oide-embed>`,
    });
    await expect(withCode.getByRole("link", { name: /Werkbank öffnen/ })).toBeInViewport({ ratio: 1 });
    const editor = withCode.getByLabel(EDITOR_LABEL);
    await expect(editor).toBeInViewport({ ratio: 1 });
    // At least two lines of code plus padding.
    expect((await editor.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(60);

    await page.unroute("**/lernseite.html");
    const withoutCode = await openHostPage(page, {
      head: DEFER_LOADER,
      body: `<oide-embed ${template} height="120"></oide-embed>`,
    });
    await expect(withoutCode.getByRole("note")).toBeInViewport({ ratio: 1 });
    await expect(withoutCode.getByRole("link", { name: /Werkbank öffnen/ })).toBeInViewport({ ratio: 1 });
    await context.close();
  });

  test("shows the fallback code and names the template that cannot be loaded", async ({ page }) => {
    const frame = await openHostPage(page, {
      head: DEFER_LOADER,
      body: '<oide-embed module="python" template="diff9-python/turtle-bluete"><pre><code>print("Ersatz")</code></pre></oide-embed>',
    });
    await expect(frame.getByLabel(EDITOR_LABEL)).toHaveValue('print("Ersatz")');
    await expect(frame.getByRole("note")).toContainText("diff9-python/turtle-bluete");
    await expect(frame.getByRole("link", { name: /Werkbank öffnen/ })).toHaveCount(1);
  });

  for (const [name, attrs] of [
    ["template without code", 'module="python" template="diff9-python/turtle-bluete"'],
    ["stage template without code", 'module="stage" template="diff9-python/turtle-bluete"'],
    ["stage template with unknown demo", 'module="stage" demo="labyrinth" template="diff9-python/turtle-bluete"'],
    ["blocks module", 'module="blocks"'],
  ] as const) {
    test(`shows a clear message with a working link instead of placeholder code (${name})`, async ({
      page,
    }) => {
      const frame = await openHostPage(page, {
        head: DEFER_LOADER,
        body: `<oide-embed ${attrs}></oide-embed>`,
      });
      await expect(frame.getByRole("note")).toContainText("Einbettung");
      await expect(frame.getByLabel(EDITOR_LABEL)).toHaveCount(0);
      await expect(frame.getByText("Hallo Embed!")).toHaveCount(0);
      // The stage itself loads lazily; its frame label appears together with the notice.
      await expect(frame.getByText("Bühne", { exact: true })).toHaveCount(0);

      const popupPromise = page.waitForEvent("popup");
      await frame.getByRole("link", { name: /Werkbank öffnen/ }).click();
      const popup = await popupPromise;
      await expect(popup).toHaveURL(attrs.includes("template") ? /\/app$/ : /\/app\/werkstatt\/blocks$/);
    });
  }
});
