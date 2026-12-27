import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { assertNoHorizontalOverflow, trackPageErrors, VIEWPORTS } from "./helpers.js";

const SHARED_COURSE_SLUG = "2026-27/kl6-blocks";
const CODE = "class Main {\n  int erstes(int[] a) {\n    return a[0];\n  }\n}\n";

type Headers = Readonly<Record<string, string>>;

async function signIn(request: APIRequestContext, account: object): Promise<Headers> {
  const res = await request.post("/api/v2/auth/dev-login", { data: { mode: "bearer", ...account } });
  return { authorization: `Bearer ${((await res.json()) as { accessToken: string }).accessToken}` };
}

/** An assignment with a submission of the usual dev learner and one of Ben, and an agent's drafts. */
async function prepare(request: APIRequestContext, visibility: "draft" | "teacher_only" = "draft") {
  const headers = await signIn(request, { role: "teacher" });
  const courses = (await (await request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
    title: string;
  }[];
  const course = courses.find(({ slug }) => slug === SHARED_COURSE_SLUG)!;
  const name = `ki-${Date.now()}-${test.info().workerIndex}`;
  const slug = `e2e/${name}`;
  const created = await request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers,
    data: { slug, title: name, moduleKind: "java", starterFiles: [{ path: "Main.java", content: CODE }] },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  for (const account of [
    { role: "student" },
    { role: "student", username: "ben@preview.local", displayName: "Ben B." },
  ]) {
    const opened = await request.post(`/api/v2/assignments/${id}/open`, {
      headers: await signIn(request, account),
      data: {},
    });
    expect(opened.ok()).toBe(true);
  }

  const key = await request.post("/api/v2/cockpit/agent-keys", {
    headers,
    data: {
      name,
      profile: "nightly-daemon",
      scopes: ["submissions:read", "hints:draft", "plenum:draft"],
      expiresInDays: 1,
    },
  });
  const agent = { authorization: `Bearer ${((await key.json()) as { token: string }).token}` };
  const agentUrl = `/api/v2/agent/assignments/${id}`;
  const { submissions } = (await (
    await request.get(`${agentUrl}/submissions`, { headers: agent })
  ).json()) as { submissions: { submissionId: string; files: { sha256: string }[] }[] };
  expect(submissions).toHaveLength(2);
  const hints = await request.post(`${agentUrl}/hints`, {
    headers: agent,
    data: {
      hints: submissions.map(({ submissionId, files }) => ({
        submissionId,
        targetRef: { kind: "text_range", filePath: "Main.java", startLine: 3, startCol: 1, endLine: 3, endCol: 1 },
        baseSha256: files[0]!.sha256,
        category: "error",
        visibility,
        clusterKey: "leeres feld nicht beachtet",
        title: "Leeres Feld",
        body: "Was passiert bei einem **leeren** Feld?",
      })),
    },
  });
  expect(hints.status()).toBe(201);
  const plenum = await request.post(`${agentUrl}/plenum-drafts`, {
    headers: agent,
    data: {
      modelLabel: "Testmodell",
      summaryMd: "Beide greifen ungeprüft zu.",
      guideQuestion: "Wann gibt es a[0] nicht?",
      selectedSubmissionIds: [],
      clusters: [
        {
          label: "Leeres Feld nicht beachtet",
          clusterKey: "leeres feld nicht beachtet",
          submissionIds: submissions.map(({ submissionId }) => submissionId),
        },
      ],
    },
  });
  expect(plenum.status()).toBe(201);
  return { id, slug, courseTitle: course.title };
}

async function rejectElsewhere(request: APIRequestContext, id: string, learner: string): Promise<void> {
  const headers = await signIn(request, { role: "teacher" });
  const url = `/api/v2/assignments/${id}/ai-drafts`;
  const { groups } = (await (await request.get(url, { headers })).json()) as {
    groups: { hints: { issueId: string; updatedAt: string; studentLabel: string }[] }[];
  };
  const { issueId, updatedAt } = groups
    .flatMap(({ hints }) => hints)
    .find(({ studentLabel }) => studentLabel === learner)!;
  const rejected = await request.post(`${url}/decisions`, {
    headers,
    data: { action: "reject", hints: [{ issueId, updatedAt }] },
  });
  expect(rejected.status()).toBe(200);
}

/** A route handler that asks the server at once, but gives the page the answer only on `deliver`. */
function holdBack() {
  const fetched = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  return {
    fetched: fetched.promise,
    deliver: async () => delivery.resolve(),
    handler: async (route: Route) => {
      const response = await route.fetch();
      fetched.resolve();
      await delivery.promise;
      await route.fulfill({ response });
    },
  };
}

async function openInCockpit(page: Page, courseTitle: string, assignmentId: string): Promise<void> {
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
  await page.getByRole("button", { name: courseTitle, exact: true }).click();
  await page.getByLabel("Aktuelle Aufgabe").selectOption(assignmentId);
}

test("Lehrkraft prüft KI-Hinweise, Lernende sehen nur die freigegebenen", async ({ page, browser, request }) => {
  const errors = trackPageErrors(page);
  const { id, slug, courseTitle } = await prepare(request);

  const learnerContext = await browser.newContext({ viewport: VIEWPORTS.laptop });
  const learner = await learnerContext.newPage();
  await learner.goto(`/app/kurs/${encodeURIComponent(SHARED_COURSE_SLUG)}/${encodeURIComponent(slug)}`);
  await learner.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  const learnerHints = learner.getByRole("region", { name: "KI-Hinweise" });
  const lookAgain = () => learner.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(learner.locator(".cm-content").first()).toContainText("erstes");
  await learner.getByRole("tab", { name: "Aufgabe", exact: true }).first().click();
  await expect(learnerHints).toHaveCount(0);

  await page.setViewportSize(VIEWPORTS.phonePortrait);
  await openInCockpit(page, courseTitle, id);
  await page.getByRole("button", { name: "Mehr" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /KI-Entwürfe/ }).click();
  const group = page.getByRole("region", { name: "Leeres Feld nicht beachtet" });
  await expect(group.getByRole("checkbox")).toHaveCount(2);
  await expect(group.locator(".oide-ctrl-code-line--meant")).toHaveText(["3    return a[0];", "3    return a[0];"]);
  await assertNoHorizontalOverflow(page, "KI-Entwürfe");
  await page.setViewportSize(VIEWPORTS.laptop);

  // A common text, taken back and written again.
  const message = page.getByRole("region", { name: "KI-Entwürfe" }).getByRole("status");
  const writeText = async () => {
    await group.getByRole("button", { name: "Gemeinsamen Text schreiben" }).click();
    await group.getByRole("textbox", { name: "Hinweis" }).fill("Denk an ein Feld der Länge 0.");
    // Otherwise the text of the AI would go out instead of the one just written.
    await expect(group.getByRole("button", { name: "2 Hinweise freigeben" })).toBeDisabled();
    await group.getByRole("button", { name: "Text speichern" }).click();
    await expect(group.getByText("Denk an ein Feld der Länge 0.")).toHaveCount(2);
  };
  await writeText();
  // Another text begun meanwhile stays.
  await group.getByRole("button", { name: "Text für Ben B. ändern" }).click();
  await group.getByRole("textbox", { name: "Hinweis" }).fill("Angefangen");
  await message.getByRole("button", { name: "Rückgängig" }).click();
  await expect(group.getByText("Was passiert bei einem leeren Feld?")).toHaveCount(2);
  await expect(message).toContainText("Der frühere Text ist wieder da.");
  await expect(group.getByRole("textbox", { name: "Hinweis" })).toHaveValue("Angefangen", { timeout: 2_000 });
  await group.getByRole("button", { name: "Abbrechen" }).click();
  await writeText();

  // The common text goes to the hints that were ticked when it was begun, and are still drafts.
  await group.getByRole("button", { name: "Gemeinsamen Text schreiben" }).click();
  await expect(group.getByText("Der Text gilt für 2 Hinweise.")).toBeVisible();
  await expect(group.getByRole("checkbox", { name: "Ben B." })).toBeDisabled();
  await rejectElsewhere(request, id, "Ben B.");
  await group.getByRole("button", { name: "Text speichern" }).click();
  await expect(group.getByText("Der Text gilt für 1 Hinweis.")).toBeVisible();
  await group.getByRole("button", { name: "Abbrechen" }).click();
  await page.getByText("Verworfen (1)").click();
  await page.getByRole("button", { name: "Hinweis für Ben B. wiederherstellen" }).click();
  await expect(group.getByRole("checkbox")).toHaveCount(2);
  await expect(group.getByRole("checkbox", { name: "Ben B." })).toBeEnabled();

  // Somebody else rejects the hint while its text is being changed.
  await group.getByRole("button", { name: "Text für Ben B. ändern" }).click();
  await group.getByRole("textbox", { name: "Hinweis" }).fill("Mein halber Satz");
  await rejectElsewhere(request, id, "Ben B.");
  await group.getByRole("button", { name: "Text speichern" }).click();
  const unsaved = page.getByRole("region", { name: "Nicht gespeicherter Text" });
  await expect(unsaved.getByRole("textbox", { name: "Hinweis" })).toHaveValue("Mein halber Satz");
  await expect(unsaved.getByRole("textbox", { name: "Hinweis" })).toBeInViewport({ ratio: 1 });
  await unsaved.getByRole("button", { name: "Text verwerfen" }).click();
  await expect(unsaved).toHaveCount(0);
  await expect(group.getByRole("button", { name: /^Text für .* ändern$/ })).toBeEnabled();
  await page.getByText("Verworfen (1)").click();
  await page.getByRole("button", { name: "Hinweis für Ben B. wiederherstellen" }).click();
  await expect(group.getByRole("checkbox")).toHaveCount(2);

  await group.getByRole("checkbox", { name: "Ben B." }).uncheck();
  await group.getByRole("button", { name: "1 Hinweis freigeben" }).click();
  await expect(message).toContainText("1 Hinweis freigegeben.");
  await expect(group.getByRole("checkbox")).toHaveCount(1);
  await lookAgain();
  await expect(learnerHints).toContainText("KI-Hinweis · Fehler · Main.java, Zeile 3");
  await expect(learnerHints).toContainText("Denk an ein Feld der Länge 0.");
  // A badge says so where the task is not open: on „Mehr“, and in the bar of a phone.
  await expect(learner.getByRole("button", { name: "Mehr Ansichten" })).toHaveText("Mehr1");
  await learner.setViewportSize(VIEWPORTS.phonePortrait);
  await expect(learner.locator(".oide-mobile-nav-badge")).toBeVisible();
  await learner.setViewportSize(VIEWPORTS.laptop);
  // A restarting server says nothing about the hints: they stay.
  await learner.route("**/ai-hints", (route) => route.fulfill({ status: 503, json: {} }));
  const [unavailable] = await Promise.all([learner.waitForResponse("**/ai-hints"), lookAgain()]);
  await unavailable.finished();
  await learner.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(await learnerHints.count()).toBe(1);
  await learner.unroute("**/ai-hints");

  // An answer from before the hint was taken back arrives last.
  const oldAnswer = holdBack();
  await learner.route("**/ai-hints", oldAnswer.handler, { times: 1 });
  await lookAgain();
  await oldAnswer.fetched;
  await message.getByRole("button", { name: "Rückgängig" }).click();
  await expect(group.getByRole("checkbox")).toHaveCount(2);
  await lookAgain();
  await expect(learnerHints).toHaveCount(0);
  await Promise.all([learner.waitForResponse("**/ai-hints"), oldAnswer.deliver()]);
  await learner.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(await learnerHints.count()).toBe(0);
  await expect(learner.getByRole("button", { name: "Mehr Ansichten" })).toHaveText("Mehr");

  await group.getByRole("checkbox", { name: "Ben B." }).check();
  await group.getByRole("button", { name: "2 Hinweise verwerfen" }).click();
  await expect(group).toHaveCount(0);
  await page.getByText("Verworfen (2)").click();
  await page.getByRole("button", { name: "Hinweis für Ben B. wiederherstellen" }).click();
  await expect(group.getByRole("checkbox")).toHaveCount(1);

  expect(errors).toEqual([]);
  await learnerContext.close();
});

test("Eine zurückgeholte Notiz für die Lehrkraft geht nicht mit der nächsten Freigabe hinaus", async ({ page, request }) => {
  const errors = trackPageErrors(page);
  const { id, courseTitle } = await prepare(request, "teacher_only");
  await page.setViewportSize(VIEWPORTS.phonePortrait);
  await openInCockpit(page, courseTitle, id);
  await page.getByRole("button", { name: "Mehr" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /KI-Entwürfe/ }).click();
  const panel = page.getByRole("region", { name: "KI-Entwürfe" });
  const group = page.getByRole("region", { name: "Leeres Feld nicht beachtet" });
  const tick = group.getByRole("checkbox", { name: "Ben B." });
  await expect(tick).not.toBeChecked();

  for (const undo of ["Rückgängig", "Hinweis für Ben B. zurückziehen"]) {
    await tick.check();
    await group.getByRole("button", { name: "1 Hinweis freigeben" }).click();
    await expect(tick).toHaveCount(0);
    await panel.getByText("Freigegeben (1)").click();
    await panel.getByRole("button", { name: undo }).click();
    await expect(tick).not.toBeChecked();
    await expect(group.getByText("Notiz für dich")).toHaveCount(2);
    await expect(group.getByRole("button", { name: "0 Hinweise freigeben" })).toBeDisabled();
  }
  expect(errors).toEqual([]);
});

test("Plenumsvorschlag bringt eine Lösung auf den Beamer", async ({ page, context, request }) => {
  const errors = trackPageErrors(page);
  const { id, courseTitle } = await prepare(request);
  await openInCockpit(page, courseTitle, id);
  await page.getByRole("tab", { name: "Beamer" }).click();
  const draft = page.getByRole("region", { name: "Plenumsvorschlag" });
  await expect(draft).toContainText("Leitfrage: Wann gibt es a[0] nicht?");
  await expect(draft).toContainText("Bei 2 Personen");
  await expect(draft.getByRole("button", { name: /zeigen/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Beamer-Sitzung starten" }).click();
  const [beamer] = await Promise.all([
    context.waitForEvent("page"),
    page.getByRole("link", { name: "Beamer-Fenster öffnen" }).click(),
  ]);
  await expect(draft.getByRole("button", { name: /zeigen/ })).toHaveCount(2);
  const inUse = holdBack();
  await page.route("**/plenum-drafts/*", inUse.handler, { times: 1 });
  // Marks belong to the solution they were made for.
  await page.getByPlaceholder("z. B. 2, 5-8").fill("1");
  await expect(async () => {
    await draft.getByRole("button", { name: "Lösung B zeigen" }).click();
    await expect(beamer.getByRole("region", { name: "Lösung B" })).toContainText("return a[0];", { timeout: 1_500 });
  }).toPass();
  await expect(beamer.locator('[data-highlighted="true"]')).toHaveCount(0);
  await expect(beamer.locator("body")).not.toContainText("Leitfrage");
  await expect(page.getByLabel("Lösung A auswählen").locator("option:checked")).toContainText("Lösung B");

  // Hidden while the server is still noting that the suggestion is in use.
  await inUse.fetched;
  await draft.getByRole("button", { name: "Ausblenden" }).click();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  await Promise.all([page.waitForResponse("**/plenum-drafts/*"), inUse.deliver()]);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(draft).toHaveCount(0);
  await expect(page.getByText("Ausgeblendete Plenumsvorschläge (1)")).toBeVisible();
  expect(errors).toEqual([]);
});
