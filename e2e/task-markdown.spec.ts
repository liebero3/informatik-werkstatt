import { expect, test } from "@playwright/test";
import { VIEWPORTS, assertNoHorizontalOverflow, trackPageErrors } from "./helpers.js";

test("Task text and practice questions show formatted code instead of Markdown characters", async ({
  page,
}) => {
  const pageErrors = trackPageErrors(page);
  await page.setViewportSize({ width: VIEWPORTS.laptop.width, height: VIEWPORTS.laptop.height });
  await page.goto("/app/werkstatt/automata", { waitUntil: "domcontentloaded" });

  const sidebarTabs = page.getByRole("tablist", { name: "Seitenleisten-Ansicht" });
  await sidebarTabs.getByRole("tab", { name: "Aufgabe", exact: true }).click();
  const quote = page.locator(".oide-markdown blockquote");
  await expect(quote).toContainText("Freie Werkstatt:");
  await expect(quote).not.toContainText(">");

  await sidebarTabs.getByRole("tab", { name: "Kurse", exact: true }).click();
  await page.getByRole("button", { name: "Üben (PRIMM & Parsons)" }).click();
  const practice = page.locator('section[aria-label="PRIMM-Übung"]');
  await expect(practice.locator("label code")).toHaveText("1011");
  await expect(practice).not.toContainText("`");

  await practice.getByRole("textbox").fill("verworfen");
  await practice.getByRole("button", { name: "Vorhersage festhalten" }).click();
  await practice.getByRole("button", { name: "Selbstcheck / Auflösung anzeigen" }).click();
  await expect(practice.getByText("wird verworfen")).toBeVisible();
  await expect(practice).not.toContainText("`");
  await expect(page.locator('section[aria-label="Werkstatt-Check"]')).not.toContainText("`");

  await assertNoHorizontalOverflow(page, "practice tab");
  expect(pageErrors).toEqual([]);
});
