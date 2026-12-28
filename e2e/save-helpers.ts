import { expect, test, type Page } from "@playwright/test";

export const SAVE_URL = /\/api\/v2\/workspaces\/\d+\/files\/\d+$/;

export const editorText = (page: Page) => page.locator(".cm-content").first();
export const statusBar = (page: Page) => page.getByRole("contentinfo", { name: "Statusleiste" });

/**
 * Creates an assignment of its own, so that parallel tests never share a workspace, and opens it.
 * Returns its title.
 */
export async function openNewAssignment(
  page: Page,
  content: string,
  options?: { readonly sharedDevice?: boolean },
): Promise<string> {
  const login = await page.request.post("/api/v2/auth/dev-login", {
    data: { role: "teacher", mode: "bearer" },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  const courseSlug = "2026-27/q1-q2-informatik";
  const courses = (await (await page.request.get("/api/v2/courses", { headers })).json()) as {
    id: string;
    slug: string;
  }[];
  const slug = `e2e/speichern-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(
    `/api/v2/courses/${courses.find((c) => c.slug === courseSlug)!.id}/assignments`,
    {
      headers,
      data: {
        slug,
        title: slug,
        moduleKind: "python",
        starterFiles: [{ path: "main.py", content }],
      },
    },
  );
  expect(created.status()).toBe(201);
  await page.goto(`/app/kurs/${encodeURIComponent(courseSlug)}/${encodeURIComponent(slug)}`);
  if (options?.sharedDevice === true) {
    await page.getByLabel(/Gemeinsames Gerät/).check();
  }
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  await expect(editorText(page)).toContainText("start");
  return slug;
}

export async function typeAtStart(page: Page, text: string): Promise<void> {
  await editorText(page).press("ControlOrMeta+Home");
  await page.keyboard.type(text);
}
