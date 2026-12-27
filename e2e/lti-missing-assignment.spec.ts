import { createHmac, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import {
  VIEWPORTS,
  assertNoHorizontalOverflow,
  assertZeroBrowserStorage,
  clickMobileNavTab,
  trackPageErrors,
} from "./helpers.js";

// Same defaults as playwright.config.ts, which starts the preview server on this data directory.
const E2E_PORT = process.env["OIDE_E2E_PORT"] ?? "15580";
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
const DB_PATH = path.join(
  process.env["OIDE_PREVIEW_DATA_DIR"] ??
    path.join(os.tmpdir(), `oide-playwright-e2e-${E2E_PORT}`),
  "onlineide.db",
);

interface TestPlatform {
  readonly consumerKey: string;
  readonly secret: string;
}

/** Registers a platform of its own per test, so parallel tests and repeated runs never collide. */
function registerPlatform(): TestPlatform {
  const platform = { consumerKey: `e2e-${randomUUID()}`, secret: randomUUID() };
  const db = new DatabaseSync(DB_PATH, { timeout: 5_000 });
  try {
    db.prepare(
      `INSERT INTO dock_platforms (
         school_id, dock_kind, name, issuer, client_id, deployment_id, secret_enc, enabled
       ) SELECT MIN(id), 'lti11', 'E2E LMS', ?, ?, '', ?, 1 FROM schools`,
    ).run(`https://${platform.consumerKey}.invalid`, platform.consumerKey, platform.secret);
  } finally {
    db.close();
  }
  return platform;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Follows the link like an LMS does: a signed cross-site form POST (LTI 1.1, OAuth 1.0a). */
async function launch(
  page: Page,
  platform: TestPlatform,
  user: string,
  role: "Learner" | "Instructor",
  link: Readonly<Record<string, string>>,
): Promise<void> {
  const url = `${BASE_URL}/dock/lti11/launch`;
  const params: Record<string, string> = {
    lti_message_type: "basic-lti-launch-request",
    lti_version: "LTI-1p0",
    oauth_consumer_key: platform.consumerKey,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_nonce: randomUUID(),
    oauth_version: "1.0",
    user_id: user,
    lis_person_name_full: user,
    roles: role,
    context_id: "ctx-1",
    context_label: platform.consumerKey,
    context_title: "Informatik Q1",
    resource_link_id: "rl-1",
    ...link,
  };
  const normalized = Object.entries(params)
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .sort()
    .join("&");
  params["oauth_signature"] = createHmac("sha1", `${encodeRfc3986(platform.secret)}&`)
    .update(["POST", url, normalized].map(encodeRfc3986).join("&"))
    .digest("base64");

  await page.goto("about:blank");
  await page.evaluate(
    ([action, fields]) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.append(input);
      }
      document.body.append(form);
      form.submit();
    },
    [url, params] as const,
  );
  await page.waitForURL(/\/app(\/|$)/);
}

test.describe("#182 LTI launch of an assignment that does not exist yet", () => {
  test("learners see a notice, teachers create the assignment, then the same link opens it", async ({
    page,
    browser,
  }) => {
    const pageErrors = trackPageErrors(page);
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    const platform = registerPlatform();
    const link = {
      resource_link_title: "Listen <b>üben</b>",
      custom_assignment_slug: "q1-java/listen",
      custom_module_kind: "java",
    };

    // Learner: plain notice without technical terms and without a create form.
    await launch(page, platform, "Lea Lernend", "Learner", link);
    const notice = page.getByRole("region", { name: "Diese Aufgabe steht noch nicht bereit" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Informatik Q1");
    await expect(notice).not.toContainText(/slug|q1-java|HTTP/i);
    await expect(page.getByRole("form", { name: "Aufgabe anlegen" })).toHaveCount(0);
    await assertNoHorizontalOverflow(page, "learner notice");
    await notice.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(notice.getByRole("status")).toContainText("noch nicht da (geprüft um");

    // Teacher: missing slug and prefilled form.
    const teacherContext = await browser.newContext({ viewport: VIEWPORTS.tabletPortrait });
    const teacherPage = await teacherContext.newPage();
    const teacherErrors = trackPageErrors(teacherPage);
    await launch(teacherPage, platform, "Tom Lehrend", "Instructor", link);
    const panel = teacherPage.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
    await expect(panel).toContainText("q1-java/listen");
    const form = teacherPage.getByRole("form", { name: "Aufgabe anlegen" });
    await expect(form.getByLabel("Titel")).toHaveValue("Listen <b>üben</b>");
    await expect(form.getByLabel("Werkstatt")).toHaveValue("java");
    await assertNoHorizontalOverflow(teacherPage, "teacher panel");
    await form.getByLabel("Titel").fill("Listen üben");
    await form.getByLabel("Arbeitsauftrag").fill("Schreibe eine verkettete Liste.");
    await form.getByRole("button", { name: "Aufgabe anlegen" }).click();
    await expect(panel).toHaveCount(0);
    await expect(teacherPage.locator(".cm-editor .cm-content").first()).toBeVisible();
    expect(teacherErrors).toEqual([]);
    await teacherContext.close();

    // Learner: retrying opens the assignment, and so does the link itself.
    await notice.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.locator(".cm-editor .cm-content").first()).toBeVisible();
    await launch(page, platform, "Lea Lernend", "Learner", link);
    await expect(page).toHaveURL(/\/app\/kurs\/[^/]+\/q1-java%2Flisten$/);
    await expect(notice).toHaveCount(0);
    await clickMobileNavTab(page, "Aufgabe");
    await expect(
      page.getByRole("paragraph").filter({ hasText: "Schreibe eine verkettete Liste." }),
    ).toBeVisible();
    await assertZeroBrowserStorage(page);
    expect(pageErrors).toEqual([]);
  });

  test("a missing exam: the notice follows the loading view, and trying again opens the exam view", async ({
    page,
    browser,
  }) => {
    const platform = registerPlatform();
    const slug = `klausur/${randomUUID()}`;
    const link = { resource_link_title: "Klausur 1", custom_assignment_slug: slug };
    const held = Promise.withResolvers<void>();
    await page.route("**/api/v2/courses/*/assignments", async (route) => {
      await held.promise;
      await route.fallback();
    });
    await launch(page, platform, "Lea Lernend", "Learner", link);
    const loadingView = page.getByRole("status", { name: "Aufgabe wird geladen…" });
    await expect(loadingView).toBeVisible();
    held.resolve();
    const notice = page.getByRole("region", { name: "Diese Aufgabe steht noch nicht bereit" });
    await expect(notice).toBeVisible();
    await expect(loadingView).toHaveCount(0);

    // Looking again must not throw away what the teacher has typed into the form.
    const teacherContext = await browser.newContext();
    const teacherPage = await teacherContext.newPage();
    await launch(teacherPage, platform, "Tom Lehrend", "Instructor", link);
    const form = teacherPage.getByRole("form", { name: "Aufgabe anlegen" });
    await form.getByLabel("Titel").fill("Klausur Listen");
    await form.getByLabel("Werkstatt").selectOption("java");
    const panel = teacherPage.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
    await panel.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(panel.getByRole("status")).toContainText("geprüft um");
    await expect(form.getByLabel("Titel")).toHaveValue("Klausur Listen");
    await form.getByRole("button", { name: "Aufgabe anlegen" }).click();
    await expect(teacherPage.locator(".cm-editor .cm-content").first()).toBeVisible();
    await teacherContext.close();
    const db = new DatabaseSync(DB_PATH, { timeout: 5_000 });
    db.prepare("UPDATE assignments SET preset = 'exam' WHERE slug = ?").run(slug);
    db.close();

    await notice.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page.getByRole("status", { name: "Prüfungsmodus" })).toContainText(
      "Klausuraufgabe",
    );
    await expect(page.getByRole("tab", { name: /Üben/ })).toHaveCount(0);
  });

  test("a teacher whose colleague was faster gets into the existing assignment", async ({
    page,
    context,
  }) => {
    const platform = registerPlatform();
    const link = { resource_link_title: "Listen", custom_assignment_slug: "q1-java/listen" };
    const otherPage = await context.newPage();
    for (const [teacherPage, name] of [
      [page, "Tom Lehrend"],
      [otherPage, "Tina Lehrend"],
    ] as const) {
      await launch(teacherPage, platform, name, "Instructor", link);
      await teacherPage
        .getByRole("combobox", { name: "Werkstatt", exact: true })
        .selectOption("java");
    }
    for (const teacherPage of [otherPage, page]) {
      await teacherPage.getByRole("button", { name: "Aufgabe anlegen" }).click();
      await expect(teacherPage.locator("#oide-missing-assignment-title")).toHaveCount(0);
      await expect(teacherPage.locator(".cm-editor .cm-content").first()).toBeVisible();
    }
  });

  test("a slug that cannot be created is explained, and the way to the course works", async ({
    page,
  }) => {
    const platform = registerPlatform();
    await launch(page, platform, "Tom Lehrend", "Instructor", {
      resource_link_title: "Listen",
      custom_assignment_slug: "q1_java/listen",
    });
    const panel = page.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
    await expect(panel).toContainText("q1_java/listen");
    await expect(panel).toContainText("Eine gültige Kennung besteht aus");
    await expect(page.getByRole("form", { name: "Aufgabe anlegen" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Zum Kurs" }).click();
    await expect(page).toHaveURL(/\/app$/);
    await expect(panel).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "Meine Kurse und Aufgaben" }),
    ).toContainText("Informatik Q1");
  });

  test("a link without an assignment opens the start page", async ({ page }) => {
    const platform = registerPlatform();
    await launch(page, platform, "Lea Lernend", "Learner", {
      resource_link_title: "Zur Informatik-Werkstatt",
    });
    await expect(page).toHaveURL(/\/app$/);
    await expect(
      page.getByRole("region", { name: "Meine Kurse und Aufgaben" }),
    ).toContainText("Informatik Q1");
    await expect(page.getByText("steht noch nicht bereit")).toHaveCount(0);
  });

  test("a link with an unusable slug is explained to teachers and learners", async ({ page }) => {
    const platform = registerPlatform();
    const badSlug = `<img src=x onerror=alert(1)>\u202e${"9".repeat(300)}`;
    // An earlier course must not be the one that gets preselected.
    await launch(page, platform, "Lea Lernend", "Learner", {
      context_id: "ctx-2",
      context_label: `${platform.consumerKey}-2`,
      context_title: "Anderer Kurs",
    });
    await launch(page, platform, "Lea Lernend", "Learner", { custom_assignment_slug: "4711" });
    const notice = page.getByRole("region", { name: "Diese Aufgabe steht noch nicht bereit" });
    await expect(notice).toContainText("Informatik Q1");
    await expect(notice).not.toContainText(/4711|slug/i);
    await expect(page.getByRole("button", { name: /^Informatik Q1/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await notice.getByRole("button", { name: "Zum Kurs" }).click();
    await expect(notice).toHaveCount(0);

    await launch(page, platform, "Tom Lehrend", "Instructor", {
      custom_assignment_slug: "4711",
      custom_template_slug: badSlug,
    });
    const panel = page.getByRole("region", { name: "Der Link nennt keine gültige Aufgabe" });
    await expect(panel).toContainText("4711");
    await expect(panel).toContainText("assignment_slug");
    await expect(page.getByRole("form", { name: "Aufgabe anlegen" })).toHaveCount(0);

    await launch(page, platform, "Tom Lehrend", "Instructor", {
      custom_assignment_slug: badSlug,
    });
    const shown = await panel.locator("code").first().innerText();
    expect(shown.length).toBeLessThanOrEqual(61);
    expect(shown).not.toContain("\u202e");
    await expect(panel.locator("img")).toHaveCount(0);
  });

  test("teacher form fits touch use, guesses no workshop and promises no template content", async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS.tabletPortrait);
    await launch(page, registerPlatform(), "Tom Lehrend", "Instructor", {
      custom_assignment_slug: "q1-java/listen",
      custom_module_kind: "cobol",
      custom_template_slug: "vorlagen/listen",
      custom_continue_from_slug: "q1-java/felder",
    });
    const panel = page.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
    await expect(panel).toContainText("Die Kennung (Slug) lautet: q1-java/listen");
    await expect(panel).not.toContainText("q1-java/listen.");
    await expect(panel).not.toContainText("übernommen:");
    await expect(panel).toContainText("Vorlage vorlagen/listen, Fortsetzung von q1-java/felder");
    await expect(panel).toContainText("Inhalte daraus werden nicht übernommen");

    const workshop = panel.getByRole("combobox", { name: "Werkstatt", exact: true });
    await expect(workshop).toHaveValue("");
    for (const field of [
      panel.getByRole("textbox", { name: "Titel", exact: true }),
      workshop,
      panel.getByRole("textbox", { name: "Arbeitsauftrag", exact: true }),
    ]) {
      expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(48);
    }
    // Without a workshop the browser refuses to submit.
    await panel.getByRole("button", { name: "Aufgabe anlegen" }).click();
    await expect(panel.locator("select:invalid")).toHaveCount(1);
  });

  test("after a reload the page asks to open the link in Moodle again", async ({ page }) => {
    await launch(page, registerPlatform(), "Lea Lernend", "Learner", {
      custom_assignment_slug: "q1-java/listen",
    });
    await expect(
      page.getByRole("region", { name: "Diese Aufgabe steht noch nicht bereit" }),
    ).toBeVisible();
    await page.reload();
    await expect(page.getByText("Öffne die Aufgabe bitte neu aus Moodle.")).toBeVisible();
    await assertZeroBrowserStorage(page);

    // Embedded without any launch: only the LMS may frame the page.
    const assignmentUrl = `${BASE_URL}/app/kurs/a%2Fb/c%2Fd`;
    await page.route("**/lms-frame", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<iframe src="${assignmentUrl}" width="700" height="500"></iframe>`,
      }),
    );
    await page.goto(`${BASE_URL}/lms-frame`);
    await expect(
      page.frameLocator("iframe").getByText("Öffne die Aufgabe bitte neu aus Moodle."),
    ).toBeVisible();

    // Opened directly, the usual sign-in is the right advice.
    await page.goto(assignmentUrl);
    await expect(page.getByText("Bitte melde dich an, um die gewählte Aufgabe")).toBeVisible();
  });

  test("the notice forgets earlier checks and the previous account", async ({ page }) => {
    await launch(page, registerPlatform(), "Tom Lehrend", "Instructor", {
      custom_assignment_slug: "q1-java/listen",
    });
    const panel = page.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
    await expect(panel).toBeVisible();
    const missingUrl = page.url();
    await panel.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(panel.getByRole("status")).toContainText("geprüft um");

    // Coming back later is a first look again.
    await panel.getByRole("button", { name: "Zum Kurs" }).click();
    await page.goBack();
    await expect(page).toHaveURL(missingUrl);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("status")).toBeEmpty();

    // Someone outside the course signs in and goes back to the teacher's address.
    await panel.getByRole("button", { name: "Zum Kurs" }).click();
    await page.getByRole("button", { name: "Abmelden" }).click();
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
    await expect(page.getByText(/Schüler:in \(Dev\)/).first()).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(missingUrl);
    await expect(page.getByText("wurde nicht gefunden oder du bist nicht")).toBeVisible();
    await expect(page.locator("#oide-missing-assignment-title")).toHaveCount(0);
    await expect(page.getByRole("form", { name: "Aufgabe anlegen" })).toHaveCount(0);
  });

  for (const saveWorks of [true, false]) {
    test(`going back from an open assignment ${saveWorks ? "saves it and shows the notice" : "keeps it open if saving fails"}`, async ({
      page,
    }) => {
      const platform = registerPlatform();
      const teacher = "Tom Lehrend";
      await launch(page, platform, teacher, "Instructor", {
        resource_link_id: "rl-existing",
        resource_link_title: "Vorhanden",
        custom_assignment_slug: "q1-java/vorhanden",
        custom_module_kind: "java",
      });
      await page.getByRole("button", { name: "Aufgabe anlegen" }).click();
      const editor = page.locator(".cm-editor .cm-content").first();
      await expect(editor).toBeVisible();

      await launch(page, platform, teacher, "Instructor", {
        custom_assignment_slug: "q1-java/fehlt",
      });
      const panel = page.getByRole("region", { name: "Diese Aufgabe gibt es noch nicht" });
      await expect(panel).toBeVisible();
      await page
        .getByRole("region", { name: "Meine Kurse und Aufgaben" })
        .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/ })
        .first()
        .click();
      await expect(page).toHaveURL(/q1-java%2Fvorhanden$/);
      await expect(editor).toBeVisible();

      if (!saveWorks) {
        await page.route("**/api/v2/workspaces/*/files/*", (route) =>
          route.request().method() === "GET"
            ? route.continue()
            : route.fulfill({ status: 503, json: { error: "service_unavailable" } }),
        );
      }
      const marker = "// kurz vor Zurueck";
      await editor.click();
      await page.keyboard.press("Control+Home");
      await page.keyboard.type(`${marker}\n`, { delay: 0 });
      await page.goBack();

      if (saveWorks) {
        await expect(page).toHaveURL(/q1-java%2Ffehlt$/);
        await expect(panel).toBeVisible();
        await expect(editor).toHaveCount(0);
        await page.goForward();
        await expect(editor).toContainText(marker);
      } else {
        await expect(page.getByText("Deine letzten Änderungen sind noch nicht")).toBeVisible();
        await expect(editor).toContainText(marker);
        // The address stays that of the task on the screen.
        await expect(page).toHaveURL(/q1-java%2Fvorhanden$/);
      }
    });
  }

  test("a rejected sign-in code leaves nothing of its link behind", async ({ page, request }) => {
    const login = await request.post(`${BASE_URL}/api/v2/auth/dev-login`, {
      data: { username: "demo-teacher", role: "teacher", mode: "bearer" },
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    const courses = (await (
      await request.get(`${BASE_URL}/api/v2/courses`, {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    ).json()) as Array<{ id: string; slug: string; role: string }>;
    const course = courses.find((item) => item.role === "teacher")!;
    const openAsTeacher = async (fragment: Record<string, string>) => {
      await page.goto("about:blank");
      await page.goto(
        `/app/dock-handoff#${new URLSearchParams({ code: "abgelaufen", course: course.id, ...fragment })}`,
      );
      await expect(page.getByText("Einmal-Anmeldecode ungültig")).toBeVisible();
      await page.getByRole("button", { name: "Dev: Lehrkraft", exact: true }).click();
      await expect(
        page
          .getByRole("region", { name: "Meine Kurse und Aufgaben" })
          .getByRole("button", { pressed: true }),
      ).toBeVisible();
    };

    await openAsTeacher({ badLink: "1", badSlug: "4711" });
    await expect(page.locator("#oide-missing-assignment-title")).toHaveCount(0);

    await openAsTeacher({
      next: `/app/kurs/${encodeURIComponent(course.slug)}/${encodeURIComponent("e2e/gibt-es-nicht")}`,
      title: "Untergeschoben",
      kind: "java",
    });
    const form = page.getByRole("form", { name: "Aufgabe anlegen" });
    await expect(form.getByRole("textbox", { name: "Titel", exact: true })).toHaveValue("");
  });
});
