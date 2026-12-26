import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";

/** Must outlast the editor's code report (700 ms) plus the autosave debounce (2500 ms). */
const AUTOSAVE_SETTLE_MS = 4_000;

interface StoredFile {
  readonly path: string;
  readonly content: string;
  readonly version: number;
}

interface DiagramTask {
  readonly path: string;
  readonly title: string;
}

function diagramJson(
  model: unknown,
  codeMode = "pseudocode",
  extra: { readonly hideCode?: boolean; readonly code?: unknown } = {},
): string {
  const { hideCode, code } = extra;
  return `${JSON.stringify(
    {
      version: 2,
      model,
      settings: { lang: "de", fontSize: "14", colorMode: "color", scale: "1", codeMode, hideCode },
      code,
    },
    null,
    2,
  )}\n`;
}

function sequence(length: number): unknown {
  let node: unknown = null;
  for (let i = length; i > 0; i -= 1) {
    node = { type: "TaskNode", text: `schritt ${i}`, followElement: node };
  }
  return node;
}

async function apiLogin(
  request: APIRequestContext,
  role: "teacher" | "student",
): Promise<{ authorization: string }> {
  const res = await request.post("/api/v2/auth/dev-login", { data: { role } });
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { accessToken: string };
  return { authorization: `Bearer ${body.accessToken}` };
}

async function createDiagramTask(
  request: APIRequestContext,
  name: string,
  starterFiles: readonly { path: string; content: string }[],
): Promise<DiagramTask> {
  const headers = await apiLogin(request, "teacher");
  const courses = (await (await request.get("/api/v2/courses", { headers })).json()) as {
    id: number | string;
    slug: string;
  }[];
  // Not the Q1/Q2 course: other specs open the first task listed there.
  const course = courses.find((c) => c.slug.includes("diff9"))!;
  const slug = `e2e/${name}-${Date.now()}`;
  const res = await request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers,
    data: {
      slug,
      title: slug,
      moduleKind: "struktogramm",
      instructionsMarkdown: `# ${name}`,
      starterFiles,
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return {
    path: `/app/kurs/${encodeURIComponent(course.slug)}/${encodeURIComponent(slug)}`,
    title: slug,
  };
}

async function readStoredWorkspace(
  request: APIRequestContext,
  task: DiagramTask,
): Promise<{ id: number | string; files: StoredFile[] }> {
  const headers = await apiLogin(request, "student");
  const workspaces = (await (await request.get("/api/v2/workspaces", { headers })).json()) as {
    id: number | string;
    title: string;
  }[];
  const workspace = workspaces.find((w) => w.title === task.title);
  expect(workspace, `workspace for ${task.title}`).toBeDefined();
  const detail = (await (
    await request.get(`/api/v2/workspaces/${workspace!.id}`, { headers })
  ).json()) as { files: StoredFile[] };
  return { id: workspace!.id, files: detail.files };
}

async function openAs(page: Page, path: string, login: "Dev: Schüler" | "Dev: Lehrkraft") {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: login, exact: true }).first().click();
}

function trackWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT") {
      writes.push(req.url());
    }
  });
  return writes;
}

test.describe("Struktogramm storage safety", () => {
  test("opening a file never writes, and unreadable files stay read-only", async ({ page, request }) => {
    const pageErrors = trackPageErrors(page);
    const writes = trackWrites(page);
    const note = "# Hinweise der Lehrkraft\n<b>Bitte</b> lesen!\n";
    // Passes the document checks, but the diagram library throws while loading it.
    const brokenCase = diagramJson({
      type: "CaseNode",
      text: "x",
      cases: [{ type: "InsertCase", text: 5, followElement: "kaputt" }],
    });
    const task = await createDiagramTask(request, "oeffnen", [
      { path: "diagram.json", content: diagramJson(sequence(140)) },
      { path: "hinweise.md", content: note },
      { path: "defekt.json", content: brokenCase },
    ]);

    await openAs(page, task.path, "Dev: Schüler");
    const editor = page.locator("struktolab-editor");
    await expect(editor.getByText("schritt 140").first()).toBeAttached();
    await page.waitForTimeout(AUTOSAVE_SETTLE_MS);

    await page.getByRole("tab", { name: "Projektdateien" }).first().click();
    await page.getByText("hinweise.md").first().click();
    const notice = page.getByRole("alert").filter({ hasText: "kein lesbares Struktogramm" });
    await expect(notice).toBeVisible();
    await expect(page.getByLabel("Dateiinhalt")).toHaveText(note);
    await expect(editor).toHaveCount(0);
    await page.waitForTimeout(AUTOSAVE_SETTLE_MS);

    await page.getByText("defekt.json").first().click();
    await expect(page.getByLabel("Dateiinhalt")).toHaveText(brokenCase);
    await expect(notice).toBeVisible();
    await expect(editor).toHaveCount(0);

    // Returning to the readable file brings the editor back.
    await page.getByText("diagram.json").first().click();
    await expect(editor.getByText("schritt 140").first()).toBeAttached();
    await page.waitForTimeout(AUTOSAVE_SETTLE_MS);

    expect(writes).toEqual([]);
    const stored = await readStoredWorkspace(request, task);
    expect(stored.files.find((f) => f.path === "hinweise.md")?.content).toBe(note);
    expect(stored.files.find((f) => f.path === "defekt.json")?.content).toBe(brokenCase);
    expect(stored.files.find((f) => f.path === "diagram.json")?.content).toBe(
      diagramJson(sequence(140)),
    );
    expect(pageErrors).toEqual([]);
  });

  test("a teacher looking in does not block the student's next save", async ({
    page,
    request,
    browser,
  }) => {
    const task = await createDiagramTask(request, "hilfe", [{ path: "diagram.json", content: "{}" }]);
    await openAs(page, task.path, "Dev: Schüler");
    const code = page.locator("struktolab-editor .cm-content");
    await expect(code).toContainText("falls n >= 0");
    const { id } = await readStoredWorkspace(request, task);

    const teacherContext = await browser.newContext();
    try {
      const teacherPage = await teacherContext.newPage();
      const teacherWrites = trackWrites(teacherPage);
      await openAs(teacherPage, `/app/workspace/${id}?collab=help`, "Dev: Lehrkraft");
      await expect(teacherPage.locator("struktolab-editor .cm-content")).toContainText("falls n >= 0");
      await teacherPage.waitForTimeout(AUTOSAVE_SETTLE_MS);
      expect(teacherWrites).toEqual([]);
    } finally {
      await teacherContext.close();
    }
    expect((await readStoredWorkspace(request, task)).files[0]?.content).toBe("{}");

    await code.locator(".cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("schritt = 99");
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .toContain("schritt = 99");
  });

  test("Java code with a syntax error survives a reload", async ({ page, request }) => {
    const task = await createDiagramTask(request, "syntaxfehler", [
      {
        path: "diagram.json",
        content: diagramJson({ type: "TaskNode", text: "int x = 1" }, "java"),
      },
    ]);
    await openAs(page, task.path, "Dev: Schüler");
    const code = page.locator("struktolab-editor .cm-content");
    await expect(code).toContainText("int x = 1;");
    await code.locator(".cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("int summe = 0");
    await page.keyboard.press("Enter");
    await page.keyboard.type("summe = summe + x;");
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .toContain("summe = summe + x;");

    const writesAfterReload = trackWrites(page);
    await openAs(page, task.path, "Dev: Schüler");
    await expect(code).toContainText("int summe = 0");
    await expect(code).toContainText("summe = summe + x;");
    await page.waitForTimeout(AUTOSAVE_SETTLE_MS);
    expect(writesAfterReload).toEqual([]);
  });

  for (const { name, viewport, hideCode, login } of [
    {
      name: "a phone viewport",
      viewport: { width: 390, height: 844 },
      hideCode: false,
      login: "Dev: Schüler",
    },
    {
      name: "hideCode: true",
      viewport: { width: 1366, height: 768 },
      hideCode: true,
      login: "Dev: Lehrkraft",
    },
  ] as const) {
    test(`showing code that starts hidden by ${name} keeps it and never writes`, async ({
      page,
      request,
      browser,
    }) => {
      const content = diagramJson({ type: "TaskNode", text: "int x = 1" }, "java", {
        hideCode,
        code: { lang: "java", text: "int x = 1;\nint y = " },
      });
      const task = await createDiagramTask(request, "versteckt", [{ path: "diagram.json", content }]);
      let path = task.path;
      if (login === "Dev: Lehrkraft") {
        const studentContext = await browser.newContext();
        const studentPage = await studentContext.newPage();
        await openAs(studentPage, task.path, "Dev: Schüler");
        await expect(studentPage.locator("struktolab-editor")).toBeVisible();
        await studentContext.close();
        path = `/app/workspace/${(await readStoredWorkspace(request, task)).id}?collab=help`;
      }

      const writes = trackWrites(page);
      await page.setViewportSize(viewport);
      await openAs(page, path, login);
      const editor = page.locator("struktolab-editor");
      const code = editor.locator(".cm-content");
      await expect(editor.getByText("int x = 1").first()).toBeAttached();
      await expect(code).toBeHidden();
      await page.getByRole("button", { name: "Pseudocode anzeigen" }).click();
      await expect(code).toBeVisible();
      await expect(code).toContainText("int y = ");
      await page.getByRole("button", { name: "Pseudocode ausblenden" }).click();
      await page.getByRole("button", { name: "Pseudocode anzeigen" }).click();
      await expect(code).toContainText("int y = ");
      await page.waitForTimeout(AUTOSAVE_SETTLE_MS);

      expect(writes).toEqual([]);
      expect((await readStoredWorkspace(request, task)).files[0]?.content).toBe(content);
    });
  }

  test("Beamer-Schutz on a fresh diagram keeps the editor", async ({ page, request }) => {
    const task = await createDiagramTask(request, "beamer-schutz", [
      { path: "diagram.json", content: "{}" },
    ]);
    const code = page.locator("struktolab-editor .cm-content");
    await openAs(page, task.path, "Dev: Schüler");
    await expect(code).toContainText("falls n >= 0");
    const editorElement = await page.locator("struktolab-editor").elementHandle();
    await page.getByRole("button", { name: /Beamer-Schutz/ }).first().click();
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .toContain('"showcaseOptOut": true');
    await expect(code).toContainText("falls n >= 0");
    // The same element, so Undo still works.
    expect(await editorElement!.evaluate((el) => el.isConnected)).toBe(true);

    await openAs(page, task.path, "Dev: Schüler");
    await expect(code).toContainText("falls n >= 0");
    await expect(page.getByRole("alert").filter({ hasText: "kein lesbares" })).toHaveCount(0);
  });

  test("input typed right before switching files is saved with its diagram", async ({
    page,
    request,
  }) => {
    const task = await createDiagramTask(request, "dateiwechsel", [
      { path: "a.json", content: diagramJson(sequence(2)) },
      { path: "b.json", content: diagramJson({ type: "TaskNode", text: "andere datei" }) },
    ]);
    await openAs(page, task.path, "Dev: Schüler");
    const editor = page.locator("struktolab-editor");
    await expect(editor.locator(".cm-content")).toContainText("schritt 2");
    await page.getByRole("tab", { name: "Projektdateien" }).first().click();
    const otherFile = page.getByText("b.json").first();
    await expect(otherFile).toBeVisible();
    await editor.locator(".cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("neue zeile");
    await otherFile.click();
    await expect(editor.locator(".cm-content")).toContainText("andere datei");

    const content = async (path: string) =>
      (await readStoredWorkspace(request, task)).files.find((f) => f.path === path)?.content;
    await expect.poll(() => content("a.json")).toContain('"text": "neue zeile"');
    expect(await content("b.json")).not.toContain("neue zeile");
  });

  test("a diagram that grows past the limit stays editable and says so", async ({
    page,
    request,
  }) => {
    const task = await createDiagramTask(request, "grenze", [
      { path: "diagram.json", content: diagramJson(sequence(300)) },
    ]);
    await openAs(page, task.path, "Dev: Schüler");
    const editor = page.locator("struktolab-editor");
    await expect(editor.locator(".cm-content")).toContainText("schritt 1");
    await editor.locator(".cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("zu viel");
    const hint = page.getByRole("alert").filter({ hasText: "zu groß" });
    await expect(hint).toBeVisible();
    await expect(editor).toHaveCount(1);
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .toContain("zu viel");

    // Protecting it from the beamer must not take the editor away.
    await page.getByRole("button", { name: /Beamer-Schutz/ }).first().click();
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .toContain('"showcaseOptOut": true');
    await expect(hint).toBeVisible();
    await editor.locator(".cm-line").nth(1).click();
    await page.keyboard.press("End");

    for (let i = 0; i < "zu viel".length + 1; i += 1) {
      await page.keyboard.press("Backspace");
    }
    await expect(hint).toHaveCount(0);
    await expect
      .poll(async () => (await readStoredWorkspace(request, task)).files[0]?.content)
      .not.toContain("zu viel");
    expect((await readStoredWorkspace(request, task)).files[0]?.content).toContain(
      '"showcaseOptOut": true',
    );
  });
});
