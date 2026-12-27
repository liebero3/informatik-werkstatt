import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

const LOOP_HINT = "Angehalten: vermutlich Endlosschleife";
const RUN_HINT = "JavaScript startet erst mit „Ausführen“";

function innerPreview(page: Page) {
  return page
    .frameLocator('iframe[title^="Web-Vorschau"]')
    .frameLocator('iframe[title="Vorschau"]');
}

async function openWebWorkshop(page: Page, url = "/app/werkstatt/web"): Promise<void> {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Sandbox bereit")).toBeVisible();
  await expect(innerPreview(page).locator("#toggle-btn")).toBeVisible();
}

async function replaceFile(page: Page, file: string, content: string): Promise<void> {
  await page.getByRole("tab", { name: file }).click();
  await page.getByRole("textbox", { name: `Quelltext von ${file}` }).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(content);
}

function inspector(page: Page) {
  return page.locator('section[aria-label="Bühne und Inspektor"]');
}

const FREE_WORKSHOP = "/app/werkstatt/web";
const PROJECT_HTML =
  '<!doctype html><html><head></head><body><h1>Seite</h1><script src="app.js"></script></body></html>';

/** Creates web projects that differ only in app.js and returns their routes. */
async function createProjects(page: Page, scripts: readonly string[]): Promise<string[]> {
  const loginResponse = page.waitForResponse(/\/api\/v2\/auth\/dev-login$/);
  await page.getByRole("button", { name: "Dev: Schüler" }).click();
  const { accessToken } = (await (await loginResponse).json()) as { accessToken: string };
  const routes: string[] = [];
  for (const script of scripts) {
    const project = {
      schema: "oide.web.v1",
      entryHtml: "index.html",
      files: [
        { path: "index.html", mimeType: "text/html", content: PROJECT_HTML },
        { path: "style.css", mimeType: "text/css", content: "" },
        { path: "app.js", mimeType: "text/javascript", content: script },
      ],
    };
    const res = await page.request.post("/api/v2/workspaces", {
      headers: { authorization: `Bearer ${accessToken}` },
      data: {
        title: "Web-Projekt",
        moduleKind: "web",
        files: [{ path: "project.web.json", content: JSON.stringify(project) }],
      },
    });
    expect(res.ok()).toBe(true);
    routes.push(`/app/workspace/${((await res.json()) as { id: string }).id}`);
  }
  return routes;
}

/**
 * Presses buttons, replaces the text of the open file (steps starting with "type:") and opens
 * projects (steps starting with "/") the way the browser's back button does. The web view stays
 * mounted on the way from a project to the free workshop; between projects it is replaced. Works inside the page because Playwright's own input would wait for a sandbox
 * that an endless loop is blocking.
 */
async function act(page: Page, ...steps: readonly string[]): Promise<void> {
  await page.evaluate(async (list) => {
    for (const step of list) {
      if (step.startsWith("/")) {
        history.pushState(null, "", step);
        dispatchEvent(new PopStateEvent("popstate"));
      } else if (step.startsWith("type:")) {
        document.querySelector<HTMLElement>('[aria-label^="Quelltext von"]')!.focus();
        document.execCommand("selectAll");
        document.execCommand("insertText", false, step.slice("type:".length));
      } else if (step === "preset") {
        const select = document.querySelector<HTMLSelectElement>(
          'select[aria-label="Web-Vorlage auswählen"]',
        )!;
        select.selectedIndex = 1;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        [...document.querySelectorAll("button")]
          .find((button) => button.textContent!.trim() === step)!
          .click();
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }, steps);
}

/** The headless shell shares one process between IDE and sandbox, unlike desktop Chromium. */
async function launchIsolatedChromium(): Promise<Browser> {
  const executablePath = process.env["OIDE_CHROMIUM_EXECUTABLE_PATH"];
  return chromium.launch({
    args: ["--site-per-process", "--enable-features=IsolateSandboxedIframes"],
    ...(executablePath ? { executablePath } : {}),
  });
}

function runButton(page: Page) {
  return page.getByRole("button", { name: "Ausführen", exact: true }).first();
}

test("Web: typing a while loop never starts JavaScript; HTML and CSS stay live", async ({
  page,
}) => {
  const pageErrors = trackPageErrors(page);
  await openWebWorkshop(page);

  // The editor closes the brace, so `while (i < 5) {}` exists while the body is still missing.
  await replaceFile(page, "app.js", "let i = 0;\n");
  await page.keyboard.type("while (i < 5) {");
  await page.waitForTimeout(600);
  await page.keyboard.type(" i++; ");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type('\ndocument.body.append("Schleife fertig: " + i);');

  // The same holds for scripts and event handler attributes inside the HTML file.
  await replaceFile(
    page,
    "index.html",
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><script>while (true) {}</script><h1>Neue Seite</h1><img src="data:," onerror="while (true) {}"></body></html>',
  );
  await expect(innerPreview(page).getByRole("heading", { name: "Neue Seite" })).toBeVisible();
  await replaceFile(page, "style.css", "h1 { color: rgb(1, 2, 3); }");
  await expect(innerPreview(page).locator("h1")).toHaveCSS("color", "rgb(1, 2, 3)");

  await replaceFile(
    page,
    "index.html",
    '<!doctype html><html><head></head><body><h1>Fertig</h1><script src="app.js"></script></body></html>',
  );
  await expect(innerPreview(page).getByRole("heading", { name: "Fertig" })).toBeVisible();
  await expect(innerPreview(page).locator("body")).not.toContainText("Schleife fertig");
  await runButton(page).click();
  await expect(innerPreview(page).locator("body")).toContainText("Schleife fertig: 5");
  expect(pageErrors).toEqual([]);
});

test("Web: forms fire submit; alert, prompt and confirm are explained in the console", async ({
  page,
}) => {
  await openWebWorkshop(page);
  await replaceFile(
    page,
    "index.html",
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><form><input name="n" aria-label="Name"><button>Senden</button></form><p id="out">Hi</p><script src="app.js"></script></body></html>',
  );
  await replaceFile(
    page,
    "app.js",
    `document.querySelector("form").addEventListener("submit", (e) => {
  e.preventDefault();
  document.querySelector("#out").textContent = "Hallo " + document.querySelector("input").value;
});
alert("Moin");
console.log("Werte: " + prompt("Name?") + " " + confirm("Sicher?"));`,
  );
  await runButton(page).click();

  const preview = innerPreview(page);
  await preview.getByLabel("Name").fill("Ada");
  await preview.getByRole("button", { name: "Senden" }).click();
  await expect(preview.locator("#out")).toHaveText("Hallo Ada");

  const output = inspector(page);
  await output.getByRole("tab", { name: /Konsole/i }).click();
  await expect(output).toContainText('alert("Moin") öffnet in der Vorschau kein Fenster');
  await expect(output).toContainText('prompt("Name?") öffnet in der Vorschau kein Fenster');
  await expect(output).toContainText('confirm("Sicher?") öffnet in der Vorschau kein Fenster');
  await expect(output).toContainText("Werte: null false");

  // Refreshing only the CSS keeps the output of the last run.
  await replaceFile(page, "style.css", "p { color: rgb(1, 2, 3); }");
  await output.getByRole("tab", { name: "Vorschau" }).click();
  await expect(preview.locator("#out")).toHaveCSS("color", "rgb(1, 2, 3)");
  await expect(preview.locator("#out")).toHaveText("Hi");
  await output.getByRole("tab", { name: /Konsole/i }).click();
  await expect(output).toContainText("Werte: null false");
});

test("Web: an endless loop is stopped and „Ausführen“ works again", async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "chromium", "needs a sandbox process of its own");
  test.setTimeout(60_000);
  const browser = await launchIsolatedChromium();
  try {
    const page = await browser.newPage();
    await openWebWorkshop(page, `${baseURL}/app/werkstatt/web`);

    // 1. The heartbeat notices the loop, stops it and shows the page without JavaScript.
    await replaceFile(page, "app.js", "while (true) {}");
    await runButton(page).click();
    await expect(page.getByText(LOOP_HINT)).toBeVisible();
    await expect(page.getByText("Sandbox bereit")).toBeVisible();
    await expect(innerPreview(page).locator("#toggle-btn")).toBeVisible();
    await inspector(page).getByRole("tab", { name: /Konsole/i }).click();
    await expect(inspector(page)).toContainText("Vermutlich läuft eine Endlosschleife");

    // 2. Start the loop again and run the corrected program right away: it must start no matter
    // whether the loop still blocks the sandbox or has already been stopped.
    await runButton(page).click();
    await replaceFile(page, "app.js", 'document.body.append("Repariert");');
    await runButton(page).click();
    await expect(innerPreview(page).locator("body")).toContainText("Repariert");
    await expect(page.getByText(LOOP_HINT)).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test("Web: opening another project or template ends the running page", async ({ page }) => {
  await openWebWorkshop(page);
  const alpha = 'setInterval(() => console.log("AUSGABE ALPHA"), 20); document.body.append("ALPHA LÄUFT");';
  const beta = 'document.body.append("BETA LÄUFT");';
  const [alphaRoute, betaRoute, twinRoute] = await createProjects(page, [alpha, beta, alpha]);
  const body = innerPreview(page).locator("body");
  const showTab = (name: string) => inspector(page).getByRole("tab", { name }).click();

  await act(page, alphaRoute!);
  await expect(body).toHaveText("Seite");
  await runButton(page).click();
  await expect(body).toContainText("ALPHA LÄUFT");
  await showTab("Konsole");
  await expect(inspector(page)).toContainText("AUSGABE ALPHA");

  // HTML and CSS are equal, so only the change of project can replace the page.
  await act(page, betaRoute!);
  await expect(body).toHaveText("Seite");
  await page.getByRole("tab", { name: "app.js" }).click();
  await expect(page.getByRole("textbox", { name: "Quelltext von app.js" })).toContainText("BETA");
  await page.waitForTimeout(600);
  await expect(inspector(page)).not.toContainText("AUSGABE ALPHA");
  await showTab("Vorschau");
  await expect(page.getByText(RUN_HINT)).toBeVisible();
  await runButton(page).click();
  await expect(body).toContainText("BETA LÄUFT");

  // The same holds for a project with exactly the same files.
  await act(page, alphaRoute!);
  await expect(body).toHaveText("Seite");
  await runButton(page).click();
  await expect(body).toContainText("ALPHA LÄUFT");
  await act(page, twinRoute!);
  await expect(body).toHaveText("Seite");
  await expect(page.getByText(RUN_HINT)).toBeVisible();

  // And for the free workshop with these files, although the web view stays mounted.
  await act(page, FREE_WORKSHOP);
  await replaceFile(page, "index.html", PROJECT_HTML);
  await replaceFile(page, "style.css", "");
  await page.keyboard.press("Delete");
  await replaceFile(page, "app.js", alpha);
  await act(page, alphaRoute!);
  await expect(body).toHaveText("Seite");
  await runButton(page).click();
  await expect(body).toContainText("ALPHA LÄUFT");
  await act(page, FREE_WORKSHOP);
  await expect(body).toHaveText("Seite");
  await expect(page.getByText(RUN_HINT)).toBeVisible();

  // The same holds for loading a template.
  await act(page, alphaRoute!);
  await expect(body).toHaveText("Seite");
  await runButton(page).click();
  await showTab("Konsole");
  await expect(inspector(page)).toContainText("AUSGABE ALPHA");
  await act(page, "preset", "Vorlage laden");
  await expect(body).not.toContainText("ALPHA LÄUFT");
  await page.waitForTimeout(600);
  await expect(inspector(page)).not.toContainText("AUSGABE ALPHA");
});

test("Web: the hint also covers JavaScript in event handler attributes", async ({ page }) => {
  await openWebWorkshop(page);
  await page.getByRole("tab", { name: "app.js" }).click();
  await page.getByRole("button", { name: "app.js löschen" }).click();
  await page.getByRole("button", { name: "Datei löschen", exact: true }).click();
  await replaceFile(page, "index.html", "<p>Ein Text mit one = 1</p>");
  await expect(innerPreview(page).getByText("Ein Text")).toBeVisible();
  await expect(page.getByText(RUN_HINT)).toHaveCount(0);
  await replaceFile(page, "index.html", '<a href="javascript:void 0">Link</a>');
  await expect(page.getByText(RUN_HINT)).toBeVisible();
  await replaceFile(
    page,
    "index.html",
    `<button onclick="this.textContent = 'Geklickt'">Klick</button>`,
  );
  await expect(page.getByText(RUN_HINT)).toBeVisible();
  await runButton(page).click();
  await expect(page.getByText(RUN_HINT)).toHaveCount(0);
  await innerPreview(page).getByRole("button", { name: "Klick" }).click();
  await expect(innerPreview(page).getByRole("button", { name: "Geklickt" })).toBeVisible();

  // Without any JavaScript left there is no hint, so the old script must not keep running.
  const body = innerPreview(page).locator("body");
  await replaceFile(page, "index.html", '<p>Seite</p><script>document.body.append("Läuft")</script>');
  await expect(body).toHaveText("Seite");
  await runButton(page).click();
  await expect(body).toHaveText("SeiteLäuft");
  await replaceFile(page, "index.html", "<p>Seite</p>");
  await expect(body).toHaveText("Seite");
  await expect(page.getByText(RUN_HINT)).toHaveCount(0);
});

test("Web: a restart only starts the version „Ausführen“ was clicked for", async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "chromium", "needs a sandbox process of its own");
  test.setTimeout(60_000);
  const browser = await launchIsolatedChromium();
  try {
    const page = await browser.newPage();
    await openWebWorkshop(page, `${baseURL}/app/werkstatt/web`);
    const body = innerPreview(page).locator("body");

    // 1. Edits after a second click neither hide the endless loop nor get started themselves.
    await replaceFile(page, "app.js", "while (true) {}");
    await act(page, "Ausführen", "Ausführen", 'type:document.body.append("Angeklickt");');
    await expect(page.getByText(LOOP_HINT)).toBeVisible();

    // 2. While the preview restarts, „Ausführen“ is remembered for exactly this version.
    await act(page, "Ausführen", 'type:document.body.append("Nur getippt");');
    await expect(body).toContainText("Angeklickt");
    await expect(page.getByText(RUN_HINT)).toBeVisible();
    await page.waitForTimeout(600);
    await expect(body).not.toContainText("Nur getippt");

    // 3. A version replaced by newer HTML before the restart is not started any more.
    await replaceFile(page, "app.js", "while (true) {}");
    await act(
      page,
      "Ausführen",
      'type:console.log("Zwischenfassung");',
      "Ausführen",
      "index.html",
      'type:<h1>Neue Seite</h1><script src="app.js"></script>',
    );
    await expect(innerPreview(page).getByRole("heading", { name: "Neue Seite" })).toBeVisible();
    await expect(page.getByText(RUN_HINT)).toBeVisible();
    await inspector(page).getByRole("tab", { name: /Konsole/i }).click();
    await expect(inspector(page)).not.toContainText("Zwischenfassung");
  } finally {
    await browser.close();
  }
});

test("Web: an endless loop is not blamed on the project or template opened next", async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "chromium", "needs a sandbox process of its own");
  test.setTimeout(90_000);
  const browser = await launchIsolatedChromium();
  try {
    const page = await browser.newPage({ baseURL: baseURL! });
    await openWebWorkshop(page);
    const [loopRoute, betaRoute] = await createProjects(page, [
      "while (true) {}",
      'document.body.append("BETA LÄUFT");',
    ]);
    const body = innerPreview(page).locator("body");
    // Records for every restart of the preview whether it was reported as an endless loop.
    const restarts = await page.evaluateHandle(
      ([restarting, loopHint]) => {
        const reported: boolean[] = [];
        let wasRestarting = false;
        new MutationObserver(() => {
          const text = document.body.textContent!;
          const isRestarting = text.includes(restarting!);
          if (isRestarting && !wasRestarting) {
            reported.push(text.includes(loopHint!));
          }
          wasRestarting = isRestarting;
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
        return reported;
      },
      ["Vorschau startet neu…", LOOP_HINT],
    );

    // 1. A run that is still pending must not start the JavaScript of the next project, whose
    // preview works at once because it gets a new iframe.
    await act(page, loopRoute!);
    await expect(body).toHaveText("Seite");
    await act(page, "Ausführen", "Ausführen", betaRoute!);
    await expect(page.getByText("Sandbox bereit")).toBeVisible();
    await expect(body).toHaveText("Seite");
    await page.waitForTimeout(600);
    await expect(body).toHaveText("Seite");
    expect(await restarts.jsonValue()).toEqual([]);

    // The free workshop keeps the blocked iframe, so its preview has to be restarted.
    await act(page, loopRoute!);
    await expect(body).toHaveText("Seite");
    await act(page, "Ausführen", "Ausführen", FREE_WORKSHOP);
    await expect.poll(() => restarts.jsonValue(), { timeout: 15_000 }).toEqual([false]);
    await expect(page.getByText("Sandbox bereit")).toBeVisible();
    await expect(innerPreview(page).locator("#toggle-btn")).toBeVisible();
    await expect(page.getByText(RUN_HINT)).toBeVisible();

    // 2. The same holds for a template loaded while the loop is blocking.
    await act(page, loopRoute!);
    await expect(body).toHaveText("Seite");
    await act(page, "Ausführen", "preset", "Vorlage laden");
    await expect.poll(() => restarts.jsonValue(), { timeout: 15_000 }).toEqual([false, false]);
    await expect(page.getByText("Sandbox bereit")).toBeVisible();
    await expect(page.getByText(LOOP_HINT)).toHaveCount(0);

    // 3. Clicking twice on „Ausführen“ still reports the loop at the first stop.
    await replaceFile(page, "app.js", "while (true) {}");
    await act(page, "Ausführen", "Ausführen");
    await expect.poll(() => restarts.jsonValue(), { timeout: 15_000 }).toEqual([false, false, true]);
    await expect(page.getByText(LOOP_HINT)).toBeVisible();
  } finally {
    await browser.close();
  }
});
