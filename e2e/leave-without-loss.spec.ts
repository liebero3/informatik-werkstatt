import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  SAVE_URL,
  editorText,
  openNewAssignment,
  signInWithCookie,
  statusBar,
  typeAtStart,
} from "./save-helpers.js";
import { VIEWPORTS, assertNoHorizontalOverflow, assertZeroBrowserStorage } from "./helpers.js";

const conflictDialog = (page: Page) => page.getByRole("dialog", { name: /^Zwei Fassungen von/ });
const saveState = (page: Page, text: string) => statusBar(page).getByText(text, { exact: true });

/** The workspace of an assignment as another device of the same account sees it. */
async function otherDevice(page: Page, title: string, role: "student" | "teacher" = "student") {
  const login = await page.request.post("/api/v2/auth/dev-login", {
    data: { role, username: `demo-${role}`, mode: "bearer" },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  const workspaces = (await (await page.request.get("/api/v2/workspaces", { headers })).json()) as {
    id: string;
    title: string;
  }[];
  const url = `/api/v2/workspaces/${workspaces.find((w) => w.title === title)!.id}`;
  const readFiles = async () =>
    (
      (await (await page.request.get(url, { headers })).json()) as {
        files: { id: string; path: string; content: string; version: number }[];
      }
    ).files;
  return {
    id: url.split("/").pop()!,
    readFiles,
    save: async (content: string, path?: string) => {
      const file = (await readFiles()).find((f) => path === undefined || f.path === path);
      const response = await page.request.put(`${url}/files/${file!.id}`, {
        headers,
        data: {
          content,
          expectedVersion: file!.version,
          clientSessionId: `other-device-${Date.now()}`,
          clientSeq: 1,
          isKeepalive: false,
        },
      });
      expect(response.status()).toBe(200);
    },
    readSnapshots: async () => {
      const list = (await (await page.request.get(`${url}/snapshots`, { headers })).json()) as {
        snapshots: { id: string; label?: string; message?: string }[];
      };
      return Promise.all(
        list.snapshots.map(async ({ id }) =>
          (await page.request.get(`${url}/snapshots/${id}`, { headers })).text(),
        ),
      );
    },
  };
}

/** Makes every save of this page fail, also the ones it sends while it is being closed. */
async function cutConnectionForSaves(page: Page): Promise<() => Promise<void>> {
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) =>
      init?.method === "PUT" && "savesFail" in window
        ? Promise.reject(new TypeError("Failed to fetch"))
        : realFetch(input, init);
  });
  return () => page.evaluate(() => void Object.assign(window, { savesFail: true }));
}

/** Closes the tab without being asked and opens the task again in a new one. */
async function reopenInNewTab(
  page: Page,
  url = page.url(),
  account = "Dev: Schüler",
): Promise<Page> {
  const context = page.context();
  await page.close();
  const next = await context.newPage();
  await next.goto(url);
  await next.getByRole("button", { name: account, exact: true }).click();
  await expect(editorText(next)).toContainText("start");
  return next;
}

async function openHistory(page: Page): Promise<Locator> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Befehl suchen" }).fill("Verlauf");
  await page.keyboard.press("Enter");
  const history = page.getByRole("dialog", { name: /Verlauf/ });
  await expect(history).toBeVisible();
  return history;
}

test.describe("No way out of a task loses text", () => {
  test("text typed without a connection is back after closing the tab, but only for its author", async ({ page }) => {
    const cutConnection = await cutConnectionForSaves(page);
    const title = await openNewAssignment(page, "start = 1\n");
    await cutConnection();
    await typeAtStart(page, "OFFLINE");
    await expect(saveState(page, "Speicherfehler")).toBeVisible();

    const url = page.url();
    const { id } = await otherDevice(page, title);
    const teacher = await reopenInNewTab(page, `/app/workspace/${id}`, "Dev: Lehrkraft");
    await expect(editorText(teacher)).not.toContainText("OFFLINE");

    const next = await reopenInNewTab(teacher, url);
    await expect(editorText(next)).toContainText("OFFLINEstart");
    await expect(next.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toContainText(
      "Er ist jetzt wieder da.",
    );
    await expect(saveState(next, "Gespeichert")).toBeVisible();
    expect((await (await otherDevice(next, title)).readFiles())[0]!.content).toBe("OFFLINEstart = 1\n");

    const third = await reopenInNewTab(next);
    await expect(editorText(third)).toContainText("OFFLINEstart");
    await expect(third.getByRole("status", { name: "Hinweis zu Aufgabendateien" })).toHaveCount(0);
  });

  test("text of a finished exam can be handed in again after a failed attempt", async ({ page }) => {
    const cutConnection = await cutConnectionForSaves(page);
    const title = await openNewAssignment(page, "start = 1\n");
    await cutConnection();
    await typeAtStart(page, "KLAUSUR");
    await expect(saveState(page, "Speicherfehler")).toBeVisible();

    const { id } = await otherDevice(page, title);
    await page.context().route(/\/api\/v2\/workspaces\/\d+$/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), frozen: true } });
    });
    let isOnline = false;
    await page.context().route(SAVE_URL, (route) =>
      isOnline
        ? route.fulfill({
            status: 423,
            json: {
              outcome: "exam_late_save",
              version: 1,
              contentSha256: "0".repeat(64),
              showcaseOptOut: false,
            },
          })
        : route.fulfill({ status: 403 }),
    );
    const next = await reopenInNewTab(page, `/app/workspace/${id}`);
    const again = statusBar(next).getByRole("button", { name: "Erneut speichern" });
    await expect(again).toBeVisible();
    await next.getByRole("button", { name: "Startseite", exact: true }).click();
    const question = next.getByRole("alert", { name: "Noch nicht gespeichert" });
    await expect(question).toBeVisible();
    isOnline = true;
    await again.click();
    await expect(saveState(next, "Klausur eingefroren")).toBeVisible();
    await expect(question).toHaveCount(0);
  });

  test("a conflict shows both versions, survives the tab and keeps the own one", async ({
    page,
  }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    const other = await otherDevice(page, title);
    await other.save("anderes_geraet = 1\nstart = 1\n");
    await typeAtStart(page, "HIER");
    await expect(conflictDialog(page).locator("mark")).toHaveText([
      "HIERstart = 1",
      "anderes_geraet = 1",
      "start = 1",
    ]);
    await page.keyboard.press("Escape");
    await expect(conflictDialog(page)).toHaveCount(0);
    await expect(editorText(page)).toContainText("HIERstart");

    const question = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    await (await question).dismiss();

    const next = await reopenInNewTab(page);
    await expect(conflictDialog(next)).toContainText(/Deine Fassung hier · \d\d:\d\d Uhr/);
    await conflictDialog(next).getByRole("button", { name: "Meine Fassung behalten" }).click();
    await expect(conflictDialog(next)).toHaveCount(0);
    await expect(saveState(next, "Gespeichert")).toBeVisible();
    await expect(editorText(next)).toContainText("HIERstart");
    expect((await other.readFiles())[0]!.content).toBe("HIERstart = 1\n");
    expect((await other.readSnapshots()).join()).toContain("anderes_geraet");
  });

  test("taking the other version can keep the own text as a copy", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    const other = await otherDevice(page, title);
    await other.save("ANDERS\n");
    await typeAtStart(page, "HIER");
    await conflictDialog(page).getByRole("button", { name: "Später entscheiden" }).last().click();
    const history = await openHistory(page);
    await expect(history.getByText("Entscheide zuerst mit „Fassungen vergleichen“")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(history).toHaveCount(0);

    // Typing on does not end the conflict, and the comparison opens without a connection as well.
    await page.route(SAVE_URL, (route) => route.abort("internetdisconnected"));
    await typeAtStart(page, "MEHR");
    await expect(saveState(page, "Konflikt")).toBeVisible();
    // On a phone there is no status bar.
    await page.setViewportSize(VIEWPORTS.smallPhone);
    await assertNoHorizontalOverflow(page, "conflict banner");
    await page.getByRole("button", { name: "Fassungen vergleichen" }).click();
    await expect(conflictDialog(page)).toContainText("MEHRHIERstart");
    await assertNoHorizontalOverflow(page, "conflict dialog");
    await page.keyboard.press("Escape");
    await page.setViewportSize(VIEWPORTS.desktop);
    await statusBar(page).getByRole("button", { name: "Fassungen vergleichen" }).click();
    await page.unroute(SAVE_URL);
    await conflictDialog(page).getByRole("button", { name: /meine als Kopie/ }).click();
    await expect(conflictDialog(page)).toHaveCount(0);
    await expect(editorText(page)).toContainText("ANDERS");
    await typeAtStart(page, "WEITER");
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    const contents = (await other.readFiles()).map((file) => file.content);
    expect(contents.sort()).toEqual(["MEHRHIERstart = 1\n", "WEITERANDERS\n"]);
  });

  test("the question before leaving follows a decision about the conflict", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    await (await otherDevice(page, title)).save("ANDERS\n");
    await typeAtStart(page, "HIER");
    await conflictDialog(page).getByRole("button", { name: "Später entscheiden" }).last().click();
    await page.getByRole("button", { name: "Startseite", exact: true }).click();
    const question = page.getByRole("alert", { name: "Noch nicht gespeichert" });
    await expect(question).toContainText("an anderer Stelle geändert");

    await page.route(SAVE_URL, (route) => route.fulfill({ status: 403 }));
    await question.getByRole("button", { name: "Fassungen vergleichen" }).click();
    await conflictDialog(page).getByRole("button", { name: "Meine Fassung behalten" }).click();
    await expect(saveState(page, "Speicherfehler")).toBeVisible();
    await expect(question).toContainText("noch nicht gespeichert");
    await page.unroute(SAVE_URL);
    await question.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page).toHaveURL(/\/app$/);
  });

  test("a snapshot is refused while the text on the screen is not saved", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    await page.route(SAVE_URL, (route) => route.fulfill({ status: 503 }));
    await typeAtStart(page, "SEHRWICHTIG");
    const history = await openHistory(page);
    const name = history.getByLabel("Name für neuen manuellen Stand");
    await name.fill("Fertig");
    await name.press("Enter");
    await expect(history.getByRole("alert")).toContainText(
      "Stand nicht gesichert: Dein Text ist noch nicht gespeichert.",
    );
    await expect(name).toHaveValue("Fertig");
    const other = await otherDevice(page, title);
    expect((await other.readSnapshots()).join()).not.toContain("Fertig");

    // An old refusal is gone when the history is opened again.
    await page.keyboard.press("Escape");
    await expect(history).toHaveCount(0);
    await openHistory(page);
    await expect(history).toBeVisible();
    await expect(history.getByRole("alert")).toHaveCount(0);
    await name.fill("Fertig");
    await page.unroute(SAVE_URL);
    await name.press("Enter");
    await expect(name).toHaveValue("");
    await expect(history.getByRole("alert")).toHaveCount(0);
    expect((await other.readSnapshots()).join()).toContain("SEHRWICHTIG");
  });

  test("text typed while an older state is being restored is not replaced", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    await typeAtStart(page, "VORHER");
    await expect(saveState(page, "Gespeichert")).toBeVisible();

    const restored = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    await page.route(/\/restore$/, async (route) => {
      const response = await route.fetch();
      restored.resolve();
      await answer.promise;
      await route.fulfill({ response });
    });
    const history = await openHistory(page);
    await history.getByRole("button", { name: "Wiederherstellen", exact: true }).click();
    await history.getByRole("button", { name: "Jetzt wiederherstellen" }).click();
    await restored.promise;
    await page.keyboard.press("Escape");
    await expect(history).toHaveCount(0);
    await typeAtStart(page, "WAEHRENDDESSEN");
    answer.resolve();

    await expect(conflictDialog(page).locator("mark")).toHaveText([
      "WAEHRENDDESSENVORHERstart = 1",
      "start = 1",
    ]);
    await conflictDialog(page).getByRole("button", { name: "Meine Fassung behalten" }).click();
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    await expect(editorText(page)).toContainText("WAEHRENDDESSENVORHERstart");
    const other = await otherDevice(page, title);
    expect((await other.readFiles())[0]!.content).toBe("WAEHRENDDESSENVORHERstart = 1\n");
  });

  test("closing a free workshop asks as soon as something was typed", async ({ page }) => {
    const untouched = await page.context().newPage();
    await untouched.goto("/app/werkstatt/python");
    await expect(editorText(untouched)).toBeVisible();
    const closed = untouched.waitForEvent("close");
    await untouched.close({ runBeforeUnload: true });
    await closed;

    await page.goto("/app/werkstatt/python");
    await typeAtStart(page, "# FREI");
    const question = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    const dialog = await question;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await expect(editorText(page)).toContainText("# FREI");
  });

  test("account details that arrive late do not cause a conflict", async ({ page }) => {
    const answer = Promise.withResolvers<void>();
    let requests = 0;
    await page.route(/\/auth\/me$/, async (route) => {
      // Before the login, and after it for the preferences.
      requests += 1;
      if (requests === 2) {
        await answer.promise;
      }
      await route.continue();
    });
    await openNewAssignment(page, "start = 1\n");
    expect(requests).toBe(2);
    const late = page.waitForResponse(/\/auth\/me$/);
    answer.resolve();
    await late;
    await typeAtStart(page, "HIER");
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    await expect(conflictDialog(page)).toHaveCount(0);
  });

  test("a kept session gets its text back, another account in this browser does not", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === "webkit", "WebKit keeps no Secure cookie from plain http");
    page.on("dialog", (dialog) => void dialog.accept());
    const cutConnection = await cutConnectionForSaves(page);
    const title = await openNewAssignment(page, "start = 1\n", { keepSignedIn: "student" });
    const url = page.url();
    const other = await otherDevice(page, title);
    await cutConnection();
    await typeAtStart(page, "OFFLINE");
    await expect(saveState(page, "Speicherfehler")).toBeVisible();

    await signInWithCookie(page, "teacher");
    await page.goto(`/app/workspace/${other.id}`);
    await expect(editorText(page)).toContainText("start");
    await expect(editorText(page)).not.toContainText("OFFLINE");
    expect((await other.readFiles())[0]!.content).toBe("start = 1\n");

    await signInWithCookie(page, "student");
    await page.goto(url);
    await expect(editorText(page)).toContainText("OFFLINEstart");
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    expect((await other.readFiles())[0]!.content).toBe("OFFLINEstart = 1\n");
  });

  test("text stays with its account while another one is signed in in this browser", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === "webkit", "WebKit keeps no Secure cookie from plain http");
    const title = await openNewAssignment(page, "start = 1\n", { keepSignedIn: "teacher" });
    const other = await otherDevice(page, title, "teacher");
    // Someone else signs in in another tab; both tabs share the cookie.
    await signInWithCookie(page, "student");
    await typeAtStart(page, "MEIN");
    await expect(saveState(page, "Speicherfehler")).toBeVisible();
    await expect(page.getByRole("alert", { name: "Nicht mehr angemeldet" })).toContainText(
      "ein anderes Konto angemeldet",
    );
    await page.getByRole("link", { name: "Lehrer-Cockpit" }).click();
    const question = page.getByRole("alert", { name: "Noch nicht gespeichert" });
    await expect(question).toBeVisible();
    await expect(editorText(page)).toContainText("MEINstart");
    expect((await other.readFiles())[0]!.content).toBe("start = 1\n");

    // The first account signs in again, as the cockpit asks for; the open text is saved to it.
    await signInWithCookie(page, "teacher");
    await question.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page).toHaveURL(/\/cockpit$/);
    await expect(page.locator(".oide-ctrl-user-name")).toBeVisible();
    expect((await other.readFiles())[0]!.content).toBe("MEINstart = 1\n");
  });

  test("the link to the cockpit waits until the text is saved", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n", {
      account: "Dev: Lehrkraft",
      sharedDevice: true,
    });
    const url = page.url();
    await page.route(SAVE_URL, (route) => route.fulfill({ status: 403 }));
    await typeAtStart(page, "ERST");
    await page.getByRole("link", { name: "Lehrer-Cockpit" }).click();
    const question = page.getByRole("alert", { name: "Noch nicht gespeichert" });
    await expect(question).toBeVisible();
    expect(page.url()).toBe(url);
    await expect(editorText(page)).toContainText("ERSTstart");

    await page.unroute(SAVE_URL);
    await question.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page).toHaveURL(/\/cockpit$/);
    // The link still signs the next page in, although a shared device keeps no session.
    await expect(page.locator(".oide-ctrl-user-name")).toBeVisible();
    await assertZeroBrowserStorage(page);
    const [file] = await (await otherDevice(page, title, "teacher")).readFiles();
    expect(file!.content).toBe("ERSTstart = 1\n");
  });

  test("the menu and the banner of small windows open the comparison", async ({ page }) => {
    const title = await openNewAssignment(page, "start = 1\n");
    await (await otherDevice(page, title)).save("ANDERS\n");
    await typeAtStart(page, "HIER");
    await expect(conflictDialog(page)).toBeVisible();
    await page.keyboard.press("Escape");

    const banner = page.getByRole("alert").filter({ hasText: "Konflikt" });
    const compare = banner.getByRole("button", { name: "Fassungen vergleichen" });
    const reportProblem = banner.getByRole("button", { name: "Problem melden" });
    for (const viewport of [VIEWPORTS.smallPhone, { width: 768, height: 1024 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      await expect(compare).toHaveCount(1);
      await expect(reportProblem).toHaveCount(1);
      await expect(reportProblem).toBeInViewport({ ratio: 1 });
      await compare.click();
      await expect(conflictDialog(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(conflictDialog(page)).toHaveCount(0);

      await page.getByRole("button", { name: "Weitere Aktionen" }).click();
      const menu = page.getByRole("menu", { name: "Weitere Aktionen" });
      await menu.getByRole("button", { name: "Fassungen vergleichen" }).click();
      await expect(conflictDialog(page)).toBeVisible();
      await expect(menu).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(conflictDialog(page)).toHaveCount(0);
    }
  });

  test("a conflict in a web project is about the one file that differs", async ({ page }) => {
    const title = await openNewAssignment(page, "", {
      webFiles: [
        { path: "index.html", content: "<h1>start</h1>" },
        { path: "style.css", content: "h1 {}" },
      ],
    });
    const other = await otherDevice(page, title);
    await other.save("h1 { color: red; }", "style.css");
    await page.getByRole("tab", { name: "style.css" }).click();
    await expect(editorText(page)).toHaveText("h1 {}");
    await typeAtStart(page, "/* HIER */ ");

    const dialog = conflictDialog(page);
    await expect(dialog).toHaveAccessibleName("Zwei Fassungen von „style.css“");
    await expect(dialog.locator("mark")).toHaveText(["/* HIER */ h1 {}", "h1 { color: red; }"]);
    await expect(dialog).not.toContainText("index.html");
    await dialog.getByRole("button", { name: /meine als Kopie/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(editorText(page)).toHaveText("h1 { color: red; }");
    await page.getByRole("tab", { name: "style.css.eigene-fassung.txt" }).click();
    await expect(editorText(page)).toHaveText("/* HIER */ h1 {}");
    await typeAtStart(page, "WEITER ");
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    expect(Object.fromEntries((await other.readFiles()).map((f) => [f.path, f.content]))).toEqual({
      "index.html": "<h1>start</h1>",
      "style.css": "h1 { color: red; }",
      "style.css.eigene-fassung.txt": "WEITER /* HIER */ h1 {}",
    });
  });

  test("a conflict in an older web project shows its pages, not how they are stored", async ({
    page,
  }) => {
    const project = (text: string) =>
      JSON.stringify({
        schema: "oide.web.v1",
        entryHtml: "index.html",
        files: [
          { path: "index.html", content: text },
          { path: "style.css", content: "h1 {}" },
        ],
      });
    const title = await openNewAssignment(page, "", {
      webFiles: [{ path: "index.html", content: project("start") }],
    });
    const other = await otherDevice(page, title);
    await other.save(project("ANDERS"));
    await typeAtStart(page, "HIER");
    const dialog = conflictDialog(page);
    await expect(dialog.locator("mark")).toHaveText(["HIERstart", "ANDERS"]);
    await expect(dialog).toContainText("style.css:");
    await expect(dialog).not.toContainText("oide.web.v1");
    // The copy would only open as raw data; the other version goes into the history instead.
    await expect(dialog.getByRole("button", { name: /meine als Kopie/ })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Meine Fassung behalten" }).click();
    await expect(saveState(page, "Gespeichert")).toBeVisible();
    await expect(editorText(page)).toHaveText("HIERstart");
    expect((await other.readFiles())[0]!.content).toContain("HIERstart");
    expect((await other.readSnapshots()).join()).toContain("ANDERS");
  });

  test("a shared device keeps nothing in the browser, not even after signing out", async ({
    page,
  }) => {
    const title = await openNewAssignment(page, "start = 1\n", { sharedDevice: true });
    await page.route(SAVE_URL, (route) => route.abort("internetdisconnected"));
    await typeAtStart(page, "GEHEIM");
    await expect(saveState(page, "Speicherfehler")).toBeVisible();
    const readStored = () =>
      page.evaluate(async () => ({
        databases: await indexedDB.databases(),
        items: localStorage.length + sessionStorage.length,
      }));
    expect(await readStored()).toEqual({ databases: [], items: 0 });

    const signOut = page.getByRole("button", { name: "Abmelden", exact: true });
    await signOut.click();
    const question = page.getByRole("alert", { name: "Noch nicht gespeichert" });
    await expect(question).toBeVisible();
    await page.unroute(SAVE_URL);
    await question.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page.getByRole("button", { name: "Dev: Schüler", exact: true })).toBeVisible();
    await expect(signOut).toHaveCount(0);
    expect(await readStored()).toEqual({ databases: [], items: 0 });
    expect((await (await otherDevice(page, title)).readFiles())[0]!.content).toBe(
      "GEHEIMstart = 1\n",
    );
  });
});
