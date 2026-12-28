import { expect, test, type Page } from "@playwright/test";

const API = "/api/v2";
const COURSE_SLUG = "2026-27/q1-q2-informatik";

const editor = (page: Page) => page.locator(".cm-editor .cm-content").first();
const searchDialog = (page: Page) => page.getByRole("dialog", { name: "Suchen & Ersetzen" });

/** Creates a Java task in the demo course and returns the learner's own workspace. */
async function createJavaWorkspace(page: Page, content: string) {
  const signIn = async (role: "teacher" | "student") => {
    const res = await page.request.post(`${API}/auth/dev-login`, {
      data: { role, mode: "bearer" },
    });
    const { accessToken } = (await res.json()) as { accessToken: string };
    return { authorization: `Bearer ${accessToken}` };
  };
  const teacher = await signIn("teacher");
  const courses = (await (
    await page.request.get(`${API}/courses`, { headers: teacher })
  ).json()) as { id: string; slug: string }[];
  const course = courses.find((c) => c.slug === COURSE_SLUG)!;
  const name = `suche-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(`${API}/courses/${course.id}/assignments`, {
    headers: teacher,
    data: {
      slug: `e2e/${name}`,
      title: name,
      moduleKind: "java",
      starterFiles: [{ path: "Main.java", content }],
    },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };

  const student = await signIn("student");
  const openWorkspace = async () =>
    (await (
      await page.request.post(`${API}/assignments/${id}/open`, { headers: student })
    ).json()) as { id: string; files: { path: string; content: string }[] };
  return {
    id: (await openWorkspace()).id,
    savedText: async () => (await openWorkspace()).files[0]?.content,
  };
}

async function openWorkspace(page: Page, id: string, button: string, query = ""): Promise<void> {
  await page.goto(`/app/workspace/${id}${query}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: button }).first().click();
  await expect(editor(page)).toBeVisible();
}

async function replaceAll(page: Page, query: string, replacement: string): Promise<void> {
  await editor(page).press("ControlOrMeta+Shift+f");
  await searchDialog(page).getByLabel("Suchbegriff").fill(query);
  await searchDialog(page).getByLabel("Ersetzen durch").fill(replacement);
  await searchDialog(page).getByRole("button", { name: /^Alle ersetzen/ }).click();
}

for (const kind of ["blocks", "automata", "struktogramm"]) {
  test(`${kind}: the search offers no replacing in the stored JSON`, async ({ page }) => {
    await page.goto(`/app/werkstatt/${kind}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Suchen öffnen" }).click();
    await expect(searchDialog(page).getByRole("note")).toContainText("Ersetzen ausgeschaltet");
    await expect(searchDialog(page).getByLabel("Suchbegriff")).toBeVisible();
    await expect(searchDialog(page).getByLabel("Ersetzen durch")).toHaveCount(0);
  });
}

test("replacing leaves locked regions unchanged and says so", async ({ page }) => {
  const locked = "// @oide:locked-start\nint zahl = 1;\n// @oide:locked-end\n";
  const workspace = await createJavaWorkspace(page, `${locked}int doppelt = zahl * 2;\n`);
  await openWorkspace(page, workspace.id, "Dev: Schüler");

  await replaceAll(page, "zahl", "wert");
  await expect(searchDialog(page).getByRole("status")).toContainText(
    "1 Treffer in 1 Datei(en) ersetzt · 1 Treffer übersprungen (gesperrt).",
  );
  await expect.poll(workspace.savedText).toBe(`${locked}int doppelt = wert * 2;\n`);
});

test("undoing a replacement keeps what the partner has written since", async ({
  browser,
  page: student,
}) => {
  test.setTimeout(60_000);
  const workspace = await createJavaWorkspace(student, "int drucker = 1;\n");
  const teacherContext = await browser.newContext();
  try {
    const teacher = await teacherContext.newPage();
    await openWorkspace(student, workspace.id, "Dev: Schüler", "?collab=join");
    await openWorkspace(teacher, workspace.id, "Dev: Lehrkraft", "?collab=help");
    for (const page of [student, teacher]) {
      await expect(page.getByRole("region", { name: "Partnerarbeit", exact: true })).toContainText(
        "Synchron",
        { timeout: 15_000 },
      );
    }

    await replaceAll(student, "drucker", "warteliste");
    await expect(editor(teacher)).toContainText("int warteliste = 1;");
    await editor(teacher).press("ControlOrMeta+Home");
    await teacher.keyboard.type("// Tipp der Lehrkraft ");
    await expect(editor(student)).toContainText("Tipp der Lehrkraft");

    await searchDialog(student).getByRole("button", { name: "Rückgängig" }).click();
    await expect(searchDialog(student).getByRole("status")).toContainText(
      "Rückgängig übersprungen: Main.java (Inzwischen geändert).",
    );
    await expect(editor(teacher)).toContainText("Tipp der Lehrkraft");
    await expect.poll(workspace.savedText).toContain("Tipp der Lehrkraft");
  } finally {
    await teacherContext.close();
  }
});
