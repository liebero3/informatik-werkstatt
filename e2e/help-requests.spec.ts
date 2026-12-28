import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "./helpers.js";
import { paletteButton, program } from "./blocks-helpers.js";

const STUDENT = "anna@preview.local";
const OTHER_STUDENT = "ben@preview.local";
type Headers = Record<string, string>;

// The queue belongs to a course, so the tests take turns; each browser project has its own course.
// Not the course of year 6: other specs open the first task listed there.
// They wait for several polls of 5 seconds each, one even for a hanging answer, hence the longer timeout.
test.describe.configure({ mode: "default", timeout: 90_000 });

async function signIn(page: Page, role: "teacher" | "student", username: string): Promise<Headers> {
  const res = await page.request.post("/api/v2/auth/dev-login", {
    data: { role, username, mode: "bearer" },
  });
  return { authorization: `Bearer ${((await res.json()) as { accessToken: string }).accessToken}` };
}

/** The dev login button signs in to this account from now on. */
const signInAs = (page: Page, username: string) =>
  page.route("**/api/v2/auth/dev-login", (route) =>
    route.continue({
      postData: JSON.stringify({ ...route.request().postDataJSON(), username }),
    }),
  );

/** Creates a task, opens it for the student and empties the queue of the course. */
async function setUp(page: Page, moduleKind: "python" | "blocks") {
  const teacher = await signIn(page, "teacher", "demo-teacher");
  const student = await signIn(page, "student", STUDENT);
  const courseSlug =
    test.info().project.name === "webkit"
      ? "2026-27/q1-q2-informatik"
      : "2026-27/diff9-python-web";
  const courses = (await (
    await page.request.get("/api/v2/courses", { headers: teacher })
  ).json()) as { id: string; slug: string; title: string }[];
  const course = courses.find(({ slug }) => slug === courseSlug)!;
  const slug = `e2e/hilferuf-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers: teacher,
    data: {
      slug,
      title: slug,
      moduleKind,
      starterFiles: [
        moduleKind === "blocks"
          ? { path: "blocks.json", content: "" }
          : { path: "main.py", content: "print('start')\n" },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const assignmentId = ((await created.json()) as { id: string }).id;
  const opened = await page.request.post(`/api/v2/assignments/${assignmentId}/open`, {
    headers: student,
  });
  const workspaceId = ((await opened.json()) as { id: string }).id;
  const queueUrl = `/api/v2/courses/${course.id}/help-requests`;
  await page.request.delete(`${queueUrl}/mine`, { headers: student });

  const readQueue = async () =>
    (
      (await (await page.request.get(queueUrl, { headers: teacher })).json()) as {
        requests: { id: string; note?: string }[];
      }
    ).requests;
  return {
    course,
    otherCourse: courses.find(({ id }) => id !== course.id)!,
    workspaceId,
    readQueue,
    raiseByApi: () =>
      page.request.post(queueUrl, { headers: student, data: { topicTag: "logic", workspaceId } }),
    lowerByApi: () => page.request.delete(`${queueUrl}/mine`, { headers: student }),
    setStatus: async (status: "claimed" | "resolved") => {
      const [request] = await readQueue();
      const res = await page.request.patch(`${queueUrl}/${request!.id}`, {
        headers: teacher,
        data: { status },
      });
      expect(res.status()).toBe(200);
    },
    openAsStudent: async ({ sharedDevice = false } = {}) => {
      await signInAs(page, STUDENT);
      await page.goto(`/app/kurs/${encodeURIComponent(courseSlug)}/${encodeURIComponent(slug)}`);
      if (sharedDevice) {
        await page.getByLabel(/Gemeinsames Gerät/).check();
      }
      await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
      await expect(page.locator(".cm-content").first()).toContainText("start");
    },
  };
}

const helpBar = (page: Page) => page.getByRole("region", { name: "Ruhig Hand heben" });
const handButton = (page: Page, name: string) =>
  page.getByRole("banner").getByRole("button", { name, exact: true });

test("learners see that somebody takes care, that it is settled, and find their hand after a reload", async ({
  page,
}) => {
  const { openAsStudent, readQueue, setStatus } = await setUp(page, "python");
  await openAsStudent();
  await handButton(page, "Hand heben").click();
  await helpBar(page).getByLabel("Kurze Notiz (optional)").fill("Schleife endet nie");
  await helpBar(page).getByRole("button", { name: "Hand heben" }).click();
  await expect(helpBar(page).getByRole("status")).toHaveText(
    "Gemeldet. Du bist als Nächstes dran.",
  );
  await expect(handButton(page, "Hand gehoben")).toBeVisible();
  expect(await readQueue()).toMatchObject([{ note: "Schleife endet nie" }]);

  await openAsStudent();
  await handButton(page, "Hand gehoben").click();
  await expect(helpBar(page).getByLabel("Kurze Notiz (optional)")).toHaveValue(
    "Schleife endet nie",
  );

  await setStatus("claimed");
  await expect(handButton(page, "Hilfe kommt")).toBeVisible();
  await expect(helpBar(page).getByRole("status")).toContainText("Übernommen");
  await setStatus("resolved");
  await expect(handButton(page, "Hand heben")).toBeVisible();
  await expect(helpBar(page).getByRole("status")).toContainText("Erledigt");
});

test("without a connection the hand is not raised, and the request follows by itself", async ({
  page,
}) => {
  const { openAsStudent, readQueue } = await setUp(page, "python");
  await openAsStudent();
  await handButton(page, "Hand heben").click();
  await page.context().setOffline(true);
  await helpBar(page).getByRole("button", { name: "Hand heben" }).click();
  await expect(helpBar(page).getByRole("status")).toContainText("Noch nicht gesendet");
  await expect(handButton(page, "Nicht gesendet")).toHaveAttribute("aria-pressed", "false");
  await page.context().setOffline(false);
  await expect(handButton(page, "Hand gehoben")).toBeVisible();
  expect(await readQueue()).toHaveLength(1);

  await page.route("**/help-requests/mine", (route) =>
    route.request().method() === "DELETE" ? route.fulfill({ status: 500, json: {} }) : route.fallback(),
  );
  await helpBar(page).getByRole("button", { name: "Erledigt" }).click();
  await expect(helpBar(page).getByRole("status")).toContainText("Noch nicht zurückgezogen");
  await expect(handButton(page, "Hand gehoben")).toBeVisible();
  expect(await readQueue()).toHaveLength(1);
  await page.unroute("**/help-requests/mine");
  await expect(helpBar(page).getByRole("status")).toHaveText("Meldung zurückgezogen.");
  expect(await readQueue()).toEqual([]);
});

test("after a reload the hand is found again even if the first attempts fail", async ({ page }) => {
  const { openAsStudent, raiseByApi, lowerByApi } = await setUp(page, "python");
  await raiseByApi();
  await page.route("**/help-requests/mine", (route) => route.abort("internetdisconnected"));
  await openAsStudent();
  await expect(handButton(page, "Hand heben")).toBeVisible();
  await page.unroute("**/help-requests/mine");
  await expect(handButton(page, "Hand gehoben")).toBeVisible();
  await lowerByApi();
});

for (const wayOut of ["Abmelden", "iPad leeren"]) {
  test(`after „${wayOut}“ the next person does not find the note of the one before`, async ({
    page,
  }) => {
    const { openAsStudent } = await setUp(page, "python");
    await openAsStudent({ sharedDevice: true });
    await handButton(page, "Hand heben").click();
    const note = helpBar(page).getByLabel("Kurze Notiz (optional)");
    await note.fill("privat");
    if (wayOut === "Abmelden") {
      await page.getByRole("button", { name: "Abmelden", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "Weitere Aktionen" }).click();
      await page.getByText("iPad leeren", { exact: true }).click();
      await page.getByRole("button", { name: "Jetzt leeren" }).click();
    }
    const login = page.getByRole("button", { name: "Dev: Schüler", exact: true });
    await login.waitFor();
    await signInAs(page, OTHER_STUDENT);
    await login.click();
    await expect(page.getByRole("button", { name: "Abmelden", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Python", exact: true }).first().click();
    await expect(helpBar(page)).toHaveCount(0);
    await handButton(page, "Hand heben").click();
    await expect(note).toBeEnabled();
    await expect(note).toHaveValue("");
  });
}

test("the cockpit counts requests in every tab and in the window title", async ({ page }) => {
  const { course, otherCourse, raiseByApi, lowerByApi } = await setUp(page, "python");
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
  await page.getByRole("button", { name: course.title }).click();
  await expect(page.getByText("Keine offenen Hilferufe")).toBeVisible();
  await expect(page).toHaveTitle(/^Informatik-Werkstatt/);

  expect((await raiseByApi()).status()).toBe(201);
  await expect(page.getByText("1 offener Hilferuf", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Hilfe" })).toContainText("1");
  await expect(page).toHaveTitle(/^\(1\) Informatik-Werkstatt/);
  await lowerByApi();
  await expect(page.getByText("Keine offenen Hilferufe")).toBeVisible();
  await expect(page).toHaveTitle(/^Informatik-Werkstatt/);

  // While the queue cannot be reached, nobody can tell whether it is still empty.
  await page.route("**/help-requests", (route) => route.abort("internetdisconnected"));
  const unknown = page.getByText("Hilferufe gerade nicht bekannt");
  await expect(unknown).toBeVisible();
  // That the queue was empty some time ago does not count when coming back from another course,
  // even before the next answer.
  await Promise.all([
    page.waitForEvent("requestfailed", (request) =>
      request.url().endsWith(`/courses/${otherCourse.id}/help-requests`),
    ),
    page.getByRole("button", { name: otherCourse.title }).click(),
  ]);
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/help-requests", async (route) => {
    await held;
    await route.abort("internetdisconnected");
  });
  const courseButton = page.getByRole("button", { name: course.title });
  await courseButton.click();
  await expect(courseButton).toHaveAttribute("aria-current", "true");
  await expect(unknown).toBeVisible({ timeout: 3_000 });
  release();
  await page.getByRole("tab", { name: "Hilfe" }).click();
  const failure = page.getByText("Live-Hilfe-Queue konnte nicht geladen werden");
  await expect(failure).toBeVisible();
  await page.getByRole("tab", { name: "Unterricht" }).click();
  await expect(unknown).toBeVisible();
  await expect(failure).toHaveCount(0);
  await page.getByRole("tab", { name: "Hilfe" }).click();
  await expect(failure).toBeVisible();
  await page.unroute("**/help-requests");
  await expect(page.getByText("Aktuell keine offenen Hilfe-Anfragen in diesem Kurs.")).toBeVisible();
  await expect(failure).toHaveCount(0);
  await page.getByRole("tab", { name: "Unterricht" }).click();
  await expect(page.getByText("Keine offenen Hilferufe")).toBeVisible();
});

test("helpers watch a blocks program instead of editing it", async ({ page }) => {
  const pageErrors = trackPageErrors(page);
  const { course, workspaceId, raiseByApi, lowerByApi } = await setUp(page, "blocks");
  await raiseByApi();
  await page.goto("/cockpit", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Dev-Login/i }).first().click();
  await page.getByRole("button", { name: course.title }).click();
  await page.getByRole("tab", { name: "Hilfe" }).click();
  const [teacher] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("link", { name: "Ansehen" }).click(),
  ]);
  const writes: string[] = [];
  teacher.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/workspaces/")) {
      writes.push(`${request.method()} ${request.url()}`);
    }
  });
  const login = teacher.getByRole("button", { name: "Dev: Lehrkraft", exact: true });
  await login.or(program(teacher)).first().waitFor();
  if (await login.isVisible()) {
    await login.click();
  }
  await expect(teacher.getByRole("note", { name: "Ansehen, nicht mitschreiben" })).toBeVisible();
  await expect(program(teacher)).toBeVisible();
  await expect(teacher.getByLabel("Block-Vorlage auswählen")).toBeDisabled();
  await expect(paletteButton(teacher, "gehe")).toHaveCount(0);
  await teacher.keyboard.press("Control+k");
  const commands = teacher.getByRole("dialog", { name: "Befehlspalette" });
  for (const name of [/Manuellen Snapshot speichern/, /Beamer-Schutz aktivieren/]) {
    await expect(commands.getByRole("option", { name })).toBeDisabled();
  }
  await teacher.keyboard.press("Escape");

  // The learner saves, and the helper sees it without doing anything, even if one answer never comes.
  let isHanging = false;
  await teacher.route(`**/api/v2/workspaces/${workspaceId}`, async (route) => {
    if (isHanging) {
      await route.continue();
    }
    isHanging = true;
  });
  const student = await signIn(page, "student", STUDENT);
  const detail = (await (
    await page.request.get(`/api/v2/workspaces/${workspaceId}`, { headers: student })
  ).json()) as { files: { id: string; version: number }[] };
  const [file] = detail.files;
  const saved = await page.request.put(`/api/v2/workspaces/${workspaceId}/files/${file!.id}`, {
    headers: student,
    data: {
      content: JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "turtle",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "go", kind: "turtle_forward", steps: { kind: "number", value: 77 } },
            ],
          },
        ],
      }),
      expectedVersion: file!.version,
      clientSessionId: "e2e",
      clientSeq: 1,
    },
  });
  expect(saved.status()).toBe(200);
  await expect(program(teacher)).toContainText("77", { timeout: 30_000 });
  expect(writes).toEqual([]);
  expect(pageErrors).toEqual([]);
  await lowerByApi();
});
