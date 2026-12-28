import { expect, test, type Locator, type Page } from "@playwright/test";

const API = "/api/v2";
const ASSIGNMENT_TITLE = "Temperaturkurve mit Python-Plot";

function partnerPanel(page: Page): Locator {
  return page.getByRole("region", { name: "Partnerarbeit", exact: true });
}

function editor(page: Page): Locator {
  return page.locator(".cm-editor .cm-content").first();
}

/** Editor text without the name labels of partner cursors, which sit between the letters. */
function editorText(page: Page): Promise<string> {
  return editor(page).evaluate((content) => {
    const copy = content.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".oide-collab-cursor").forEach((cursor) => cursor.remove());
    return copy.textContent ?? "";
  });
}

/** Opens the student's workspace of the demo assignment and returns its id. */
async function openWorkspaceByApi(page: Page, username: string): Promise<string> {
  const login = await page.request.post(`${API}/auth/dev-login`, {
    data: { role: "student", username },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const courses = (await (
    await page.request.get(`${API}/courses`, { headers })
  ).json()) as { id: string }[];
  for (const course of courses) {
    const res = await page.request.get(`${API}/courses/${course.id}/assignments`, { headers });
    const assignments = (await res.json()) as { id: string; title: string }[];
    const match = assignments.find((a) => a.title === ASSIGNMENT_TITLE);
    if (match !== undefined) {
      const opened = await page.request.post(`${API}/assignments/${match.id}/open`, { headers });
      return ((await opened.json()) as { id: string }).id;
    }
  }
  throw new Error(`Demo assignment not found: ${ASSIGNMENT_TITLE}`);
}

/** Signs in with the dev login button and waits until the shared session runs. */
async function joinSession(
  page: Page,
  options: { readonly url: string; readonly button: string; readonly username: string },
): Promise<void> {
  await page.route(`**${API}/auth/dev-login`, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    await route.continue({
      postData: JSON.stringify({ ...body, username: options.username }),
    });
  });
  await page.goto(options.url, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: options.button }).first().click();
  await expect(partnerPanel(page)).toContainText("Synchron", { timeout: 15_000 });
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

test("typing still reaches the partner after a resync while the partner's cursor is visible", async ({
  browser,
  page: student,
}, testInfo) => {
  test.setTimeout(60_000);
  // Both browser projects share one server, so each uses its own demo student.
  const username =
    testInfo.project.name === "webkit" ? "ben@preview.local" : "clara@preview.local";
  const pluginCrashes: string[] = [];
  student.on("console", (message) => {
    if (message.text().includes("CodeMirror plugin crashed")) {
      pluginCrashes.push(message.text());
    }
  });

  const workspaceId = await openWorkspaceByApi(student, username);
  const teacherContext = await browser.newContext();
  try {
    const teacher = await teacherContext.newPage();
    await joinSession(student, {
      url: `/app/workspace/${workspaceId}?collab=join`,
      button: "Dev: Schüler",
      username,
    });
    await joinSession(teacher, {
      url: `/app/workspace/${workspaceId}?collab=help`,
      button: "Dev: Lehrkraft",
      username: "demo-teacher",
    });

    const partnerCursor = student.locator(".oide-collab-cursor");
    await editor(teacher).click();
    await teacher.keyboard.press("ControlOrMeta+End");
    await expect(partnerCursor).toHaveCount(1);

    // One rejected push makes the student's editor ask the server what it has missed.
    const updatesUrl = `**${API}/workspaces/${workspaceId}/collab/files/*/updates`;
    await student.route(
      updatesUrl,
      (route) =>
        route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ code: "collab_version_conflict", message: "conflict" }),
        }),
      { times: 1 },
    );
    const reloaded = student.waitForResponse((res) => res.url().includes("/state?since="));
    await typeAtEnd(student, "§");
    await reloaded;
    // The rejected character stays and is sent again.
    await expect.poll(() => editorText(teacher)).toContain("§");
    expect(await editorText(student)).toContain("§");
    await expect(partnerPanel(student)).toContainText("Synchron");
    await expect(partnerCursor).toHaveCount(1);

    const marker = `nach_abgleich_${Date.now()}`;
    await typeAtEnd(student, `\n${marker} = 1`);
    await expect.poll(() => editorText(teacher)).toContain(`${marker} = 1`);
    expect(pluginCrashes).toEqual([]);

    // While the server has not confirmed an edit, the panel must not say "Synchron".
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await student.route(
      updatesUrl,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    await typeAtEnd(student, "2");
    await expect(partnerPanel(student)).not.toContainText("Synchron");
    release();
    await expect(partnerPanel(student)).toContainText("Synchron");
    await expect.poll(() => editorText(teacher)).toContain(`${marker} = 12`);
  } finally {
    await teacherContext.close();
  }
});
