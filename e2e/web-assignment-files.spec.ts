import { expect, test, type Page } from "@playwright/test";
import { installVirtualKeyboardMock, setVirtualKeyboardInset, trackPageErrors } from "./helpers.js";

const SHARED_COURSE_SLUG = "2026-27/q1-q2-informatik";
const PAGE =
  '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Steckbrief der Klasse</h1></body></html>';
const STYLE = "h1 { color: rgb(1, 2, 3); }";

type Headers = Readonly<Record<string, string>>;
interface StoredFile {
  readonly path: string;
  readonly content: string;
}

async function signIn(page: Page, role: "teacher" | "student"): Promise<Headers> {
  const res = await page.request.post("/api/v2/auth/dev-login", { data: { role, mode: "bearer" } });
  return { authorization: `Bearer ${((await res.json()) as { accessToken: string }).accessToken}` };
}

/** Opens a new web assignment with these starter files as a learner. */
async function openAssignment(
  page: Page,
  starterFiles: readonly (StoredFile & { readonly mode?: "readonly" })[],
): Promise<void> {
  const headers = await signIn(page, "teacher");
  const courses = (await (await page.request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
  }[];
  const slug = `e2e/web-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(
    `/api/v2/courses/${courses.find((c) => c.slug === SHARED_COURSE_SLUG)!.id}/assignments`,
    { headers, data: { slug, title: "Steckbrief", moduleKind: "web", starterFiles } },
  );
  expect(created.status()).toBe(201);
  await page.goto(
    `/app/kurs/${encodeURIComponent(SHARED_COURSE_SLUG)}/${encodeURIComponent(slug)}`,
  );
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
}

/** Opens a workspace that already holds these files; returns how to read what is stored. */
async function openWorkspace(page: Page, files: readonly StoredFile[]) {
  const headers = await signIn(page, "student");
  const res = await page.request.post("/api/v2/workspaces", {
    headers,
    data: { title: "Web-Projekt", moduleKind: "web", files },
  });
  expect(res.ok()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  await page.goto(`/app/workspace/${id}`);
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  return async (): Promise<Record<string, string>> => {
    const detail = (await (await page.request.get(`/api/v2/workspaces/${id}`, { headers })).json()) as {
      files: StoredFile[];
    };
    return Object.fromEntries(detail.files.map((f) => [f.path, f.content]));
  };
}

function tabs(page: Page) {
  return page.getByRole("tablist", { name: "Projektdateien" }).getByRole("tab");
}

function editor(page: Page, path: string) {
  return page.getByRole("textbox", { name: `Quelltext von ${path}` });
}

/**
 * Replaces the text of the open file by keyboard. `fill()` selects without a key press, and an
 * editor that has just been opened can drop that selection and keep the old text.
 */
async function replaceText(page: Page, path: string, text: string): Promise<void> {
  await editor(page, path).press("ControlOrMeta+a");
  await page.keyboard.insertText(text);
}

function heading(page: Page) {
  return page
    .frameLocator('iframe[title^="Web-Vorschau"]')
    .frameLocator('iframe[title="Vorschau"]')
    .locator("h1");
}

function storedProject(files: readonly StoredFile[]): string {
  return JSON.stringify({ schema: "oide.web.v1", entryHtml: "index.html", files });
}

test("Web assignment: learners get the files of the teacher and save each one", async ({ page }) => {
  const pageErrors = trackPageErrors(page);
  await openAssignment(page, [
    { path: "index.html", content: PAGE },
    { path: "style.css", content: STYLE },
  ]);
  await expect(tabs(page)).toHaveText(["index.html", "style.css"]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(heading(page)).toHaveText("Steckbrief der Klasse");
  await expect(heading(page)).toHaveCSS("color", "rgb(1, 2, 3)");

  await tabs(page).filter({ hasText: "style.css" }).click();
  const saved = page.waitForResponse((res) => res.request().method() === "PUT");
  await replaceText(page, "style.css", "h1 { color: rgb(4, 5, 6); }");
  await expect(heading(page)).toHaveCSS("color", "rgb(4, 5, 6)");
  expect((await saved).status()).toBe(200);

  // Adding, deleting and restoring a file.
  await page.getByLabel("Neuer Dateiname").fill("app.js");
  await page.getByRole("button", { name: "+ Datei" }).click();
  await replaceText(page, "app.js", 'document.querySelector("h1").textContent = "Skript läuft";');
  await page.getByRole("button", { name: "app.js löschen" }).click();
  // The question names the file, so opening another one does not change the answer.
  await tabs(page).filter({ hasText: "style.css" }).click();
  await page.getByRole("button", { name: "Datei löschen", exact: true }).last().click();
  await expect(tabs(page)).toHaveText(["index.html", "style.css"]);
  await page.getByRole("button", { name: "Rückgängig", exact: true }).click();
  await expect(editor(page, "app.js")).toContainText("Skript läuft");
  await tabs(page).filter({ hasText: "index.html" }).click();
  await replaceText(page, "index.html", PAGE.replace("</body>", '<script src="app.js"></script></body>'));
  await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
  await expect(heading(page)).toHaveText("Skript läuft");

  // Another tab shows the same project and leaves the running page alone.
  await tabs(page).filter({ hasText: "style.css" }).click();
  await expect(editor(page, "style.css")).toContainText("rgb(4, 5, 6)");
  // Each file still has its own undo steps.
  await editor(page, "style.css").press("ControlOrMeta+z");
  await expect(editor(page, "style.css")).toHaveText(STYLE);
  await editor(page, "style.css").press("ControlOrMeta+Shift+Z");
  await expect(editor(page, "style.css")).toContainText("rgb(4, 5, 6)");
  await page.waitForTimeout(600);
  await expect(heading(page)).toHaveText("Skript läuft");
  await expect(
    page.getByRole("contentinfo", { name: "Statusleiste" }).getByText("Gespeichert"),
  ).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  await expect(tabs(page)).toHaveText(["index.html", "style.css", "app.js"]);
  await expect(editor(page, "index.html")).toContainText("Steckbrief der Klasse");
  await expect(heading(page)).toHaveCSS("color", "rgb(4, 5, 6)");
  expect(pageErrors).toEqual([]);
});

test("Web assignment: a read-only starter file is shown and stays as it is", async ({ page }) => {
  await openAssignment(page, [{ path: "vorlage.html", content: PAGE, mode: "readonly" }]);
  await expect(tabs(page)).toHaveText(["index.html", "vorlage.html"]);
  await expect(tabs(page).nth(1).getByRole("img", { name: "schreibgeschützt" })).toBeVisible();
  await tabs(page).nth(1).click();
  await expect(page.getByRole("note", { name: "Schreibgeschützte Datei" })).toBeVisible();
  await expect(editor(page, "vorlage.html")).toHaveText(PAGE);
  await expect(editor(page, "vorlage.html")).toHaveAttribute("aria-readonly", "true");
  await expect(page.getByRole("button", { name: "vorlage.html löschen" })).toHaveCount(0);
  await page.getByRole("button", { name: "Zu meiner Datei" }).click();
  await expect(editor(page, "index.html")).toBeVisible();
});

function pageWith(title: string): string {
  return `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>${title}</h1></body></html>`;
}

test("Web assignment: the preview shows the learner's page, not the read-only example", async ({ page }) => {
  await openAssignment(page, [
    { path: "style.css", content: STYLE },
    { path: "beispiel.html", content: pageWith("Beispiel"), mode: "readonly" },
    { path: "seite.html", content: pageWith("Meine Seite") },
  ]);
  await expect(editor(page, "seite.html")).toBeVisible();
  await expect(heading(page)).toHaveText("Meine Seite");
  await replaceText(page, "seite.html", pageWith("Neu"));
  await expect(heading(page)).toHaveText("Neu");
  await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
  await expect(heading(page)).toHaveText("Neu");

  await tabs(page).filter({ hasText: "beispiel.html" }).click();
  await expect(heading(page)).toHaveText("Beispiel");
});

test("Web assignment: the preview follows the opened page", async ({ page }) => {
  await openAssignment(page, [
    { path: "aufgabe1.html", content: pageWith("Eins") },
    { path: "aufgabe2.html", content: pageWith("Zwei") },
    { path: "style.css", content: STYLE },
  ]);
  await expect(heading(page)).toHaveText("Eins");
  await expect(page.getByRole("button", { name: "aufgabe1.html löschen" })).toHaveCount(0);

  await tabs(page).filter({ hasText: "aufgabe2.html" }).click();
  await expect(heading(page)).toHaveText("Zwei");
  await expect(page.getByRole("button", { name: "aufgabe2.html löschen" })).toBeVisible();
  await replaceText(page, "aufgabe2.html", pageWith("Zweite Seite"));
  await expect(heading(page)).toHaveText("Zweite Seite");

  // The style sheet belongs to the page that was open before.
  await tabs(page).filter({ hasText: "style.css" }).click();
  await replaceText(page, "style.css", "h1 { color: rgb(4, 5, 6); }");
  await expect(heading(page)).toHaveCSS("color", "rgb(4, 5, 6)");
  await expect(heading(page)).toHaveText("Zweite Seite");
  await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
  await expect(heading(page)).toHaveText("Zweite Seite");

  // Without a connection the file stays, and the message goes with the next tab.
  await tabs(page).filter({ hasText: "aufgabe2.html" }).click();
  await page.route("**/api/v2/workspaces/*/files/*", (route) =>
    route.request().method() === "DELETE" ? route.abort() : route.continue(),
  );
  await page.getByRole("button", { name: "aufgabe2.html löschen" }).click();
  await page.getByRole("button", { name: "Datei löschen", exact: true }).last().click();
  await expect(page.getByRole("alert")).toContainText("Der Server ist gerade nicht erreichbar");
  await expect(tabs(page)).toHaveText(["aufgabe1.html", "aufgabe2.html", "style.css"]);
  await tabs(page).filter({ hasText: "aufgabe1.html" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(heading(page)).toHaveText("Eins");
});

test("Web: deleting the shown page ends it and clears its console", async ({ page }) => {
  await openWorkspace(page, [
    { path: "aufgabe1.html", content: pageWith("Eins") },
    { path: "aufgabe2.html", content: `${pageWith("Zwei")}<script>console.log("AUSGABE ZWEI")</script>` },
  ]);
  const inspector = page.locator('section[aria-label="Bühne und Inspektor"]');
  await tabs(page).filter({ hasText: "aufgabe2.html" }).click();
  await expect(heading(page)).toHaveText("Zwei");
  await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
  await inspector.getByRole("tab", { name: "Konsole" }).click();
  await expect(inspector).toContainText("AUSGABE ZWEI");
  await page.getByRole("button", { name: "aufgabe2.html löschen" }).click();
  await page.getByRole("button", { name: "Datei löschen", exact: true }).last().click();
  await expect(tabs(page)).toHaveText(["aufgabe1.html"]);
  await expect(inspector).not.toContainText("AUSGABE ZWEI");
  await inspector.getByRole("tab", { name: "Vorschau" }).click();
  await expect(heading(page)).toHaveText("Eins");
});

for (const kind of ["separate files", "a stored project"] as const) {
  test(`Web: too large a paste changes nothing (${kind})`, async ({ page }) => {
    const files = [
      { path: "index.html", content: PAGE },
      { path: "app.js", content: "// MEINE APP" },
      { path: "extra.js", content: "// EXTRA" },
    ];
    const readStored = await openWorkspace(
      page,
      kind === "separate files" ? files : [{ path: "project.web.json", content: storedProject(files) }],
    );
    await editor(page, "index.html").press("ControlOrMeta+End");
    await page.keyboard.insertText("A".repeat(270_000));
    await expect(page.getByRole("alert")).toContainText("höchstens 256 KB");
    await expect(editor(page, "index.html")).toHaveText(PAGE);

    const saved = page.waitForResponse((res) => res.request().method() === "PUT");
    await page.keyboard.insertText("<!-- weiter -->");
    expect((await saved).status()).toBe(200);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(tabs(page)).toHaveText(["index.html", "app.js", "extra.js"]);
    const stored = await readStored();
    const contents =
      kind === "separate files"
        ? stored
        : Object.fromEntries(
            (JSON.parse(stored["project.web.json"]!) as { files: StoredFile[] }).files.map((f) => [
              f.path,
              f.content,
            ]),
          );
    expect(contents).toEqual({
      "index.html": `${PAGE}<!-- weiter -->`,
      "app.js": "// MEINE APP",
      "extra.js": "// EXTRA",
    });
  });
}

test("Web: a project stored in index.html stays readable next to the starter files", async ({ page }) => {
  const readStored = await openWorkspace(page, [
    { path: "style.css", content: STYLE },
    {
      path: "index.html",
      content: storedProject([
        { path: "index.html", content: PAGE },
        { path: "style.css", content: "h1 { color: rgb(7, 8, 9); }" },
      ]),
    },
  ]);
  await expect(tabs(page)).toHaveText(["index.html", "style.css", "Aufgabe: style.css"]);
  await expect(heading(page)).toHaveCSS("color", "rgb(7, 8, 9)");
  await tabs(page).nth(2).click();
  await expect(editor(page, "Aufgabe: style.css")).toHaveText(STYLE);
  await expect(editor(page, "Aufgabe: style.css")).toHaveAttribute("aria-readonly", "true");

  await tabs(page).nth(1).click();
  const saved = page.waitForResponse((res) => res.request().method() === "PUT");
  await replaceText(page, "style.css", "h1 { color: rgb(9, 9, 9); }");
  expect((await saved).status()).toBe(200);
  const stored = await readStored();
  expect(stored["style.css"]).toBe(STYLE);
  expect((JSON.parse(stored["index.html"]!) as { files: StoredFile[] }).files.map((f) => f.content)).toEqual([
    PAGE,
    "h1 { color: rgb(9, 9, 9); }",
  ]);
});

test("Web: replacing in the whole project changes and restores every separate file", async ({ page }) => {
  const files = [
    { path: "index.html", content: '<h1 class="titel">Hallo</h1>' },
    { path: "style.css", content: ".titel { color: rgb(1, 2, 3); }" },
  ];
  const readStored = await openWorkspace(page, files);
  await expect(editor(page, "index.html")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByLabel("Suchbegriff").fill("titel");
  await page.getByLabel("Ersetzen durch").fill("kopf");
  await page.getByRole("button", { name: "Alle ersetzen (2)" }).click();
  await expect.poll(readStored).toEqual({
    "index.html": '<h1 class="kopf">Hallo</h1>',
    "style.css": ".kopf { color: rgb(1, 2, 3); }",
  });
  await page.getByRole("dialog").getByRole("button", { name: "Rückgängig" }).click();
  await expect.poll(readStored).toEqual(Object.fromEntries(files.map((f) => [f.path, f.content])));
});

test("Web: undo, question and input of one project do not reach the next", async ({ page }) => {
  await openWorkspace(page, [
    { path: "index.html", content: PAGE },
    { path: "alt.js", content: "// ALT" },
    { path: "eigen.css", content: STYLE },
  ]);
  await tabs(page).filter({ hasText: "alt.js" }).click();
  await page.getByRole("button", { name: "alt.js löschen" }).click();
  await page.getByRole("button", { name: "Datei löschen", exact: true }).last().click();
  const undo = page.getByRole("button", { name: "Rückgängig", exact: true });
  await expect(undo).toBeVisible();
  await tabs(page).filter({ hasText: "eigen.css" }).click();
  await page.getByRole("button", { name: "eigen.css löschen" }).click();
  const confirm = page.getByRole("button", { name: "Datei löschen", exact: true });
  await expect(confirm.last()).toBeVisible();
  await page.getByLabel("Neuer Dateiname").fill("neu.css");

  await page.evaluate(() => {
    history.pushState(null, "", "/app/werkstatt/web");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(tabs(page)).toHaveText(["index.html", "style.css", "app.js"]);
  await expect(confirm).toHaveCount(0);
  await expect(undo).toHaveCount(0);
  await expect(page.getByLabel("Neuer Dateiname")).toHaveValue("");
});

test("Web: a new file whose name is the number of another file leaves the undo steps of that one alone", async ({
  page,
}) => {
  const opened = page.waitForResponse(/\/api\/v2\/workspaces\/\d+$/);
  await openWorkspace(page, [
    { path: "index.html", content: PAGE },
    { path: "style.css", content: STYLE },
  ]);
  const { files } = (await (await opened).json()) as { files: { id: string; path: string }[] };
  await tabs(page).filter({ hasText: "style.css" }).click();
  await replaceText(page, "style.css", "h1 {}");
  await expect(editor(page, "style.css")).toHaveText("h1 {}");
  await tabs(page).filter({ hasText: "index.html" }).click();

  const name = String(files.find((file) => file.path === "style.css")!.id);
  await page.getByLabel("Neuer Dateiname").fill(name);
  await page.getByRole("button", { name: "+ Datei" }).click();
  await expect(editor(page, name)).toBeVisible();
  await tabs(page).filter({ hasText: "style.css" }).click();
  await editor(page, "style.css").press("ControlOrMeta+z");
  await expect(editor(page, "style.css")).toHaveText(STYLE);
});

test("Web: a damaged project is shown as text and never replaced", async ({ page }) => {
  await installVirtualKeyboardMock(page);
  const damaged = storedProject([{ path: "index.html", content: PAGE }]).slice(0, -20);
  const readStored = await openWorkspace(page, [{ path: "project.web.json", content: damaged }]);
  await expect(page.getByRole("alert")).toContainText("beschädigt");
  await expect(editor(page, "project.web.json")).toHaveText(damaged);
  await expect(editor(page, "project.web.json")).toHaveAttribute("aria-readonly", "true");
  await editor(page, "project.web.json").press("ControlOrMeta+End");
  await page.keyboard.type("zzz");
  await setVirtualKeyboardInset(page, 260);
  await page.getByRole("button", { name: "Symbol { einfügen" }).click();
  await expect(editor(page, "project.web.json")).toHaveText(damaged);
  await setVirtualKeyboardInset(page, 0);

  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByLabel("Suchbegriff").fill("Steckbrief");
  await page.getByLabel("Ersetzen durch").fill("Text");
  await expect(page.getByRole("button", { name: "Alle ersetzen (0)" })).toBeDisabled();
  expect(await readStored()).toEqual({ "project.web.json": damaged });
});
