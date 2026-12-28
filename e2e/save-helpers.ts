import { expect, test, type Page } from "@playwright/test";

export const SAVE_URL = /\/api\/v2\/workspaces\/\d+\/files\/\d+$/;

export const editorText = (page: Page) => page.locator(".cm-content").first();
export const statusBar = (page: Page) => page.getByRole("contentinfo", { name: "Statusleiste" });

export interface NewAssignmentOptions {
  readonly sharedDevice?: boolean;
  /** Button of the account that opens the assignment; a learner by default. */
  readonly account?: string;
  /** Stays signed in to this account with a cookie, as after a school login. */
  readonly keepSignedIn?: "student" | "teacher";
  /** A web project of these files instead of a Python program. */
  readonly webFiles?: readonly { readonly path: string; readonly content: string }[];
}

/** Replaces the session cookie of this browser, as a school login does. */
export async function signInWithCookie(page: Page, role: "student" | "teacher"): Promise<void> {
  const status = await page.evaluate(async (data) => {
    const response = await fetch("/api/v2/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    return response.status;
  }, { role, mode: "cookie" });
  expect(status).toBe(200);
}

/**
 * Creates an assignment of its own, so that parallel tests never share a workspace, and opens it.
 * Returns its title.
 */
export async function openNewAssignment(
  page: Page,
  content: string,
  options: NewAssignmentOptions = {},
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
        moduleKind: options.webFiles !== undefined ? "web" : "python",
        starterFiles: options.webFiles ?? [{ path: "main.py", content }],
      },
    },
  );
  expect(created.status()).toBe(201);
  await page.goto(`/app/kurs/${encodeURIComponent(courseSlug)}/${encodeURIComponent(slug)}`);
  if (options.sharedDevice === true) {
    await page.getByLabel(/Gemeinsames Gerät/).check();
  }
  if (options.keepSignedIn !== undefined) {
    await signInWithCookie(page, options.keepSignedIn);
    await page.reload();
  } else {
    await page
      .getByRole("button", { name: options.account ?? "Dev: Schüler", exact: true })
      .click();
  }
  await expect(editorText(page)).toContainText("start");
  return slug;
}

export async function typeAtStart(page: Page, text: string): Promise<void> {
  await editorText(page).press("ControlOrMeta+Home");
  await page.keyboard.type(text);
}
