import { expect, type Locator, type Page } from "@playwright/test";

/** Shared by the specs of the blocks workshop. Files and tasks: see `helpers.ts`. */

export async function openBlocks(
  page: Page,
  viewport: { width: number; height: number },
  template?: string,
): Promise<void> {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.goto("/app/werkstatt/blocks", { waitUntil: "domcontentloaded" });
  await expect(program(page)).toBeVisible();
  if (template !== undefined) {
    await loadTemplate(page, template);
  }
}

/** Safari takes the focus away from everything when a button is tapped or clicked. */
export async function imitateSafariFocus(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.addEventListener("mousedown", (event) => {
      if (!event.defaultPrevented && (event.target as Element).closest("button") !== null) {
        event.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur();
      }
    });
  });
}

export const program = (page: Page): Locator => page.getByRole("group", { name: "Blockprogramm" });

export const blockButton = (page: Page, name: string): Locator =>
  program(page).getByRole("button", { name, exact: true });

export const seamAfter = (page: Page, name: string): Locator =>
  program(page).getByRole("button", { name: `Hier einfügen: nach „${name}“`, exact: true });

export const paletteButton = (page: Page, name: string): Locator =>
  page.locator("#oide-blocks-palette-drawer").getByRole("button", { name, exact: true });

export const templateSelect = (page: Page): Locator => page.getByLabel("Block-Vorlage auswählen");

export const replaceDialog = (page: Page): Locator =>
  page.getByRole("alertdialog", { name: "Dein Programm durch die Vorlage ersetzen?" });

export async function loadTemplate(page: Page, id: string): Promise<void> {
  await templateSelect(page).selectOption(id);
  await replaceDialog(page).getByRole("button", { name: "Programm ersetzen" }).click();
}

/** Reads the nesting from the page: `Wiederhole 4 mal(…)`, both parts of a condition with `|`. */
export function readStructure(page: Page): Promise<string> {
  return program(page).evaluate((root) => {
    const read = (list: Element): string =>
      [...list.children]
        .filter((child) => child.matches("[data-block-id]"))
        .map((block) => {
          const name = block.querySelector(".oide-blk-name")?.getAttribute("aria-label") ?? "?";
          const bodies = [...block.children].filter((c) => c.matches(".oide-blk-mouth"));
          return bodies.length === 0 ? name : `${name}(${bodies.map(read).join(" | ")})`;
        })
        .join(", ");
    return [...root.querySelectorAll("section")].map(read).join(" / ");
  });
}
