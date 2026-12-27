import { expect, type Locator, type Page } from "@playwright/test";

export interface ViewportSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly hasTouch?: boolean;
}

export const VIEWPORTS = {
  smallPhone: { name: "Small Phone (320x568)", width: 320, height: 568, hasTouch: true },
  phonePortrait: { name: "Phone Portrait (390x844)", width: 390, height: 844, hasTouch: true },
  phoneLandscape: { name: "Phone Landscape (844x390)", width: 844, height: 390, hasTouch: true },
  tabletPortrait: { name: "Tablet Portrait (768x1024)", width: 768, height: 1024, hasTouch: true },
  tabletLandscape: { name: "Tablet Landscape (1024x768)", width: 1024, height: 768, hasTouch: true },
  laptop: { name: "Laptop (1366x768)", width: 1366, height: 768, hasTouch: false },
  desktop: { name: "Desktop (1440x900)", width: 1440, height: 900, hasTouch: false },
} as const satisfies Record<string, ViewportSpec>;

export function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => {
    errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });
  return errors;
}

export async function waitForLayoutSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

export async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  await waitForLayoutSettle(page);
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Document scrollWidth (${metrics.scrollWidth}px) must not exceed innerWidth (${metrics.innerWidth}px) in ${contextLabel}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

export interface UsableBoxOptions {
  readonly minHeight: number;
  readonly minWidth?: number;
  readonly label: string;
}

/**
 * Verifies that a target surface is actually visible, has usable rendered dimensions,
 * and intersects the active viewport (not squished to 0px or pushed completely off-screen).
 */
export async function assertUsableBox(
  page: Page,
  locator: Locator,
  options: UsableBoxOptions,
): Promise<{ readonly x: number; readonly y: number; readonly width: number; readonly height: number }> {
  await expect(locator, `${options.label} must be visible`).toBeVisible();
  await waitForLayoutSettle(page);

  const box = await locator.boundingBox();
  expect(box, `${options.label} must have a non-null bounding box`).not.toBeNull();
  const rect = box!;

  const viewport = page.viewportSize();
  expect(viewport, "Page viewport must be defined").not.toBeNull();
  const vp = viewport!;

  const minWidth = options.minWidth ?? 80;
  expect(
    rect.height,
    `${options.label} height (${Math.round(rect.height)}px) must be >= ${options.minHeight}px`,
  ).toBeGreaterThanOrEqual(options.minHeight);
  expect(
    rect.width,
    `${options.label} width (${Math.round(rect.width)}px) must be >= ${minWidth}px`,
  ).toBeGreaterThanOrEqual(minWidth);

  // Compute visible intersection with viewport so off-screen elements fail.
  const visibleTop = Math.max(0, rect.y);
  const visibleBottom = Math.min(vp.height, rect.y + rect.height);
  const visibleLeft = Math.max(0, rect.x);
  const visibleRight = Math.min(vp.width, rect.x + rect.width);
  const visibleHeight = Math.max(0, visibleBottom - visibleTop);
  const visibleWidth = Math.max(0, visibleRight - visibleLeft);

  expect(
    visibleHeight,
    `${options.label} visible height in viewport (${Math.round(visibleHeight)}px) must be >= ${options.minHeight}px`,
  ).toBeGreaterThanOrEqual(options.minHeight);
  expect(
    visibleWidth,
    `${options.label} visible width in viewport (${Math.round(visibleWidth)}px) must be >= ${minWidth}px`,
  ).toBeGreaterThanOrEqual(minWidth);

  return rect;
}

/**
 * Switches compact (< 840px) bottom navigation tabs via the accessible tablist.
 */
export async function clickMobileNavTab(page: Page, tabName: string | RegExp): Promise<void> {
  const nav = page.locator('nav[aria-label="Ansicht wechseln"]');
  await expect(nav).toBeVisible();
  const tab = nav.getByRole("tab", { name: tabName });
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

/**
 * Signs in as the seeded dev student via the Home Start Page UI button.
 */
export async function loginAsDevStudentOnHome(page: Page): Promise<void> {
  await page.goto("/app", { waitUntil: "domcontentloaded" });
  await expect(page.locator('header[aria-label="Startseite"]')).toBeVisible();
  const devStudentBtn = page.getByRole("button", { name: "Dev: Schüler", exact: true });
  await expect(devStudentBtn).toBeVisible();
  await devStudentBtn.click();
  await expect(page.getByText(/Schüler:in \(Dev\)/i).first()).toBeVisible({ timeout: 10_000 });
}

/**
 * Verifies that zero bytes are stored in localStorage and sessionStorage.
 */
export async function assertZeroBrowserStorage(page: Page): Promise<void> {
  const storageCounts = await page.evaluate(() => ({
    localStorageLength: window.localStorage.length,
    sessionStorageLength: window.sessionStorage.length,
  }));
  expect(storageCounts.localStorageLength, "localStorage must remain empty").toBe(0);
  expect(storageCounts.sessionStorageLength, "sessionStorage must remain empty").toBe(0);
}

/**
 * Installs a lightweight visualViewport mock before page load so touch tests can
 * simulate an iPad/iPhone virtual keyboard opening (driving `<CodeSymbolBar>`).
 */
export async function installVirtualKeyboardMock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    let insetPx = 0;
    let scale = 1;
    let panPx = 0;

    // Like iOS Safari, where zooming shrinks the inner size but not the layout viewport.
    for (const key of ["innerWidth", "innerHeight"] as const) {
      const readUnzoomed = Object.getOwnPropertyDescriptor(window, key)!.get!;
      Object.defineProperty(window, key, {
        configurable: true,
        get: () => readUnzoomed.call(window) / scale,
      });
    }

    const fakeVv = {
      get width() {
        return document.documentElement.clientWidth / scale;
      },
      get height() {
        return Math.max(120, document.documentElement.clientHeight - insetPx) / scale;
      },
      get offsetTop() {
        return panPx;
      },
      get offsetLeft() {
        return 0;
      },
      get pageTop() {
        return 0;
      },
      get pageLeft() {
        return 0;
      },
      get scale() {
        return scale;
      },
      addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
        listeners.get(type)?.delete(cb);
      },
    };

    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      get: () => fakeVv,
    });

    (window as unknown as Record<string, unknown>)["__oideSetKeyboardInset"] = (
      nextInset: number,
      nextScale: number,
      nextPan: number,
    ) => {
      const inset = Math.max(0, Math.round(nextInset));
      // Browsers report a keyboard or zoom only as "resize" on visualViewport, a mere pan as
      // "scroll". The window itself keeps its size.
      const isPan = inset === insetPx && nextScale === scale && nextPan !== panPx;
      scale = nextScale;
      panPx = nextPan;
      insetPx = inset;
      const evt = new Event(isPan ? "scroll" : "resize");
      for (const cb of listeners.get(evt.type) ?? []) {
        if (typeof cb === "function") {
          cb(evt);
        } else {
          cb.handleEvent(evt);
        }
      }
    };
  });
}

/**
 * `scale` simulates pinch-zoom or the iOS focus zoom, `panPx` how far the browser moved the visible
 * area down, both with or without an open keyboard.
 */
export async function setVirtualKeyboardInset(
  page: Page,
  insetPx: number,
  { scale = 1, panPx = 0 }: { readonly scale?: number; readonly panPx?: number } = {},
): Promise<void> {
  await page.evaluate(([nextInset, nextScale, nextPan]) => {
    const fn = (window as unknown as Record<string, unknown>)["__oideSetKeyboardInset"];
    if (typeof fn === "function") {
      (fn as (inset: number, scale: number, pan: number) => void)(nextInset, nextScale, nextPan);
    }
  }, [insetPx, scale, panPx] as const);
  await waitForLayoutSettle(page);
}

export interface ServedBlocksFile {
  /** What the server answers from now on. Both can change during a test. */
  content: string;
  frozen: boolean | undefined;
  readonly writes: readonly string[];
  readonly replacements: number;
}

/** Serves `content` as the pupil's file of the course task and records every attempt to save. */
export async function replaceBlocksFile(
  page: Page,
  content: string,
  { frozen }: { readonly frozen?: boolean } = {},
): Promise<ServedBlocksFile> {
  const file = { content, frozen, writes: [] as string[], replacements: 0 };
  await page.route("**/api/v2/**", async (route) => {
    const request = route.request();
    if (request.method() === "PUT" && request.url().includes("/files/")) {
      file.writes.push(request.url());
    }
    const response = await route.fetch();
    const body = await response.text();
    if (!body.includes('"blocks.json"')) {
      await route.fulfill({ response, body });
      return;
    }
    const json = JSON.parse(body, (key, value: unknown) => {
      if (key === "frozen" && file.frozen !== undefined) {
        return file.frozen;
      }
      if (typeof value === "object" && value !== null && "content" in value && "path" in value) {
        file.replacements += 1;
        return { ...value, content: file.content };
      }
      return value;
    }) as unknown;
    await route.fulfill({ response, json });
  });
  return file;
}

export async function openCourseBlocksTask(page: Page): Promise<void> {
  const courses = page.locator('section[aria-label="Meine Kurse und Aufgaben"]');
  await courses.getByRole("button", { name: /Kl\. 6/ }).first().click();
  await courses
    .getByRole("button", { name: /^(Öffnen|Weiterarbeiten)$/i })
    .first()
    .click();
}
