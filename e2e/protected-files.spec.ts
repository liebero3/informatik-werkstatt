import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  trackPageErrors,
  VIEWPORTS,
  waitForLayoutSettle,
} from "./helpers.js";

const SHARED_COURSE_SLUG = "2026-27/q1-q2-informatik";
const OWN = "public class Main {\n  int doppelt(int n) { return n; }\n}\n";
const GIVEN = "public class Zahl {\n  int wert = 21;\n}\n";
const HIDDEN = `class GeheimTest {
  @Test void verborgeneProbe() { Assertions.assertEquals(42, new Main().doppelt(new Zahl().wert)); }
}
`;

type Headers = Readonly<Record<string, string>>;
interface StarterFile {
  readonly path: string;
  readonly content: string;
  readonly mode?: "editable" | "readonly" | "hidden";
}

async function signIn(request: APIRequestContext, role: "teacher" | "student"): Promise<Headers> {
  const res = await request.post("/api/v2/auth/dev-login", { data: { role, mode: "bearer" } });
  const { accessToken } = (await res.json()) as { accessToken: string };
  return { authorization: `Bearer ${accessToken}` };
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${test.info().workerIndex}`;
}

/** Creates an assignment in the course that both dev accounts belong to. */
async function createAssignment(
  request: APIRequestContext,
  starterFiles: readonly StarterFile[],
  moduleKind = "java",
) {
  const headers = await signIn(request, "teacher");
  const courses = (await (await request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
  }[];
  const slug = `e2e/${uniqueName("dateien")}`;
  const course = courses.find((c) => c.slug === SHARED_COURSE_SLUG)!;
  const created = await request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers,
    data: { slug, title: uniqueName("Geschützt"), moduleKind, starterFiles },
  });
  expect(created.status()).toBe(201);
  const url = `/api/v2/assignments/${((await created.json()) as { id: string }).id}`;
  const change = async (files: readonly StarterFile[]) => {
    const { updatedAt } = (await (await request.get(url, { headers })).json()) as {
      updatedAt: string;
    };
    const res = await request.patch(url, {
      headers,
      data: { expectedUpdatedAt: updatedAt, starterFiles: files },
    });
    expect(res.status()).toBe(200);
  };
  return { slug, change };
}

/**
 * An account only gets one check at a time and one waiting. Tests that click „Prüfen“ therefore
 * name their own `learner`, so that they do not displace each other when they run in parallel.
 */
async function openAsStudent(
  page: Page,
  slug: string,
  learner?: "anna" | "ben" | "clara",
): Promise<void> {
  if (learner !== undefined) {
    const username = `${learner}@preview.local`;
    await page.route("**/api/v2/auth/dev-login", (route) =>
      route.continue({ postData: { ...route.request().postDataJSON(), username } }),
    );
  }
  await page.goto(
    `/app/kurs/${encodeURIComponent(SHARED_COURSE_SLUG)}/${encodeURIComponent(slug)}`,
  );
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
}

const editorText = (page: Page) => page.locator(".cm-content").first();
/** The line that a click on an error has jumped to. */
const jumpLine = (page: Page) => page.locator(".oide-cm6-jump-line");

/** Types into the editor and checks whether the text took it. */
async function expectReadOnly(page: Page, readOnly: boolean): Promise<void> {
  const marked = page.locator('.cm-content[aria-readonly="true"]');
  await expect(marked).toHaveCount(readOnly ? 1 : 0);
  await editorText(page).press("ControlOrMeta+End");
  await page.keyboard.type("zzz");
  const typed = expect(editorText(page));
  await (readOnly ? typed.not : typed).toContainText("zzz");
}

/** Clicks „Prüfen“ and expects a result for a program that prints `output`. */
async function expectGraded(page: Page, output: string): Promise<void> {
  const [graded] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith("/grade")),
    page.getByRole("button", { name: /^Prüfen/ }).first().click(),
  ]);
  expect(((await graded.json()) as { stdout: string }).stdout).toContain(output);
}

/** Types a text whose save is held back until the returned function is called. */
async function typeWithoutSaving(page: Page, text: string): Promise<() => void> {
  const hold = Promise.withResolvers<void>();
  await page.route(
    /\/files\/\d+$/,
    async (route) => {
      await hold.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const saving = page.waitForRequest((req) => req.method() === "PUT");
  await editorText(page).fill(text);
  await saving;
  return hold.resolve;
}

/** Types into the open file and waits until the server has stored it. */
async function typeAndSave(page: Page, text: string): Promise<void> {
  const saved = page.waitForResponse((res) => res.request().method() === "PUT");
  await editorText(page).fill(text);
  expect((await saved).status()).toBe(200);
  await expect(
    page.getByRole("contentinfo", { name: "Statusleiste" }).getByText("Gespeichert"),
  ).toBeVisible();
}

test.describe("Read-only files and hidden tests (#186)", () => {
  test("teacher chooses per file what learners may do", async ({ page }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /Dev-Login/i }).first().click();
    await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
    const courseTitle = uniqueName("Kurs Dateien");
    await page.getByPlaceholder(/^Kurstitel/).fill(courseTitle);
    await page.getByRole("button", { name: "Kurs anlegen", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: courseTitle })).toBeVisible();
    await page.getByRole("button", { name: "Kurs / Aufgabe anlegen" }).click();
    await page.getByPlaceholder(/^Aufgabentitel/).fill("Doppelt");
    await page.getByLabel("Modultyp").selectOption("java");
    await page.getByRole("button", { name: "Aufgabe erstellen" }).click();

    const editor = page.getByRole("region", { name: "Aufgabe bearbeiten" });
    const rows = [
      { path: "Main.java", content: OWN, mode: null },
      { path: "Zahl.java", content: GIVEN, mode: "Schreibgeschützt" },
      { path: "GeheimTest.java", content: HIDDEN, mode: "Versteckter Test" },
    ];
    for (const [index, row] of rows.entries()) {
      await editor.getByRole("button", { name: "Datei hinzufügen" }).click();
      await editor.getByLabel(`Name der Startdatei ${index + 1}`).fill(row.path);
      await editor.getByLabel(`Inhalt der Startdatei ${index + 1}`).fill(row.content);
      const access = editor.getByLabel(`Zugriff auf Startdatei ${index + 1}`);
      await expect(access).toHaveValue("editable");
      if (row.mode !== null) {
        await access.selectOption({ label: row.mode });
      }
    }
    await expect(editor.getByText(/Lernende sehen nur, ob sie den Test bestehen/)).toBeVisible();
    await assertNoHorizontalOverflow(page, "file access in the assignment editor");

    // Learners would have nothing to edit; the editor says so without asking the server.
    const patches: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "PATCH") {
        patches.push(req.url());
      }
    });
    const nothingToEdit = editor.getByText(/keine \.java-Datei zum Bearbeiten: „Main\.java“/);
    const ownAccess = editor.getByLabel("Zugriff auf Startdatei 1");
    await ownAccess.selectOption({ label: "Schreibgeschützt" });
    await expect(nothingToEdit).toHaveCount(1);
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(nothingToEdit).toHaveCount(2);
    expect(patches).toEqual([]);
    await ownAccess.selectOption({ label: "Bearbeitbar" });
    await expect(editor.getByText(/beim ersten Öffnen/)).toBeVisible();

    // A test that checks nothing would always count as passed.
    const hiddenContent = editor.getByLabel("Inhalt der Startdatei 3");
    await hiddenContent.fill("class GeheimTest {}");
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor.getByText(/„GeheimTest\.java“ prüft nichts/)).toBeVisible();
    await hiddenContent.fill(HIDDEN);
    await editor.getByRole("button", { name: "Speichern" }).click();
    await expect(editor).toHaveCount(0);

    await page.getByRole("button", { name: "Doppelt bearbeiten" }).click();
    await expect(editor.getByLabel("Zugriff auf Startdatei 1")).toHaveValue("editable");
    await expect(editor.getByLabel("Zugriff auf Startdatei 2")).toHaveValue("readonly");
    await expect(editor.getByLabel("Zugriff auf Startdatei 3")).toHaveValue("hidden");
    expect(pageErrors).toEqual([]);
  });

  test("learner reads the given class, never sees the hidden test, and is checked by it", async ({
    page,
    request,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    const { slug } = await createAssignment(request, [
      { path: "Zahl.java", content: GIVEN, mode: "readonly" },
      { path: "Main.java", content: OWN },
      { path: "GeheimTest.java", content: HIDDEN, mode: "hidden" },
    ]);
    const bodies: Promise<string>[] = [];
    page.on("response", (res) => {
      if (res.url().includes("/api/v2/")) {
        bodies.push(res.text().catch(() => ""));
      }
    });
    await openAsStudent(page, slug, "anna");

    // The first editable file is open, although a read-only one comes first.
    const tabs = page.getByRole("tablist", { name: "Java-Projektdateien" });
    await expect(tabs.getByRole("tab")).toHaveCount(2);
    await expect(tabs.getByRole("tab", { name: "Main.java" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("button", { name: /umbenennen/i })).toBeVisible();

    await tabs.getByRole("tab", { name: "Zahl.java schreibgeschützt" }).click();
    const notice = page.getByRole("note", { name: "Schreibgeschützte Datei" });
    await expect(notice).toContainText("Du kannst die Datei lesen, aber nicht ändern.");
    await expect(editorText(page)).toContainText("int wert = 21");
    await expectReadOnly(page, true);
    await expect(page.getByRole("button", { name: /umbenennen/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /löschen/i })).toHaveCount(0);
    await assertNoHorizontalOverflow(page, "read-only Java file");

    await notice.getByRole("button", { name: "Zu meiner Datei" }).click();
    await expect(notice).toHaveCount(0);
    await expectReadOnly(page, false);

    await editorText(page).fill(OWN);
    const check = page.getByRole("button", { name: /^Prüfen/ }).first();
    await check.click();
    await expect(page.getByText(/Versteckter Test #1/)).toBeVisible({ timeout: 20_000 });
    await editorText(page).fill(OWN.replace("return n;", "return 2 * n;"));
    const [graded] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/grade")),
      check.click(),
    ]);
    expect(((await graded.json()) as { passed: boolean }).passed).toBe(true);

    expect(await page.content()).not.toMatch(/GeheimTest|verborgeneProbe/);
    expect((await Promise.all(bodies)).join("\n")).not.toMatch(/GeheimTest|verborgeneProbe/);
    await assertZeroBrowserStorage(page);
    expect(pageErrors).toEqual([]);
  });

  test("a changed read-only file reaches partners while they work together", async ({
    page,
    request,
  }) => {
    const own = { path: "Main.java", content: OWN };
    const { slug, change } = await createAssignment(request, [
      own,
      { path: "Zahl.java", content: GIVEN, mode: "readonly" },
    ]);
    await openAsStudent(page, slug);
    await expect(editorText(page)).toContainText("doppelt");
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
    const joined = page.waitForResponse((res) => /\/files\/\d+\/state\?/.test(res.url()));
    await page.getByText("Partnerarbeit starten / beitreten").click();
    await joined;
    await expect(page.getByText("Synchron", { exact: true }).first()).toBeVisible();
    await editorText(page).fill(OWN.replace("doppelt", "gemeinsam"));

    // Nothing is clicked: the server tells the open page.
    await change([own, { path: "Zahl.java", content: "class Zahl { int neu; }", mode: "readonly" }]);
    await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "geändert: „Zahl.java“",
    );
    await expect(editorText(page)).toContainText("gemeinsam");
    await page.getByRole("tab", { name: /Zahl\.java/ }).click();
    await expect(editorText(page)).toContainText("int neu");

    await change([own, { path: "Zahl.java", content: "class Zahl { int nochmal; }", mode: "readonly" }]);
    await expect(editorText(page)).toContainText("int nochmal");
    await expectReadOnly(page, true);
  });

  test("the save status settles when a file is locked before its text was saved", async ({
    page,
    request,
  }) => {
    const main = { path: "Main.java", content: OWN };
    const counter = { path: "Zahl.java", content: GIVEN };
    const { slug, change } = await createAssignment(request, [main, counter]);
    await openAsStudent(page, slug);
    await expect(editorText(page)).toContainText("doppelt");
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
    const joined = page.waitForResponse((res) => /\/files\/\d+\/state\?/.test(res.url()));
    await page.getByText("Partnerarbeit starten / beitreten").click();
    await joined;
    await expect(page.getByText("Synchron", { exact: true }).first()).toBeVisible();

    const statusBar = page.getByRole("contentinfo", { name: "Statusleiste" });

    // Changes a file that is not open; the lock reaches the server before the new text.
    let release: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/collab\/files\/\d+\/updates$/, async (route) => {
      await isLocked;
      await route.continue();
    });
    await editorText(page).press("ControlOrMeta+Shift+f");
    await page.getByRole("button", { name: /^Ganzes Projekt/ }).click();
    await page.getByLabel("Suchbegriff").fill("wert");
    await page.getByLabel("Ersetzen durch").fill("inhalt");
    await page.getByRole("button", { name: /^Alle ersetzen/ }).click();
    await expect(statusBar.getByText("Speichert…")).toBeVisible();
    await change([main, { ...counter, mode: "readonly" }]);
    release();

    await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "Dein Text aus „Zahl.java“ liegt jetzt in „Zahl.java.eigene-fassung.txt“.",
    );
    await expect(statusBar.getByText("Gespeichert")).toBeVisible();
  });

  test("a file that is locked during pair work leaves the own text unmixed, if necessary later", async ({
    page,
    request,
  }) => {
    const own = { path: "loesung.py", content: "# Deine Lösung\n" };
    const { slug, change } = await createAssignment(
      request,
      [{ path: "main.py", content: "print('Vorlage')\n" }, own],
      "python",
    );
    await openAsStudent(page, slug);
    await expect(editorText(page)).toContainText("Vorlage");
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
    await page.getByText("Partnerarbeit starten / beitreten").click();
    await expect(page.getByText("Synchron", { exact: true }).first()).toBeVisible();

    // The lock reaches the server before the new text, and storing the copy fails at first.
    const isLocked = Promise.withResolvers<void>();
    await page.route(/\/collab\/files\/\d+\/updates$/, async (route) => {
      await isLocked.promise;
      await route.continue();
    });
    let failures = 0;
    await page.route(/\/workspaces\/\d+\/files$/, (route) => {
      failures += 1;
      return route.fulfill({ status: 503, json: {} });
    });
    await editorText(page).fill("print('mein Text')\n");
    await change([{ path: "main.py", content: "print('fertig')\n", mode: "readonly" }, own]);
    isLocked.resolve();
    const notice = page.getByRole("status", { name: "Hinweis zu Aufgabendateien" });
    await expect(notice).toContainText("wähle „Erneut speichern“");
    await expect(editorText(page)).toHaveText("print('mein Text')");
    // Once after the message of the lock and once after the refused text.
    await expect.poll(() => failures).toBe(2);

    await page.unroute(/\/workspaces\/\d+\/files$/);
    await page.getByRole("button", { name: "Erneut speichern" }).first().click();
    await expect(notice).toContainText(
      "Dein Text aus „main.py“ liegt jetzt in „main.py.eigene-fassung.txt“.",
    );
    await expect(editorText(page)).toHaveText("print('fertig')");
    await page.getByRole("tab", { name: "Projektdateien" }).click();
    await page.getByRole("button", { name: "main.py.eigene-fassung.txt" }).click();
    await expect(editorText(page)).toHaveText("print('mein Text')");
  });

  test("text survives when the teacher locks the file while a learner is typing", async ({
    page,
    request,
  }) => {
    const { slug, change } = await createAssignment(
      request,
      [{ path: "main.py", content: "print('Vorlage')\n" }],
      "python",
    );
    await openAsStudent(page, slug, "ben");
    await expect(editorText(page)).toContainText("Vorlage");

    // Not saved yet: the lock reaches the server first.
    const release = await typeWithoutSaving(page, "print('mein Text')\n");
    await change([
      { path: "main.py", content: "print('fertig')\n", mode: "readonly" },
      { path: "loesung.py", content: "# Deine Lösung\n" },
    ]);
    release();

    await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "Dein Text aus „main.py“ liegt jetzt in „main.py.eigene-fassung.txt“.",
    );
    await expect(editorText(page)).toContainText("fertig");
    await expectReadOnly(page, true);
    await expect(page.getByText("Erneut speichern")).toHaveCount(0);

    // A read-only program can still be run.
    await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
    await expect(page.getByLabel(/Konsole|Ausgabe/).getByText("fertig").first()).toBeVisible();

    await page
      .getByRole("note", { name: "Schreibgeschützte Datei" })
      .getByRole("button", { name: "Zu meiner Datei" })
      .click();
    await expect(editorText(page)).toContainText("Deine Lösung");

    // The new file arrived together with the rescue and can be used at once.
    await typeAndSave(page, "print('weiter')\n");
    await expectGraded(page, "weiter");

    // Everything is still there after opening the task again.
    await openAsStudent(page, slug, "ben");
    await expect(editorText(page)).toContainText("weiter");
    await page.getByRole("tab", { name: "Projektdateien" }).click();
    await page.getByRole("button", { name: "main.py.eigene-fassung.txt" }).click();
    await expect(editorText(page)).toContainText("mein Text");
  });

  for (const noticed of ["on coming back to the tab", "on comparing the versions"] as const) {
    test(`a web file that is locked during a conflict leaves the own version as a file (${noticed})`, async ({
      page,
      request,
    }) => {
      const page1 = { path: "index.html", content: "<h1>Seite</h1>" };
      const { slug, change } = await createAssignment(
        request,
        [page1, { path: "style.css", content: "h1 {}" }],
        "web",
      );
      await openAsStudent(page, slug);
      await page.route(/\/files\/\d+$/, (route) =>
        route.fulfill({
          status: 409,
          json: {
            outcome: "conflict",
            version: 9,
            serverVersion: 9,
            serverContent: "h1 { color: red; }",
            contentSha256: "a".repeat(64),
            showcaseOptOut: false,
          },
        }),
      );
      await page.getByRole("tab", { name: "style.css" }).click();
      await expect(editorText(page)).toHaveText("h1 {}");
      await editorText(page).fill("h1 { /* eigene Arbeit */ }");
      const conflict = page.getByRole("dialog", { name: /^Zwei Fassungen von/ });
      await expect(conflict).toBeVisible();

      const lockFile = () =>
        change([page1, { path: "style.css", content: "h1 { margin: 0; }", mode: "readonly" }]);
      if (noticed === "on coming back to the tab") {
        await lockFile();
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      } else {
        await page.keyboard.press("Escape");
        await lockFile();
        await page.unroute(/\/files\/\d+$/);
        await page.getByRole("button", { name: "Fassungen vergleichen" }).click();
      }
      await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
        "Dein Text aus „style.css“ liegt jetzt in „style.css.eigene-fassung.txt“.",
      );
      await expect(conflict).toHaveCount(0);
      await expect(editorText(page)).toHaveText("h1 { margin: 0; }");
      await page.getByRole("tab", { name: "style.css.eigene-fassung.txt" }).click();
      await expect(editorText(page)).toHaveText("h1 { /* eigene Arbeit */ }");
    });
  }

  test("a file that is locked while leaving does not hide the conflict of another one", async ({
    page,
    request,
  }) => {
    const { slug, change } = await createAssignment(request, [
      { path: "Main.java", content: "class Main {}\n" },
      { path: "Hilfe.java", content: "class Hilfe {}\n" },
    ]);
    await openAsStudent(page, slug);
    await page.route(/\/files\/\d+$/, (route) =>
      route.request().postData()?.includes("eigene Arbeit")
        ? route.fulfill({
            status: 409,
            json: {
              outcome: "conflict",
              version: 9,
              serverVersion: 9,
              serverContent: "class Main { /* anderes Gerät */ }\n",
              contentSha256: "a".repeat(64),
              showcaseOptOut: false,
            },
          })
        : route.fallback(),
    );
    await editorText(page).fill("class Main { /* eigene Arbeit */ }\n");
    await page.getByRole("dialog").getByRole("button", { name: "Später entscheiden" }).last().click();

    // Coming back to the tab fetches the files again; the answer arrives while the task is left.
    const refresh = Promise.withResolvers<void>();
    await page.route(/\/workspaces\/\d+$/, async (route) => {
      await refresh.promise;
      await route.continue();
    });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.getByRole("tab", { name: "Hilfe.java" }).click();
    const release = await typeWithoutSaving(page, "class Hilfe { int x; }\n");
    await change([
      { path: "Main.java", content: "class Main {}\n" },
      { path: "Hilfe.java", content: "class Hilfe {}\n", mode: "readonly" },
    ]);
    await page.getByRole("button", { name: "Startseite", exact: true }).click();
    refresh.resolve();
    await expect(page.getByRole("alert", { name: "Noch nicht gespeichert" })).toContainText(
      "an anderer Stelle geändert",
    );
    release();
    await page.getByRole("tab", { name: "Main.java" }).click();
    await expect(editorText(page)).toContainText("eigene Arbeit");
  });

  test("learners whose program was taken over can go on in the new file", async ({
    page,
    request,
  }) => {
    const { slug, change } = await createAssignment(
      request,
      [{ path: "main.py", content: "print('Vorlage')\n" }],
      "python",
    );
    await openAsStudent(page, slug, "clara");
    await expect(editorText(page)).toContainText("Vorlage");
    const saved = page.waitForResponse((res) => res.request().method() === "PUT" && res.ok());
    await editorText(page).fill("print('mein Text')\n");
    await saved;
    await change([
      { path: "main.py", content: "print('fertig')\n", mode: "readonly" },
      { path: "loesung.py", content: "print('weiter')\n" },
    ]);
    // Checking works although the open file is no program any more.
    await expectGraded(page, "weiter");
    await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "Dein Text aus „main.py“ liegt jetzt in „main.py.eigene-fassung.txt“.",
    );
    await expect(editorText(page)).toContainText("mein Text");

    await openAsStudent(page, slug, "clara");
    await expect(editorText(page)).toContainText("weiter");
    await expectReadOnly(page, false);
    await editorText(page).fill("print('geschafft')\n");
    await page.getByRole("button", { name: "Ausführen", exact: true }).first().click();
    await expect(page.getByLabel(/Konsole|Ausgabe/).getByText("geschafft").first()).toBeVisible();
  });

  test("a file unlocked in the same change as a rescue can be edited at once", async ({
    page,
    request,
  }) => {
    const main = { path: "Main.java", content: OWN };
    const counter = { path: "Zahl.java", content: GIVEN };
    const { slug, change } = await createAssignment(request, [
      main,
      { ...counter, mode: "readonly" },
      { path: "Alt.java", content: "class Alt {}", mode: "readonly" },
    ]);
    await openAsStudent(page, slug);
    await expect(editorText(page)).toContainText("doppelt");
    const release = await typeWithoutSaving(page, OWN.replace("doppelt", "meins"));
    await change([{ ...main, mode: "readonly" }, { ...counter, content: "class Zahl { int frei; }" }]);
    release();

    await expect(page.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "liegt jetzt in „Main.java.eigene-fassung.txt“",
    );
    const tabs = page.getByRole("tablist", { name: "Java-Projektdateien" });
    await expect(tabs.getByRole("tab", { name: "Alt.java" })).toHaveCount(0);
    await tabs.getByRole("tab", { name: "Zahl.java" }).click();
    await expect(editorText(page)).toContainText("int frei");
    await typeAndSave(page, "class Zahl { int benutzt; }");
    await tabs.getByRole("tab", { name: "Main.java.eigene-fassung.txt" }).click();
    await expect(editorText(page)).toContainText("meins");
    await typeAndSave(page, "nur eine Notiz");

    await openAsStudent(page, slug);
    await tabs.getByRole("tab", { name: "Zahl.java" }).click();
    await expect(editorText(page)).toContainText("int benutzt");
  });

  test("„Prüfen“ checks the program next to an open level and gives no verdict without tests", async ({
    page,
  }) => {
    const { slug } = await createAssignment(
      page.request,
      [
        { path: "level.grid.json", content: "{}" },
        { path: "main.py", content: "print(1 / 0)\n" },
      ],
      "python",
    );
    await page.setViewportSize(VIEWPORTS.laptop);
    await openAsStudent(page, slug);
    // The level comes first, but learners start in the program.
    await expect(editorText(page)).toContainText("print(1 / 0)");
    await page.getByRole("tab", { name: "Projektdateien" }).click();
    await page.getByRole("button", { name: "level.grid.json" }).click();
    await expect(editorText(page)).toHaveText("{}");

    const check = page.getByRole("button", { name: /^Prüfen/ }).first();
    const result = page.getByRole("region", { name: "Prüfergebnis" });
    await check.click();
    await expect(result).toContainText("Dein Programm bricht mit einem Fehler ab.");
    await result.getByRole("button", { name: "main.py:1" }).click();
    // Wait for the jump: it would end the selection that `fill` makes below.
    await expect(jumpLine(page)).toHaveText("print(1 / 0)");
    await expect(editorText(page)).toBeFocused();

    await typeAndSave(page, "f = lambda n: f(n + 1)\nf(0)");
    await check.click();
    await expect(result).toContainText("Zu viele Funktionsaufrufe stecken ineinander.");

    await typeAndSave(page, "print(1)");
    await check.click();
    await expect(result).toContainText("Nicht bewertet");
    await expect(result).toContainText("Hier sind keine Tests hinterlegt.");
    await expect(result).not.toContainText(/bestanden/i);
  });

  test("typing after the jump to an error is undone in that file only", async ({ page }) => {
    const { slug } = await createAssignment(
      page.request,
      [
        { path: "main.py", content: "print(1)\nprint(2)\nprint(1 / 0)\nprint(4)" },
        { path: "notiz.py", content: "# Notiz" },
      ],
      "python",
    );
    await page.setViewportSize(VIEWPORTS.laptop);
    await openAsStudent(page, slug);
    const lines = page.locator(".cm-line");
    const main = ["print(1)", "print(2)", "print(1 / 0)", "print(4)"];
    await expect(lines).toHaveText(main);
    await page.getByRole("tab", { name: "Projektdateien" }).click();
    const openFile = (name: string) => page.getByRole("button", { name, exact: true }).click();
    // Leaves an undo step and the cursor at the end of the program.
    await editorText(page).press("ControlOrMeta+End");
    await page.keyboard.insertText("  # Ende");
    const edited = [...main.slice(0, 3), "print(4)  # Ende"];
    await expect(lines).toHaveText(edited);
    await page.getByRole("button", { name: /^Prüfen/ }).first().click();
    const link = page
      .getByRole("region", { name: "Prüfergebnis" })
      .getByRole("button", { name: "main.py:3" });
    await expect(link).toBeVisible();
    await openFile("notiz.py");
    await expect(lines).toHaveText(["# Notiz"]);
    await editorText(page).press("ControlOrMeta+End");
    await page.keyboard.insertText(" zwei");
    await expect(lines).toHaveText(["# Notiz zwei"]);

    await link.click();
    await expect(jumpLine(page)).toHaveText("print(1 / 0)");
    await expect(editorText(page)).toBeFocused();
    await page.keyboard.type("x = 5; ");
    await expect(lines).toHaveText([edited[0]!, edited[1]!, "x = 5; print(1 / 0)", edited[3]!]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(lines).toHaveText(edited);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(lines).toHaveText(main);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(lines).toHaveText(main);

    // The other file still has its own step and its cursor.
    await openFile("notiz.py");
    await expect(lines).toHaveText(["# Notiz zwei"]);
    await editorText(page).focus();
    await page.keyboard.insertText("!");
    await expect(lines).toHaveText(["# Notiz zwei!"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(lines).not.toHaveText(["# Notiz zwei!"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(lines).toHaveText(["# Notiz"]);
  });

  for (const action of ["types", "clicks"] as const) {
    test(`the jump to an error leaves the cursor alone once someone ${action}`, async ({ page }) => {
      const { slug } = await createAssignment(
        page.request,
        [
          { path: "main.py", content: "print(1)\nprint(2)\nprint(1 / 0)\nprint(4)\n" },
          { path: "notiz.py", content: "# Notiz" },
        ],
        "python",
      );
      await page.setViewportSize(VIEWPORTS.laptop);
      await openAsStudent(page, slug, action === "types" ? "anna" : undefined);
      await expect(editorText(page)).toContainText("print(1 / 0)");
      await page.getByRole("button", { name: /^Prüfen/ }).first().click();
      const link = page
        .getByRole("region", { name: "Prüfergebnis" })
        .getByRole("button", { name: "main.py:3" });
      await expect(link).toBeVisible();
      await page.getByRole("tab", { name: "Projektdateien" }).click();
      await page.getByRole("button", { name: "notiz.py" }).click();
      await expect(editorText(page)).toHaveText("# Notiz");

      if (action === "types") {
        // A slow device: the next picture takes a while.
        await page.evaluate(() => {
          const nextFrame = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) =>
            window.setTimeout(() => nextFrame(callback), 400);
        });
        await link.click();
        await expect(editorText(page)).toContainText("print(1 / 0)");
        await editorText(page).press("ControlOrMeta+End");
        await page.keyboard.type("fertig = True", { delay: 60 });
        await expect(editorText(page)).toHaveText(
          "print(1)print(2)print(1 / 0)print(4)fertig = True",
        );
      } else {
        // The click comes together with the other file, before the browser paints it.
        await page.evaluate(() => {
          new MutationObserver((_changes, observer) => {
            const shown = document.querySelector('button[aria-current="page"]');
            if (shown?.textContent?.includes("main.py") === true) {
              observer.disconnect();
              document
                .querySelector(".cm-content")!
                .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
            }
          }).observe(document.body, { attributes: true, childList: true, subtree: true });
        });
        await link.click();
        await expect(editorText(page)).toContainText("print(1 / 0)");
        await waitForLayoutSettle(page);
        await expect(editorText(page)).not.toBeFocused();
      }
      await expect(jumpLine(page)).toHaveCount(0);
    });
  }

  test("a text next to the blocks replaces the stage on a phone", async ({ page }) => {
    const { slug } = await createAssignment(
      page.request,
      [
        { path: "HINWEISE.md", content: "Bitte lesen." },
        { path: "program.blocks.json", content: "{}" },
      ],
      "blocks",
    );
    await page.setViewportSize(VIEWPORTS.phonePortrait);
    await openAsStudent(page, slug);
    const openFile = async (name: string) => {
      await page.getByRole("button", { name: "Seitenleiste öffnen" }).first().click();
      await page.getByRole("tab", { name: "Projektdateien" }).click();
      await page.getByRole("button", { name }).last().click();
      await page.getByRole("button", { name: "Seitenleiste schließen" }).last().click();
    };
    const stage = page.getByRole("tab", { name: "Bühne" }).first();
    await stage.click();
    await expect(stage).toHaveAttribute("aria-selected", "true");

    await openFile("HINWEISE.md");
    const text = page.getByRole("region", { name: "Textdatei HINWEISE.md" });
    await expect(text.getByText("Bitte lesen.")).toBeVisible();

    await openFile("program.blocks.json");
    await expect(text).toHaveCount(0);
    await stage.click();
    await expect(stage).toHaveAttribute("aria-selected", "true");
  });
});
