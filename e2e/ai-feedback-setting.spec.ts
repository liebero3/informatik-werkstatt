import { expect, test } from "@playwright/test";
import {
  assertNoHorizontalOverflow,
  loginAsDevStudentOnHome,
  trackPageErrors,
  VIEWPORTS,
} from "./helpers.js";

const SETTING_URL = "**/api/v2/auth/ai-feedback";

test("Widerspruch gegen KI-Auswertung lässt sich per Tastatur setzen und bleibt gespeichert", async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  // The login button signs in an account of its own here: other tests share the usual one.
  const username = `ki-${Date.now()}-${test.info().workerIndex}`;
  await page.route("**/api/v2/auth/dev-login", (route) =>
    route.continue({
      postData: JSON.stringify({ ...(route.request().postDataJSON() as object), username }),
    }),
  );
  await loginAsDevStudentOnHome(page);

  const panel = page.getByRole("region", { name: "KI-Auswertung" });
  const checkbox = panel.getByRole("checkbox", { name: "Meine Abgaben nicht mit KI auswerten" });
  const status = panel.getByRole("status");
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await page.setViewportSize(VIEWPORTS.smallPhone);
  await assertNoHorizontalOverflow(page, "KI-Auswertung");
  await page.setViewportSize(VIEWPORTS.laptop);

  let writes = 0;
  let releaseFirstWrite = () => {};
  const firstWriteReleased = new Promise<void>((resolve) => {
    releaseFirstWrite = resolve;
  });
  await page.route(SETTING_URL, async (route) => {
    if (route.request().method() === "PUT") {
      writes += 1;
      await firstWriteReleased;
    }
    await route.continue();
  });

  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toHaveAttribute("aria-disabled", "true");
  // Ignored while the first change is being saved.
  await page.keyboard.press("Space");
  await expect(checkbox).not.toBeChecked();
  releaseFirstWrite();
  await expect(status).toHaveText("Gespeichert. Deine Abgaben werden nicht mit KI ausgewertet.");
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeFocused();
  expect(writes).toBe(1);

  await page.keyboard.press("Space");
  await expect(status).toHaveText("Gespeichert. Deine Abgaben dürfen mit KI ausgewertet werden.");
  await expect(checkbox).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();

  // Loads the page again and signs in again.
  await loginAsDevStudentOnHome(page);
  await expect(checkbox).toBeChecked();

  await page.unroute(SETTING_URL);
  await page.route(SETTING_URL, (route) =>
    route.request().method() === "PUT" ? route.abort() : route.continue(),
  );
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(status).toHaveText("Nicht gespeichert. Bitte versuche es noch einmal.");
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeFocused();

  // Loads the page again and signs in again.
  await loginAsDevStudentOnHome(page);
  await expect(checkbox).toBeChecked();
  expect(errors).toEqual([]);
});
