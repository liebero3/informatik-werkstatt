import { expect, test, type Locator, type Page } from "@playwright/test";
import { VIEWPORTS, assertUsableBox, trackPageErrors } from "./helpers.js";

const STATE = 'g[role="button"][aria-label^="Zustand "]';

async function openAutomata(page: Page, size: { width: number; height: number }): Promise<Locator> {
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.goto("/app/werkstatt/automata", { waitUntil: "domcontentloaded" });
  const viewport = page.locator('.oide-diagram-viewport[aria-label="Interaktiver Automaten-Graph"]');
  await assertUsableBox(page, viewport, { minHeight: 90, minWidth: 240, label: "Automata viewport" });
  await expect(viewport.locator(STATE).first()).toBeVisible();
  return viewport;
}

/** Lists everything of the automaton that is cut off or covered by the button bar. */
async function findFitProblems(viewport: Locator): Promise<string[]> {
  return viewport.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const bar = el.querySelector(".oide-diagram-controls")!.getBoundingClientRect();
    const problems: string[] = [];
    for (const part of el.querySelectorAll("svg > g > g")) {
      const box = part.getBoundingClientRect();
      const name = part.getAttribute("aria-label") ?? `Übergang ${part.textContent}`;
      if (
        box.left < view.left ||
        box.top < view.top ||
        box.right > view.right ||
        box.bottom > view.bottom
      ) {
        problems.push(`${name} cut off`);
      }
      if (
        box.left < bar.right &&
        box.right > bar.left &&
        box.top < bar.bottom &&
        box.bottom > bar.top
      ) {
        problems.push(`${name} covered`);
      }
    }
    return problems;
  });
}

async function centerOf(locator: Locator): Promise<{ x: number; y: number }> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Dispatches wheel events at the center of the target. */
async function wheel(target: Locator, init: WheelEventInit, count = 1): Promise<void> {
  await target.evaluate(
    (el, { init, count }) => {
      const box = el.getBoundingClientRect();
      const clientX = box.left + box.width / 2;
      const clientY = box.top + box.height / 2;
      for (let i = 0; i < count; i += 1) {
        el.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX, clientY, ...init }),
        );
      }
    },
    { init, count },
  );
}

const zoomLabel = (viewport: Locator) =>
  viewport.getByRole("button", { name: "Ansicht zurücksetzen" });

async function readZoomPercent(viewport: Locator): Promise<number> {
  return Number.parseInt((await zoomLabel(viewport).textContent()) ?? "", 10);
}

test.describe("Diagram viewport — fit, zoom and pan", () => {
  for (const [name, size] of [
    ["320x568", VIEWPORTS.smallPhone],
    ["390x844", VIEWPORTS.phonePortrait],
    ["844x390", VIEWPORTS.phoneLandscape],
    ["768x1024", VIEWPORTS.tabletPortrait],
    ["1920x1080", { width: 1920, height: 1080 }],
    ["2560x1440", { width: 2560, height: 1440 }],
  ] as const) {
    test(`shows the whole automaton on ${name} when opened, extended and fitted`, async ({ page }) => {
      const pageErrors = trackPageErrors(page);
      const viewport = await openAutomata(page, size);
      await expect.poll(() => findFitProblems(viewport)).toEqual([]);

      const addState = page.getByRole("button", { name: "+ Zustand" });
      await addState.click();
      await addState.click();
      await expect(viewport.locator(STATE)).toHaveCount(4);
      await expect.poll(() => findFitProblems(viewport)).toEqual([]);

      await viewport.focus();
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("+");
      await viewport.getByRole("button", { name: "Diagramm einpassen" }).click();
      await expect.poll(() => findFitProblems(viewport)).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }

  test("wheel zooms around the pointer, trackpad swipes pan, buttons zoom around the center", async ({
    page,
  }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const state = viewport.locator(`${STATE} >> nth=1`).locator("circle").last();
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const percent = await readZoomPercent(viewport);
    const start = await centerOf(state);

    // Two-finger swipe: many small events move the diagram and leave the zoom alone
    await wheel(state, { deltaY: 4 }, 12);
    await wheel(state, { deltaX: 5 }, 8);
    await expect.poll(async () => (await centerOf(state)).y).toBeCloseTo(start.y - 48, 0);
    expect((await centerOf(state)).x).toBeCloseTo(start.x - 40, 0);
    expect(await readZoomPercent(viewport)).toBe(percent);

    // Mouse wheel (line based) and trackpad pinch zoom while the state stays below the pointer.
    // Events right after a swipe still belong to the swipe, so pause like a person would.
    await page.waitForTimeout(250);
    const beforeZoom = await centerOf(state);
    await wheel(state, { deltaY: -3, deltaMode: 1 }, 3);
    await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThan(percent * 1.3);
    const afterWheel = await readZoomPercent(viewport);
    await wheel(state, { deltaY: -4, ctrlKey: true }, 5);
    await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThan(afterWheel * 1.15);
    const afterZoom = await centerOf(state);
    expect(afterZoom.x).toBeCloseTo(beforeZoom.x, 0);
    expect(afterZoom.y).toBeCloseTo(beforeZoom.y, 0);

    // Buttons: the middle of the diagram stays in the middle of the viewport
    await viewport.getByRole("button", { name: "Diagramm einpassen" }).click();
    await expect.poll(() => readZoomPercent(viewport)).toBe(percent);
    const content = viewport.locator("svg");
    const contentCenter = await centerOf(content);
    const viewportCenter = await centerOf(viewport);
    for (let i = 0; i < 4; i += 1) {
      await viewport.getByRole("button", { name: "Vergrößern" }).click();
    }
    await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThan(percent * 2);
    const ratio = 1.2 ** 4;
    const zoomedCenter = await centerOf(content);
    expect(zoomedCenter.x).toBeCloseTo(
      viewportCenter.x + (contentCenter.x - viewportCenter.x) * ratio,
      0,
    );
    expect(zoomedCenter.y).toBeCloseTo(
      viewportCenter.y + (contentCenter.y - viewportCenter.y) * ratio,
      0,
    );
  });

  test("trackpad pinch zooms as far as the fingers move", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Pinch input needs the Chrome DevTools Protocol");
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const state = viewport.locator(`${STATE} >> nth=1`).locator("circle").last();
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const percent = await readZoomPercent(viewport);
    const start = await centerOf(state);

    // Unlike dispatched events, these carry the `wheelDeltaY` values of a real trackpad.
    const cdp = await page.context().newCDPSession(page);
    const pinch = (scaleFactor: number) =>
      cdp.send("Input.synthesizePinchGesture", { ...start, scaleFactor, gestureSourceType: "mouse" });
    await pinch(1.3);
    await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent * 1.3 - 3);
    expect(await readZoomPercent(viewport)).toBeLessThanOrEqual(percent * 1.3 + 3);
    const zoomed = await centerOf(state);
    expect(Math.abs(zoomed.x - start.x)).toBeLessThan(2);
    expect(Math.abs(zoomed.y - start.y)).toBeLessThan(2);

    await pinch(1 / 1.3);
    await expect.poll(() => readZoomPercent(viewport)).toBeLessThanOrEqual(percent + 3);
    expect(await readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent - 3);
  });

  test("Safari trackpad pinch zooms the diagram instead of the page", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const state = viewport.locator(`${STATE} >> nth=1`).locator("circle").last();
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const percent = await readZoomPercent(viewport);
    const start = await centerOf(state);

    // Safari on macOS reports a pinch as gesture events with the scale since the gesture started.
    const gesture = (steps: readonly (readonly [type: string, scale: number])[]) =>
      state.evaluate(
        (el, { steps, start }) =>
          steps.map(([type, scale]) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.assign(event, { scale, clientX: start.x, clientY: start.y });
            return !el.dispatchEvent(event);
          }),
        { steps, start },
      );
    const prevented = await gesture([
      ["gesturestart", 1],
      ["gesturechange", 1.2],
      ["gesturechange", 1.5],
      ["gestureend", 1.5],
    ]);
    expect(prevented.slice(0, 3)).toEqual([true, true, true]);
    await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent * 1.5 - 2);
    expect(await readZoomPercent(viewport)).toBeLessThanOrEqual(percent * 1.5 + 2);
    const zoomed = await centerOf(state);
    expect(zoomed.x).toBeCloseTo(start.x, 0);
    expect(zoomed.y).toBeCloseTo(start.y, 0);

    // Every gesture starts at scale 1 again
    await gesture([
      ["gesturestart", 1],
      ["gesturechange", 1 / 1.5],
      ["gestureend", 1 / 1.5],
    ]);
    await expect.poll(() => readZoomPercent(viewport)).toBeLessThanOrEqual(percent + 2);
    expect(await readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent - 2);
  });

  test("clicking a state with a slightly moving mouse selects it without moving it", async ({
    page,
  }) => {
    const viewport = await openAutomata(page, VIEWPORTS.tabletPortrait);
    const state = viewport.locator(STATE).nth(1);
    const circle = state.locator("circle").last();
    const readPosition = async () => [
      Number(await circle.getAttribute("cx")),
      Number(await circle.getAttribute("cy")),
    ];
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const position = await readPosition();
    const heightBefore = (await viewport.boundingBox())!.height;
    const start = await centerOf(circle);

    // Selecting opens the tool row, which shrinks the diagram and shifts it below the pointer.
    // So nothing may happen before the button is released.
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 1, start.y);
    await page.mouse.move(start.x + 1, start.y + 1);
    await expect.poll(() => centerOf(circle)).toEqual(start);
    expect((await viewport.boundingBox())!.height).toBe(heightBefore);
    await page.mouse.up();
    await expect(state).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(async () => (await viewport.boundingBox())!.height)
      .toBeLessThan(heightBefore);
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    expect(await readPosition()).toEqual(position);

    // A real drag still moves the state in the document
    const grab = await centerOf(circle);
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x - 60, grab.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await readPosition())[0]).toBeLessThan(position[0]! - 20);
  });

  test("only the left mouse button moves the view, and only while it is down", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const state = viewport.locator(STATE).first().locator("circle").last();
    const start = await centerOf(state);
    const box = (await viewport.boundingBox())!;
    const empty = { x: box.x + 20, y: box.y + box.height - 60 };
    for (const button of ["right", "middle"] as const) {
      await page.mouse.move(empty.x, empty.y);
      await page.mouse.down({ button });
      await page.mouse.move(empty.x + 60, empty.y - 40, { steps: 4 });
      await page.mouse.up({ button });
    }

    // A dialog or another window can swallow the release
    await page.evaluate(() => {
      window.addEventListener("pointerup", (event) => event.stopImmediatePropagation(), {
        capture: true,
        once: true,
      });
    });
    await page.mouse.move(empty.x, empty.y);
    await page.mouse.down();
    await page.mouse.up();
    await page.mouse.move(empty.x + 60, empty.y - 40, { steps: 4 });
    await page.waitForTimeout(200);
    expect(await centerOf(state)).toEqual(start);

    await page.mouse.move(empty.x, empty.y);
    await page.mouse.down();
    await page.mouse.move(empty.x + 60, empty.y - 40, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await centerOf(state)).x).toBeCloseTo(start.x + 60, 0);
  });

  test("a mouse button released outside does not stop the diagram from fitting", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.phonePortrait);
    await expect.poll(() => findFitProblems(viewport)).toEqual([]);
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 1);
    await page.mouse.down();
    await page.mouse.move(box.x + 20, box.y - 2);
    await page.mouse.up();

    // The other example has different dimensions
    await page.getByLabel("Beispiel-Automat laden").selectOption("ends-with-ab-nfa");
    await expect(viewport.locator(STATE)).toHaveCount(3);
    const canvas = viewport.locator(".oide-diagram-canvas");
    await page.waitForTimeout(200);
    const shown = await canvas.getAttribute("style");
    await viewport.getByRole("button", { name: "Diagramm einpassen" }).click();
    await page.waitForTimeout(200);
    expect(await canvas.getAttribute("style")).toBe(shown);
  });

  test.describe("Touch", () => {
    test.use({ hasTouch: true });

    test("pinch zooms around the fingers, even when they land on a state", async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== "chromium", "Multi-touch input needs the Chrome DevTools Protocol");
      const viewport = await openAutomata(page, VIEWPORTS.tabletLandscape);
      const firstState = viewport.locator(STATE).first();
      const circle = firstState.locator("circle").last();
      // Selecting a state opens its tool row and resizes the diagram, so do that first.
      await firstState.tap();
      await expect(firstState).toHaveAttribute("aria-pressed", "true");
      await expect.poll(() => findFitProblems(viewport)).toEqual([]);
      const percent = await readZoomPercent(viewport);
      const documentPosition = [await circle.getAttribute("cx"), await circle.getAttribute("cy")];
      const c = await centerOf(circle);

      const cdp = await page.context().newCDPSession(page);
      /** `touchEnd` lifts exactly the listed fingers. */
      const touch = (
        type: "touchStart" | "touchMove" | "touchEnd",
        fingers: readonly { readonly id: number; readonly x: number }[],
      ) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: fingers.map(({ id, x }) => ({ id, x, y: c.y })),
        });
      // Both fingers start on the state itself and spread symmetrically from 20 to 40 px.
      await touch("touchStart", [{ id: 0, x: c.x - 10 }]);
      await touch("touchStart", [
        { id: 0, x: c.x - 10 },
        { id: 1, x: c.x + 10 },
      ]);
      for (const d of [12, 15, 18, 20]) {
        await touch("touchMove", [
          { id: 0, x: c.x - d },
          { id: 1, x: c.x + d },
        ]);
      }
      await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent * 2 - 2);
      expect(await readZoomPercent(viewport)).toBeLessThanOrEqual(percent * 2 + 2);
      const zoomed = await centerOf(circle);
      expect(Math.abs(zoomed.x - c.x)).toBeLessThan(2);
      expect(Math.abs(zoomed.y - c.y)).toBeLessThan(2);

      // Safari sends gesture events on top of the touch input; they must not zoom a second time.
      await circle.evaluate((el) => {
        const event = new Event("gesturechange", { bubbles: true, cancelable: true });
        el.dispatchEvent(Object.assign(event, { scale: 0.5, clientX: 0, clientY: 0 }));
      });
      await page.waitForTimeout(100);
      expect(await readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent * 2 - 2);

      // Lifting one finger continues as a pan, and the state itself was never dragged.
      await touch("touchEnd", [{ id: 1, x: c.x + 20 }]);
      await touch("touchMove", [{ id: 0, x: c.x + 10 }]);
      await expect.poll(async () => (await centerOf(circle)).x).toBeCloseTo(zoomed.x + 30, 0);
      await touch("touchEnd", [{ id: 0, x: c.x + 10 }]);
      expect([await circle.getAttribute("cx"), await circle.getAttribute("cy")]).toEqual(
        documentPosition,
      );
    });

    test("a second finger turns a started drag into a pinch and leaves the state in place", async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== "chromium", "Multi-touch input needs the Chrome DevTools Protocol");
      const viewport = await openAutomata(page, VIEWPORTS.tabletLandscape);
      const firstState = viewport.locator(STATE).first();
      const circle = firstState.locator("circle").last();
      await expect.poll(() => findFitProblems(viewport)).toEqual([]);
      const percent = await readZoomPercent(viewport);
      const readPosition = async () => [
        await circle.getAttribute("cx"),
        await circle.getAttribute("cy"),
      ];
      const position = await readPosition();
      const c = await centerOf(circle);
      const cdp = await page.context().newCDPSession(page);
      const first = (x: number) => ({ id: 0, x, y: c.y });
      const second = (x: number) => ({ id: 1, x, y: c.y });
      const touch = (
        type: "touchStart" | "touchMove" | "touchEnd",
        touchPoints: readonly { readonly id: number; readonly x: number; readonly y: number }[],
      ) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [...touchPoints] });

      await touch("touchStart", [first(c.x)]);
      await touch("touchMove", [first(c.x - 10)]);
      await expect.poll(readPosition).not.toEqual(position);
      await touch("touchStart", [first(c.x - 10), second(c.x + 30)]);
      await touch("touchMove", [first(c.x - 30), second(c.x + 50)]);
      await expect.poll(readPosition).toEqual(position);
      await expect.poll(() => readZoomPercent(viewport)).toBeGreaterThanOrEqual(percent * 2 - 2);

      // The first finger goes on as a pan, although it went down on the state
      await touch("touchEnd", [second(c.x + 50)]);
      const zoomed = await centerOf(circle);
      await touch("touchMove", [first(c.x)]);
      await expect.poll(async () => (await centerOf(circle)).x).toBeCloseTo(zoomed.x + 30, 0);
      await touch("touchEnd", [first(c.x)]);
      await expect(firstState).toHaveAttribute("aria-pressed", "false");
      expect(await readPosition()).toEqual(position);
      await expect(page.getByRole("button", { name: "Rückgängig" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    });
  });
});
