import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { signInWithCookie } from "./save-helpers";

const API = "/api/v2";
const START = "start = 1\nmitte = 2\nende = 3\n";

interface TaskFile {
  readonly path: string;
  readonly content: string;
}

interface Task {
  readonly id: string;
  /** What the server has stored, by path. */
  readonly readFiles: () => Promise<Readonly<Record<string, string>>>;
  readonly savedText: () => Promise<string | undefined>;
  readonly isHiddenFromBeamer: () => Promise<boolean>;
  readonly deleteFile: (path: string) => Promise<void>;
  readonly send: (method: "POST" | "PUT", path: string, data?: object) => Promise<unknown>;
}

const editor = (page: Page): Locator => page.locator(".cm-editor .cm-content").first();
const panel = (page: Page): Locator =>
  page.getByRole("region", { name: "Partnerarbeit", exact: true });
const statusBar = (page: Page): Locator =>
  page.getByRole("contentinfo", { name: "Statusleiste" });

/** The text in the editor without the names of the others, which stand between the letters. */
function editorText(page: Page): Promise<string> {
  return editor(page).evaluate((content) => {
    const copy = content.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".oide-collab-cursor").forEach((cursor) => cursor.remove());
    return [...copy.querySelectorAll(".cm-line")].map((line) => line.textContent).join("\n");
  });
}

/** Creates a task of its own, so that parallel tests never share a workspace, for the learner. */
async function createTask(
  page: Page,
  moduleKind: string,
  starterFiles: readonly TaskFile[],
): Promise<Task> {
  const signIn = async (role: "student" | "teacher") => {
    const login = await page.request.post(`${API}/auth/dev-login`, {
      data: { role, username: `demo-${role}`, mode: "bearer" },
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    return { authorization: `Bearer ${accessToken}` };
  };
  const teacher = await signIn("teacher");
  const student = await signIn("student");
  const courses = (await (
    await page.request.get(`${API}/courses`, { headers: teacher })
  ).json()) as { id: string; slug: string }[];
  const courseId = courses.find((course) => course.slug === "2026-27/q1-q2-informatik")!.id;
  const slug = `e2e/partner-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(`${API}/courses/${courseId}/assignments`, {
    headers: teacher,
    data: { slug, title: slug, moduleKind, starterFiles },
  });
  expect(created.status()).toBe(201);
  const { id: assignmentId } = (await created.json()) as { id: string };
  const opened = await page.request.post(`${API}/assignments/${assignmentId}/open`, {
    headers: student,
  });
  const { id } = (await opened.json()) as { id: string };
  const url = `${API}/workspaces/${id}`;
  const readWorkspace = async () =>
    (await (await page.request.get(url, { headers: student })).json()) as {
      files: (TaskFile & { readonly id: string })[];
      showcaseOptOut: boolean;
    };
  const readFiles = async () => {
    const { files } = await readWorkspace();
    return Object.fromEntries(files.map((file) => [file.path, file.content]));
  };
  return {
    id,
    readFiles,
    savedText: async () => Object.values(await readFiles())[0],
    isHiddenFromBeamer: async () => (await readWorkspace()).showcaseOptOut,
    deleteFile: async (path) => {
      const file = (await readWorkspace()).files.find((candidate) => candidate.path === path)!;
      const response = await page.request.delete(`${url}/files/${file.id}`, { headers: student });
      expect(response.ok(), await response.text()).toBe(true);
    },
    send: async (method, path, data) => {
      const response = await page.request.fetch(`${url}${path}`, {
        method,
        headers: student,
        ...(data !== undefined ? { data } : {}),
      });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    },
  };
}

async function open(page: Page, task: Task, account: "Schüler" | "Lehrkraft", query = "") {
  await page.goto(`/app/workspace/${task.id}${query}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: `Dev: ${account}`, exact: true }).first().click();
}

const expectSynced = (page: Page) =>
  expect(panel(page).getByText("Synchron", { exact: true })).toBeVisible({ timeout: 20_000 });

async function goToLine(page: Page, line: number): Promise<void> {
  await editor(page).press("ControlOrMeta+Home");
  for (let i = 1; i < line; i += 1) {
    await page.keyboard.press("ArrowDown");
  }
  await page.keyboard.press("End");
}

async function startPairWork(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Partnerarbeit");
  await page.keyboard.press("Enter");
}

/** Pastes like the keyboard does; typing hundreds of lines would take too long. */
async function paste(page: Page, text: string): Promise<void> {
  await editor(page).evaluate((element, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", data);
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  }, text);
}

/** Runs `check` with a teacher in a second browser window. */
async function withTeacher(
  browser: Browser,
  check: (teacher: Page) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext();
  try {
    await check(await context.newPage());
  } finally {
    await context.close();
  }
}

// One after the other: they share the demo accounts, and the server ends the oldest connection of
// somebody who has more than eight.
test.describe.configure({ mode: "default" });

test.describe("Pair work", () => {
  test.setTimeout(90_000);

  test("help from the teacher and the child's own work end up in one text", async ({
    page: child,
    browser,
  }) => {
    const task = await createTask(child, "python", [{ path: "main.py", content: START }]);
    await open(child, task, "Schüler");
    await expect(editor(child)).toContainText("mitte = 2");
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);

      // The child is not in the session and has not saved yet when the tip arrives.
      await child.route(/\/files\/\d+$/, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await route.continue();
      });
      await goToLine(child, 1);
      await child.keyboard.type(" # vom Kind");
      await goToLine(teacher, 3);
      await teacher.keyboard.type(" # Tipp");
      const text = "start = 1 # vom Kind\nmitte = 2\nende = 3 # Tipp\n";
      await expect.poll(task.savedText, { timeout: 20_000 }).toBe(text);
      for (const page of [child, teacher]) {
        await expect.poll(() => editorText(page)).toBe(text);
        await expectSynced(page);
      }
      await expect(panel(child)).toContainText("Lehrkraft");
      await expect(child.getByRole("dialog")).toHaveCount(0);

      // Both type at once.
      await goToLine(child, 2);
      await goToLine(teacher, 1);
      await Promise.all([
        child.keyboard.type(" + 40 # gleichzeitig getippt", { delay: 35 }),
        teacher.keyboard.type(", und noch ein Hinweis", { delay: 40 }),
      ]);
      const both =
        "start = 1 # vom Kind, und noch ein Hinweis\nmitte = 2 + 40 # gleichzeitig getippt\nende = 3 # Tipp\n";
      await expect.poll(task.savedText).toBe(both);
      for (const page of [child, teacher]) {
        await expect.poll(() => editorText(page)).toBe(both);
      }

      // Alone again: nothing of the shared work is lost, and nobody is asked.
      await panel(child).getByRole("button", { name: "Beenden" }).click();
      await expect(panel(child)).toHaveCount(0);
      await goToLine(child, 3);
      await child.keyboard.type("!");
      await expect.poll(task.savedText).toContain("ende = 3 # Tipp!");
      await expect(editor(teacher)).toContainText("ende = 3 # Tipp!");
      await expect(child.getByRole("dialog")).toHaveCount(0);

      // The choice to work alone ends with the visit.
      await child.getByRole("banner").getByRole("button", { name: "Startseite" }).click();
      await expect(editor(child)).toHaveCount(0);
      await child.goBack();
      await expect(editor(child)).toContainText("ende = 3 # Tipp!");
      await goToLine(child, 2);
      await child.keyboard.type("?");
      await expectSynced(child);
      await expect.poll(task.savedText).toContain("getippt?");
    });
  });

  test("after joining automatically no old text comes back, and the beamer is told", async ({
    page: child,
    browser,
    context,
  }) => {
    const task = await createTask(child, "python", [{ path: "main.py", content: START }]);
    await open(child, task, "Schüler");
    await expect(editor(child)).toContainText("mitte = 2");
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await goToLine(teacher, 3);
      await teacher.keyboard.type(" # Tipp");
      await expect.poll(task.savedText).toContain("ende = 3 # Tipp");

      // The save of the child is refused, and its tab joins.
      await goToLine(child, 1);
      await child.keyboard.type(" # alt");
      await expectSynced(child);
      await child.keyboard.press("ControlOrMeta+Home");
      await child.keyboard.type("# nicht zeigen\n");
      await expect.poll(task.isHiddenFromBeamer).toBe(true);
      await goToLine(child, 2);
      for (let i = 0; i < 3; i += 1) {
        await child.keyboard.press("Backspace");
      }
      await child.keyboard.type("neu");
    });
    const text = "# nicht zeigen\nstart = 1 # neu\nmitte = 2\nende = 3 # Tipp\n";
    await expect.poll(task.savedText).toBe(text);
    await expectSynced(child);

    await child.close();
    const again = await context.newPage();
    await open(again, task, "Schüler");
    await expect.poll(() => editorText(again)).toBe(text);
    await expect(statusBar(again)).toContainText("Gespeichert");
    await expect(again.getByRole("dialog")).toHaveCount(0);
  });

  test("text typed without a connection is sent afterwards", async ({
    page: child,
    browser,
  }) => {
    const task = await createTask(child, "python", [{ path: "main.py", content: START }]);
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);

      await child.context().setOffline(true);
      await goToLine(child, 1);
      await child.keyboard.type("\nohne_netz = 4\nimmer_noch = 5");
      await expect(panel(child)).toContainText("Verbinde neu…");
      await expect(statusBar(child)).toContainText("Speicherfehler");
      await goToLine(teacher, 3);
      await teacher.keyboard.type(" # inzwischen");
      await expect.poll(task.savedText).toContain("inzwischen");
      await expect(editor(teacher)).not.toContainText("ohne_netz");

      await child.context().setOffline(false);
      const text = "start = 1\nohne_netz = 4\nimmer_noch = 5\nmitte = 2\nende = 3 # inzwischen\n";
      await expect.poll(task.savedText, { timeout: 40_000 }).toBe(text);
      for (const page of [child, teacher]) {
        await expect.poll(() => editorText(page)).toBe(text);
        await expectSynced(page);
      }
      await expect(statusBar(child)).toContainText("Gespeichert");
    });
  });

  for (const isLeaving of [false, true]) {
    test(`after an expired login the unsent text waits for the same account${isLeaving ? ", also after leaving" : ""}`, async ({
      page,
    }) => {
      const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
      await open(page, task, "Schüler", "?collab=join");
      await expectSynced(page);

      const updates = /\/collab\/files\/\d+\/updates$/;
      await page.route(updates, (route) =>
        route.fulfill({ status: 401, json: { code: "unauthorized", message: "expired" } }),
      );
      await goToLine(page, 1);
      await page.keyboard.type(" # ungesendet");
      await expect(panel(page)).toContainText("Verbinde neu…");
      await expect(statusBar(page)).toContainText("Speicherfehler");
      const expired = page.getByRole("alert", { name: "Nicht mehr angemeldet" });
      await expect(expired).toBeVisible();

      const sent: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes(`/workspaces/${task.id}`)) {
          sent.push(request.url());
        }
      });
      if (isLeaving) {
        await panel(page).getByRole("button", { name: "Beenden" }).click();
        await expect(panel(page)).toHaveCount(0);
      }
      await editor(page).press("End");
      await page.keyboard.type("!");
      await expect(statusBar(page)).toContainText("Speicherfehler");
      // Nothing is sent without a login, or somebody else's might be used.
      expect(sent).toEqual([]);

      await page.unroute(updates);
      await expired.getByRole("button", { name: "Dev-Login" }).click();
      await expect
        .poll(task.savedText)
        .toBe(START.replace("start = 1", `start = 1 # ungesendet!`));
      await expect(statusBar(page)).toContainText("Gespeichert");
      if (!isLeaving) {
        await expectSynced(page);
      }
    });
  }

  test("unsent text is merged after the page was closed", async ({ page, browser, context }) => {
    const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
    await open(page, task, "Schüler", "?collab=join");
    await expectSynced(page);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await page.route(/\/updates$/, (route) => route.abort());
      await goToLine(page, 1);
      await page.keyboard.type(" # ungesendet");
      await expect(statusBar(page)).toContainText("Speicherfehler");
      await page.close();
      await goToLine(teacher, 3);
      await teacher.keyboard.type(" # Tipp");
      await expect.poll(task.savedText).toContain("# Tipp");

      const again = await context.newPage();
      await open(again, task, "Schüler");
      const text = "start = 1 # ungesendet\nmitte = 2\nende = 3 # Tipp\n";
      await expect.poll(task.savedText).toBe(text);
      await expectSynced(again);
      for (const page of [again, teacher]) {
        await expect.poll(() => editorText(page)).toBe(text);
      }
      await expect(again.getByRole("dialog")).toHaveCount(0);
    });
  });

  for (const [moduleKind, first, second] of [
    ["java", { path: "Main.java", content: "class Main {}\n" }, { path: "Neu.java", content: "class Neu {}\n" }],
    ["python", { path: "main.py", content: "a = 1\n" }, { path: "neu.py", content: "b = 2\n" }],
    ["sql", { path: "a.sql", content: "SELECT 1;\n" }, { path: "b.sql", content: "SELECT 2;\n" }],
  ] as const) {
    for (const query of ["", "?collab=join"]) {
      test(`a key pressed while another file opens changes only one file (${moduleKind}${query})`, async ({
        page,
      }) => {
        const task = await createTask(page, moduleKind, [first, second]);
        await open(page, task, "Schüler", query);
        await page.getByRole("tab", { name: "Projektdateien" }).click();
        const fileButton = (path: string) =>
          page.getByRole("complementary").getByRole("button", { name: path }).first();
        await fileButton(first.path).click();
        await expect.poll(() => editorText(page)).toBe(first.content);
        if (query !== "") {
          await expectSynced(page);
        }
        // As soon as the page may have drawn the other file. The key belongs to the text it hits.
        const shownText = await fileButton(second.path).evaluate(async (button: HTMLElement) => {
          const content = document.querySelector<HTMLElement>(".cm-editor .cm-content")!;
          content.focus();
          button.click();
          for (let i = 0; i < 20; i += 1) {
            await Promise.resolve();
          }
          const { textContent } = content;
          document.execCommand("insertText", false, "x");
          return textContent;
        });
        const isSecond = shownText === second.content.trim();
        expect(isSecond ? second.content : first.content).toContain(shownText);
        const expected = {
          [first.path]: isSecond ? first.content : `x${first.content}`,
          [second.path]: `${isSecond ? "x" : ""}${second.content}y`,
        };
        await expect.poll(() => editorText(page)).toContain(second.content);
        await editor(page).press("ControlOrMeta+End");
        await page.keyboard.type("y");
        await expect.poll(task.readFiles).toEqual(expected);
      });
    }
  }

  for (const [name, status] of [
    ["the server is overloaded", 503],
    ["the session is full", 409],
  ] as const) {
    test(`if joining by itself fails, the choice between both versions appears at once (${name})`, async ({
      page,
      browser,
    }) => {
      const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
      await open(page, task, "Schüler");
      await expect(editor(page)).toContainText("start = 1");
      let joins = 0;
      await page.route(/\/collab\/join$/, (route) => {
        joins += 1;
        return route.fulfill({ status, json: { code: "collab_room_full", message: "full" } });
      });
      const saves: number[] = [];
      page.on("response", (response) => {
        if (response.request().method() === "PUT") {
          saves.push(response.status());
        }
      });
      await withTeacher(browser, async (teacher) => {
        await open(teacher, task, "Lehrkraft", "?collab=help");
        await expectSynced(teacher);
        await goToLine(teacher, 3);
        await teacher.keyboard.type(" # Tipp");
        await expect.poll(task.savedText).toContain("# Tipp");

        await goToLine(page, 1);
        await page.keyboard.type(" # meins");
        const choice = page.getByRole("dialog", { name: /^Zwei Fassungen von/ });
        await expect(choice).toBeVisible();
        await expect(statusBar(page)).not.toContainText("Gespeichert");
        // Nothing is sent again and again while the learner decides.
        await page.waitForTimeout(4_000);
        expect(saves).toEqual([409]);
        expect(joins).toBe(1);

        await choice.getByRole("button", { name: "Meine Fassung behalten" }).click();
        const kept = START.replace("start = 1", "start = 1 # meins");
        await expect.poll(task.savedText).toBe(kept);
        await expect(statusBar(page)).toContainText("Gespeichert");
        await expect.poll(() => editorText(teacher)).toBe(kept);
      });
    });
  }

  test("text in a file that is gone when the pair work begins becomes a file of its own", async ({
    page,
  }) => {
    const other = { path: "zweite.py", content: "b = 2\n" };
    const task = await createTask(page, "python", [{ path: "main.py", content: START }, other]);
    await open(page, task, "Schüler");
    await expect(editor(page)).toContainText("start = 1");
    // Neither the text nor its copy reaches the server at first.
    const saves = /\/files\/\d+$/;
    await page.route(saves, (route) => route.abort());
    const copies = /\/workspaces\/\d+\/files$/;
    await page.route(copies, (route) => route.fulfill({ status: 503, json: {} }));
    await goToLine(page, 1);
    await page.keyboard.type(" # meins");
    await expect(statusBar(page)).toContainText("Speicherfehler");
    await task.deleteFile("main.py");

    await startPairWork(page);
    await expect(panel(page)).toBeVisible();
    await expect(
      page.getByRole("status", { name: "Hinweis zu Aufgabendateien" }),
    ).toContainText("noch nicht gespeichert");
    await expect(statusBar(page)).not.toContainText("Gespeichert");
    expect(await editorText(page)).toContain("start = 1 # meins");

    await page.unroute(saves);
    await page.unroute(copies);
    await page.getByRole("button", { name: "Erneut speichern" }).first().click();
    await expect.poll(task.readFiles).toEqual({
      [other.path]: other.content,
      "main.py.eigene-fassung.txt": START.replace("start = 1", "start = 1 # meins"),
    });
    await expect(statusBar(page)).toContainText("Gespeichert");
  });

  test("Ctrl+Z only takes back what was typed here, in the file that is shown", async ({
    page: child,
    browser,
  }) => {
    const main = { path: "Main.java", content: "class Main {}\n" };
    const helper = { path: "Helfer.java", content: "class Helfer {}\n" };
    const task = await createTask(child, "java", [main, helper]);
    await open(child, task, "Schüler");
    const show = async (page: Page, file: TaskFile) => {
      await page.getByRole("tab", { name: file.path }).click();
      await expect(editor(page)).toContainText(file.content.trim());
    };
    const typeAtEnd = async (page: Page, text: string) => {
      await editor(page).press("ControlOrMeta+End");
      await page.keyboard.type(text);
    };
    const undo = async (page: Page) => editor(page).press("ControlOrMeta+z");
    // Typed before the pair work begins, and still a step of its own afterwards.
    await show(child, main);
    await typeAtEnd(child, "// allein");
    await startPairWork(child);
    await expectSynced(child);

    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await show(teacher, main);
      await editor(teacher).press("ControlOrMeta+Home");
      await teacher.keyboard.type("/* Tipp */ ");
      await expect(editor(child)).toContainText("/* Tipp */");

      await show(child, helper);
      await typeAtEnd(child, "// zweite");
      await show(teacher, helper);
      await editor(teacher).press("ControlOrMeta+Home");
      await teacher.keyboard.type("/* auch */ ");
      await expect(editor(child)).toContainText("/* auch */");

      await undo(child);
      const helped = `/* auch */ ${helper.content}`;
      await expect.poll(() => editorText(child)).toBe(helped);
      await undo(child);
      await expect.poll(() => editorText(child)).toBe(helped);

      await show(child, main);
      await expect.poll(() => editorText(child)).toBe(`/* Tipp */ ${main.content}// allein`);
      await undo(child);
      await expect.poll(() => editorText(child)).toBe(`/* Tipp */ ${main.content}`);
      await undo(child);
      await expect.poll(task.readFiles).toEqual({
        [main.path]: `/* Tipp */ ${main.content}`,
        [helper.path]: helped,
      });

      // The teacher takes back the own text only, too.
      await undo(teacher);
      await expect.poll(() => editorText(child)).toBe(`/* Tipp */ ${main.content}`);
      await expect.poll(task.readFiles).toEqual({
        [main.path]: `/* Tipp */ ${main.content}`,
        [helper.path]: helper.content,
      });
    });
  });

  test("nothing is sent under the name of another account that signs in elsewhere", async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(browserName === "webkit", "WebKit keeps no Secure cookie from plain http");
    const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
    await page.goto("/app");
    await signInWithCookie(page, "student");
    await page.goto(`/app/workspace/${task.id}?collab=join`);
    await expectSynced(page);

    const other = await context.newPage();
    await other.goto("/app");
    await signInWithCookie(other, "teacher");
    await other.reload();
    const notice = page.getByRole("alert", { name: "Nicht mehr angemeldet" });
    await expect(notice).toContainText("ein anderes Konto angemeldet");
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/workspaces/${task.id}`)) {
        sent.push(request.url());
      }
    });
    await goToLine(page, 1);
    await page.keyboard.type(" # meins");
    await expect(statusBar(page)).not.toContainText("Gespeichert");
    await page.waitForTimeout(2_000);
    expect(sent).toEqual([]);
    expect(await task.savedText()).toBe(START);

    await signInWithCookie(other, "student");
    await other.reload();
    await expect(notice).toHaveCount(0);
    await expect.poll(task.savedText).toBe(START.replace("start = 1", "start = 1 # meins"));
    await expectSynced(page);
  });

  test("a long pasted text and work done alone in between are kept", async ({ page, context }) => {
    const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
    await open(page, task, "Schüler", "?collab=join");
    await expectSynced(page);

    const pasted = Array.from({ length: 700 }, (_, i) => `wert_${i} = ${i}\n`).join("");
    await editor(page).press("ControlOrMeta+Home");
    await paste(page, pasted);
    await expect.poll(task.savedText).toBe(pasted + START);
    await expectSynced(page);

    // The tab is closed without leaving the session, then somebody goes on alone.
    await page.close();
    const alone = await context.newPage();
    await open(alone, task, "Schüler");
    await expect(editor(alone)).toContainText("wert_0 = 0");
    await alone.keyboard.press("Tab");
    await editor(alone).press("ControlOrMeta+Home");
    await alone.keyboard.type("allein = 1 # ");
    await expect.poll(task.savedText).toBe(`allein = 1 # ${pasted}${START}`);

    await alone.goto(`/app/workspace/${task.id}?collab=join`);
    const signIn = alone.getByRole("button", { name: "Dev: Schüler", exact: true }).first();
    await signIn.click();
    await expectSynced(alone);
    await expect(editor(alone)).toContainText("allein = 1 # wert_0 = 0");
    await editor(alone).press("ControlOrMeta+Home");
    await alone.keyboard.type("x");
    await expect.poll(task.savedText).toBe(`xallein = 1 # ${pasted}${START}`);
  });

  test("new files, the cursor and a restored version reach the partner", async ({
    page: child,
    browser,
  }) => {
    const files = [
      { path: "index.html", content: "<h1>Start</h1>\n" },
      { path: "style.css", content: "h1 { color: red; }\n" },
    ];
    const task = await createTask(child, "web", files);
    const { id: snapshotId } = (await task.send("POST", "/snapshots", {
      kind: "named",
      message: "Anfang",
    })) as { id: string };
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await panel(teacher).getByRole("button", { name: "Folgen", exact: true }).click();

      await child.getByLabel("Neuer Dateiname").fill("seite.html");
      await child.getByRole("button", { name: "+ Datei" }).click();
      const isOpenIn = (page: Page, path: string) =>
        expect(page.getByRole("textbox", { name: `Quelltext von ${path}` })).toBeVisible();
      await isOpenIn(child, "seite.html");
      await isOpenIn(teacher, "seite.html");
      await editor(child).press("ControlOrMeta+Home");
      await child.keyboard.type("neue Seite");
      await expect(editor(teacher)).toContainText("neue Seite");
      await editor(teacher).press("ControlOrMeta+End");
      await teacher.keyboard.type(" gefällt mir");
      await expect(editor(child)).toContainText("gefällt mir");

      // The last of many quick cursor moves counts.
      const caret = child.locator(".oide-collab-cursor");
      await teacher.keyboard.press("ControlOrMeta+Home");
      for (let i = 0; i < 4; i += 1) {
        await teacher.keyboard.press("ArrowRight");
      }
      await expect
        .poll(() =>
          caret.first().evaluate((element) => {
            const line = element.closest(".cm-line");
            if (line === null) {
              return null; // Just replaced by the next position.
            }
            const range = document.createRange();
            range.selectNodeContents(line);
            range.setEndBefore(element);
            return range.toString();
          }),
        )
        .toBe("neue");

      // Restoring counts as a change for everybody and is not undone by the next key.
      await task.send("POST", `/snapshots/${snapshotId}/restore`);
      await expect.poll(async () => (await task.readFiles())["index.html"]).toBe(files[0]!.content);
      await child.getByRole("tab", { name: "index.html" }).click();
      await isOpenIn(child, "index.html");
      await editor(child).press("ControlOrMeta+Home");
      await child.keyboard.type("x");
      await expect
        .poll(async () => (await task.readFiles())["index.html"])
        .toBe(`x${files[0]!.content}`);
      await isOpenIn(teacher, "index.html");
      await expect.poll(() => editorText(teacher)).toBe(`x${files[0]!.content}`);

      // The same through the history dialog, while both have the file open.
      await child.keyboard.press("ControlOrMeta+k");
      await child.getByRole("combobox", { name: "Befehl suchen" }).fill("Verlauf");
      await child.keyboard.press("Enter");
      const history = child.getByRole("dialog", { name: /Verlauf/ });
      await history.getByText("Anfang", { exact: true }).click();
      await history.getByRole("button", { name: "Wiederherstellen", exact: true }).click();
      await history.getByRole("button", { name: "Jetzt wiederherstellen" }).click();
      for (const page of [child, teacher]) {
        await expect.poll(() => editorText(page)).toBe(files[0]!.content);
      }
      await child.keyboard.press("Escape");
      await expect(history).toHaveCount(0);
      await editor(child).press("ControlOrMeta+Home");
      await child.keyboard.type("y");
      await expect.poll(() => editorText(teacher)).toBe(`y${files[0]!.content}`);
      await expect
        .poll(async () => (await task.readFiles())["index.html"])
        .toBe(`y${files[0]!.content}`);
      await expectSynced(child);
    });
  });

  test("a new file the partner is faster in keeps the partner's text", async ({
    page: child,
    browser,
  }) => {
    const task = await createTask(child, "java", [{ path: "Main.java", content: "class Main {}\n" }]);
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);

      // Everybody hears of the new file, but the answer to the child is late.
      const typed = Promise.withResolvers<void>();
      await child.route(/\/workspaces\/\d+\/files$/, async (route) => {
        const response = await route.fetch();
        await typed.promise;
        await route.fulfill({ response });
      });
      await child.getByRole("button", { name: /Neue Datei/ }).first().click();
      const name = child.getByRole("textbox", { name: /Dateiname|Klassenname/ }).first();
      await name.fill("Neu.java");
      await name.press("Enter");
      await teacher.getByRole("tab", { name: /Neu\.java/ }).click();
      await expect(editor(teacher)).toContainText("class Neu");
      await editor(teacher).press("ControlOrMeta+Home");
      await teacher.keyboard.type("// Tipp ");
      await expect.poll(async () => (await task.readFiles())["Neu.java"]).toMatch(/^\/\/ Tipp /);
      await expect(child.getByRole("tab", { name: /Neu\.java/ })).toBeVisible();
      typed.resolve();

      await expect(editor(child)).toContainText("// Tipp ");
      await expect(editor(child)).toContainText("class Neu");
      await editor(child).press("ControlOrMeta+Home");
      await child.keyboard.type("// Kind ");
      await expect
        .poll(async () => (await task.readFiles())["Neu.java"])
        .toMatch(/^\/\/ Kind \/\/ Tipp /);
      const text = await editorText(child);
      await expect.poll(() => editorText(teacher)).toBe(text);
    });
  });

  test("a file added before joining is up to date although its first answer is old", async ({
    page: child,
    browser,
  }) => {
    const task = await createTask(child, "java", [{ path: "Main.java", content: "class Main {}\n" }]);
    await open(child, task, "Schüler");
    await expect(editor(child)).toContainText("class Main");
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await task.send("POST", "/files", { path: "Neu.java", content: "class Neu {}\n" });
      await teacher.getByRole("tab", { name: /Neu\.java/ }).click();
      await expect(editor(teacher)).toContainText("class Neu");

      // The child joins and asks for the files twice; the second answer arrives late.
      const typed = Promise.withResolvers<void>();
      let answers = 0;
      await child.route(new RegExp(`/workspaces/${task.id}$`), async (route) => {
        const response = await route.fetch();
        answers += 1;
        if (answers === 2) {
          await typed.promise;
        }
        await route.fulfill({ response });
      });
      await child.keyboard.press("ControlOrMeta+k");
      await child.getByRole("combobox", { name: "Befehl suchen" }).fill("Partnerarbeit");
      await child.keyboard.press("Enter");
      await expect.poll(() => answers).toBe(2);
      await editor(teacher).press("ControlOrMeta+Home");
      await teacher.keyboard.type("// Tipp ");
      const text = "// Tipp class Neu {}\n";
      await expect.poll(async () => (await task.readFiles())["Neu.java"]).toBe(text);
      typed.resolve();
      await child.getByRole("tab", { name: /Neu\.java/ }).click();
      await expect.poll(() => editorText(child)).toBe(text);
    });
  });

  test("whoever types while following keeps the own cursor", async ({ page: child, browser }) => {
    const task = await createTask(child, "python", [{ path: "main.py", content: START }]);
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await panel(teacher).getByRole("button", { name: "Folgen", exact: true }).click();
      await goToLine(child, 1);
      const typing = child.keyboard.type(" # das Kind schreibt immer weiter", { delay: 60 });
      await expect(editor(teacher)).toContainText("# das");
      await editor(teacher).press("ControlOrMeta+End");
      await teacher.keyboard.type("# Tipp der Lehrkraft", { delay: 60 });
      await typing;
      await expect
        .poll(task.savedText)
        .toBe("start = 1 # das Kind schreibt immer weiter\nmitte = 2\nende = 3\n# Tipp der Lehrkraft");
    });
  });

  test("whoever only watches changes no text, and refused text is shown in red", async ({ page }) => {
    const task = await createTask(page, "python", [{ path: "main.py", content: START }]);
    await open(page, task, "Schüler", "?collab=join");
    await expectSynced(page);
    await panel(page).getByRole("button", { name: /wechseln zu Schaut zu/ }).click();
    await expect(panel(page)).toContainText("Du: Schaut zu");

    await page.getByRole("button", { name: /Beamer-Schutz/ }).first().click();
    await expect.poll(task.isHiddenFromBeamer).toBe(true);
    await page.getByLabel("Python-Beispiel laden").selectOption({ index: 1 });
    await page.waitForTimeout(1_000); // Nothing may happen, not even later.
    await expectSynced(page);
    expect(await editorText(page)).toBe(START);

    await panel(page).getByRole("button", { name: /wechseln zu Schreibt/ }).click();
    await expect(panel(page)).toContainText("Du: Schreibt");
    await page.route(/\/collab\/files\/\d+\/updates$/, (route) =>
      route.fulfill({ status: 400, json: { code: "validation_error", message: "no" } }),
    );
    await goToLine(page, 1);
    await page.keyboard.type("x");
    await expect(panel(page).getByText("Nicht gespeichert")).toHaveClass(/oide-status-pill--error/);
    expect(await task.savedText()).toBe(START);
  });

  for (const [kind, path] of [
    ["java", "Main.java"],
    ["web", "index.html"],
  ] as const) {
    test(`whoever only watches cannot add, delete or restore files (${kind})`, async ({ page }) => {
      const task = await createTask(page, kind, [
        { path, content: START },
        { path: `Zweite.${path.split(".")[1]}`, content: START },
      ]);
      await open(page, task, "Schüler", "?collab=join");
      await expectSynced(page);
      const fileActions = page.getByRole("button", {
        name: /^\+ (Neue )?Datei$| (umbenennen|löschen)$/,
      });
      await expect(fileActions).not.toHaveCount(0);
      await page.keyboard.press("Control+K");
      await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Verlauf");
      await page.getByRole("option", { name: "Verlauf / Snapshots öffnen" }).click();
      const history = page.getByRole("dialog", { name: /Verlauf/ });
      await expect(history).toBeVisible();
      await expect(history.getByText("Nur lesend")).toHaveCount(0);
      await history.getByRole("button", { name: "Verlauf schließen" }).click();

      await panel(page).getByRole("button", { name: /wechseln zu Schaut zu/ }).click();
      await expect(panel(page)).toContainText("Du: Schaut zu");
      await expect(fileActions).toHaveCount(0);
      await page.keyboard.press("Control+K");
      await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Verlauf");
      await page.getByRole("option", { name: "Verlauf / Snapshots öffnen" }).click();
      await expect(history.getByText("Nur lesend")).toBeVisible();
    });
  }

  test("switching files while the partner types never mixes their texts", async ({
    page: child,
    browser,
  }) => {
    const main = { path: "Main.java", content: "class Main {}\n" };
    const helper = { path: "Helfer.java", content: "class Helfer {}\n" };
    const task = await createTask(child, "java", [main, helper]);
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await teacher.getByRole("tab", { name: /Main\.java/ }).click();
      await expect(editor(teacher)).toContainText("class Main");
      await editor(teacher).press("ControlOrMeta+End");
      const comment = "// eine Notiz der Lehrkraft, waehrend das Kind Dateien wechselt";
      const typing = teacher.keyboard.type(comment, { delay: 30 });
      for (let i = 0; i < 6; i += 1) {
        // A key always belongs to the file that is still on the screen.
        await child.getByRole("tab", { name: /Helfer\.java/ }).click();
        await expect(editor(child)).toContainText("class Helfer");
        await editor(child).press("ControlOrMeta+Home");
        await child.keyboard.type("h");
        await child.getByRole("tab", { name: /Main\.java/ }).click();
        await expect(editor(child)).toContainText("class Main");
        await editor(child).press("ControlOrMeta+Home");
        await child.keyboard.type("m");
      }
      await typing;
      const expected = {
        "Main.java": `mmmmmm${main.content}${comment}`,
        "Helfer.java": `hhhhhh${helper.content}`,
      };
      await expect.poll(task.readFiles).toEqual(expected);
      for (const page of [child, teacher]) {
        for (const [path, text] of Object.entries(expected)) {
          await page.getByRole("tab", { name: path }).click();
          await expect.poll(() => editorText(page)).toBe(text);
        }
      }
    });
    await expect.poll(task.readFiles).toMatchObject({ "Helfer.java": `hhhhhh${helper.content}` });
  });

  test("typing does not go on in another file when the partner deletes the open one", async ({
    page: child,
    browser,
  }) => {
    const main = { path: "Main.java", content: "class Main {}\n" };
    const task = await createTask(child, "java", [
      main,
      { path: "Helfer.java", content: "class Helfer {}\n" },
    ]);
    await open(child, task, "Schüler", "?collab=join");
    await expectSynced(child);
    await withTeacher(browser, async (teacher) => {
      await open(teacher, task, "Lehrkraft", "?collab=help");
      await expectSynced(teacher);
      await teacher.getByRole("tab", { name: /Helfer\.java/ }).click();
      await expect(editor(teacher)).toContainText("class Helfer");
      await editor(teacher).press("ControlOrMeta+End");
      await teacher.keyboard.type("// a");
      await expect.poll(async () => (await task.readFiles())["Helfer.java"]).toContain("// a");
      await expectSynced(teacher);

      await task.deleteFile("Helfer.java");
      await expect(teacher.getByText("„Helfer.java“ wurde gelöscht.")).toBeVisible();
      await expect(editor(teacher)).toContainText("class Main");
      await teacher.keyboard.type("bc");
      await editor(child).press("ControlOrMeta+Home");
      await child.keyboard.type("x");
      await expect.poll(() => editorText(teacher)).toBe(`x${main.content}`);
      await expect.poll(task.readFiles).toEqual({ "Main.java": `x${main.content}` });
    });
  });

  test("blocks explain why nobody can join, and helpers watch", async ({ page }) => {
    const task = await createTask(page, "blocks", [{ path: "program.json", content: "{}" }]);
    const hint = page.getByRole("status", { name: "Partnerarbeit-Hinweis" });
    const watching = page.getByRole("note", { name: "Ansehen, nicht mitschreiben" });
    await open(page, task, "Schüler", "?collab=join");
    await expect(hint).toContainText("nur eine Person zur selben Zeit");
    await expect(watching).toHaveCount(0);

    await open(page, task, "Lehrkraft", "?collab=help");
    await expect(watching).toBeVisible();
    for (const element of [hint, panel(page)]) {
      await expect(element).toHaveCount(0);
    }
  });
});
