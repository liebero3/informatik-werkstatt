import { expect, test } from "@playwright/test";

// Other tests open the first assignment of the two other demo courses and expect a certain editor.
const SHARED_COURSE_SLUG = "2026-27/diff9-python-web";
const TEACHER_DIAGRAM = JSON.stringify({
  version: 2,
  model: { type: "InputNode", text: "Eingabe a", followElement: { type: "TaskNode", text: "a = a + 1" } },
});

test.describe("Agent-API: structograms", () => {
  // The editor may save its own version of the diagram on opening.
  for (const [name, starterFiles] of [
    ["without starter files", []],
    ["with a diagram of the teacher", [{ path: "diagram.json", content: TEACHER_DIAGRAM }]],
  ] as const) {
    test(`an opened structogram ${name} is not work of the learner`, async ({ page, playwright, baseURL }) => {
      const teacher = await playwright.request.newContext({ baseURL: baseURL! });
      const agent = await playwright.request.newContext({ baseURL: baseURL! });
      const login = await teacher.post("/api/v2/auth/dev-login", {
        data: { role: "teacher", mode: "bearer" },
      });
      const { accessToken } = (await login.json()) as { accessToken: string };
      const headers = { authorization: `Bearer ${accessToken}` };
      const courses = (await (await teacher.get("/api/v2/courses", { headers })).json()) as {
        id: string;
        slug: string;
      }[];
      const course = courses.find((candidate) => candidate.slug === SHARED_COURSE_SLUG)!;
      const slug = `e2e/struktogramm-${Date.now()}-${test.info().workerIndex}`;
      const created = await teacher.post(`/api/v2/courses/${course.id}/assignments`, {
        headers,
        data: { slug, title: "Struktogramm", moduleKind: "struktogramm", starterFiles },
      });
      expect(created.status()).toBe(201);
      const key = await teacher.post("/api/v2/cockpit/agent-keys", {
        headers,
        data: {
          name: slug,
          profile: "nightly-daemon",
          scopes: ["submissions:read"],
          expiresInDays: 1,
        },
      });
      const { token } = (await key.json()) as { token: string };
      const readSubmission = async () => {
        const res = await agent.get(
          `/api/v2/agent/assignments/${encodeURIComponent(slug)}/submissions?courseSlug=${encodeURIComponent(SHARED_COURSE_SLUG)}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(res.status()).toBe(200);
        const { submissions } = (await res.json()) as {
          submissions: { unchangedFromStarter: boolean }[];
        };
        return submissions[0]!;
      };

      await page.goto(
        `/app/kurs/${encodeURIComponent(SHARED_COURSE_SLUG)}/${encodeURIComponent(slug)}`,
      );
      await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
      const editor = page.locator("struktolab-editor");
      await expect(editor).toBeVisible();
      await page.waitForTimeout(3_000);
      expect((await readSubmission()).unchangedFromStarter).toBe(true);

      await editor.evaluate((element) => {
        const diagram = element as unknown as {
          saveJSON(): string;
          change(tree: Record<string, unknown>): void;
        };
        diagram.change({ ...JSON.parse(diagram.saveJSON()), text: "Meine Eingabe" });
      });
      await expect.poll(async () => (await readSubmission()).unchangedFromStarter).toBe(false);

      await teacher.dispose();
      await agent.dispose();
    });
  }
});
