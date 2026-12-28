import { expect, test, type Locator, type Page } from "@playwright/test";
import { VIEWPORTS, trackPageErrors } from "./helpers.js";

const PRESETS = "Beispiel-Automat laden";
const COURSE_SLUG = "2026-27/q1-q2-informatik";

/** Opens the default automaton: q0 and q1 side by side, a loop on each, an arrow in each direction. */
async function openAutomata(
  page: Page,
  size: { readonly width: number; readonly height: number },
): Promise<Locator> {
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.goto("/app/werkstatt/automata", { waitUntil: "domcontentloaded" });
  const viewport = page.locator('.oide-diagram-viewport[aria-label="Interaktiver Automaten-Graph"]');
  await expect(viewport.locator(stateNamed("q1"))).toBeVisible();
  return viewport;
}

const stateNamed = (name: string) => `g[role="button"][aria-label^="Zustand ${name}"]`;
const edges = (viewport: Locator) =>
  viewport.locator('g[role="button"][aria-label^="Übergang von "]');
const edgePanel = (page: Page) => page.getByText(/^Kante q\d → q\d:$/);
const FOCUS_RING = ".oide-diagram-focus-ring:visible";
const undoButton = (page: Page) => page.getByRole("button", { name: "Rückgängig" });
const redoButton = (page: Page) => page.getByRole("button", { name: "Wiederholen" });

interface Circle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
}

async function circleOf(viewport: Locator, name: string): Promise<Circle> {
  const box = (await viewport.locator(stateNamed(name)).locator("circle").last().boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width };
}

async function documentPosition(viewport: Locator, name: string): Promise<readonly number[]> {
  const circle = viewport.locator(stateNamed(name)).locator("circle").last();
  return [Number(await circle.getAttribute("cx")), Number(await circle.getAttribute("cy"))];
}

/** Waits until the diagram has not moved for a few frames. */
async function settled(viewport: Locator, name = "q0"): Promise<Circle> {
  let last = await circleOf(viewport, name);
  await expect
    .poll(async () => {
      const previous = last;
      last = await circleOf(viewport, name);
      return Math.hypot(last.x - previous.x, last.y - previous.y, last.width - previous.width);
    })
    .toBeLessThan(0.1);
  return last;
}

/** A point `distance` pixels beside the middle of the arrow. */
async function pointBesideEdge(viewport: Locator, label: string, distance: number) {
  return edges(viewport)
    .and(viewport.locator(`[aria-label^="${label}"]`))
    .locator("path")
    .last()
    .evaluate((el, distance) => {
      const path = el as SVGPathElement;
      const ctm = path.getScreenCTM()!;
      const half = path.getTotalLength() / 2;
      const a = path.getPointAtLength(half).matrixTransform(ctm);
      const b = path.getPointAtLength(half + 1).matrixTransform(ctm);
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      return {
        x: a.x - ((b.y - a.y) / length) * distance,
        y: a.y + ((b.x - a.x) / length) * distance,
      };
    }, distance);
}

/** Opens a workspace with two files of the same content, `erster.json` and `zweiter.json`. */
async function openTwoFiles(page: Page, moduleKind: string, document: object): Promise<void> {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/app", { waitUntil: "domcontentloaded" });
  const loginResponse = page.waitForResponse(/\/api\/v2\/auth\/dev-login$/);
  await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  const { accessToken } = (await (await loginResponse).json()) as { accessToken: string };
  const content = JSON.stringify(document);
  const created = await page.request.post("/api/v2/workspaces", {
    headers: { authorization: `Bearer ${accessToken}` },
    data: {
      title: "Zwei Dateien",
      moduleKind,
      files: ["erster.json", "zweiter.json"].map((path) => ({ path, content })),
    },
  });
  expect(created.ok()).toBe(true);
  await page.evaluate(
    (route) => {
      history.pushState(null, "", route);
      dispatchEvent(new PopStateEvent("popstate"));
    },
    `/app/workspace/${((await created.json()) as { id: string }).id}`,
  );
}

/** Creates an automata assignment in the demo course and opens it as a learner. */
async function openTask(page: Page, starterFiles: readonly object[], preset = "practice") {
  const logIn = async (role: "teacher" | "student") => {
    const login = await page.request.post("/api/v2/auth/dev-login", { data: { role } });
    const { accessToken } = (await login.json()) as { accessToken: string };
    return { authorization: `Bearer ${accessToken}` };
  };
  const teacher = await logIn("teacher");
  const courses = await page.request.get("/api/v2/courses", { headers: teacher });
  const course = ((await courses.json()) as { id: string; slug: string }[]).find(
    ({ slug }) => slug === COURSE_SLUG,
  )!;
  const slug = `e2e/automat-${Date.now()}-${test.info().workerIndex}`;
  const created = await page.request.post(`/api/v2/courses/${course.id}/assignments`, {
    headers: teacher,
    data: { slug, title: slug, moduleKind: "automata", preset, starterFiles },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };

  await page.setViewportSize({ width: 1366, height: 768 });
  const reopen = async () => {
    await page.goto(`/app/kurs/${encodeURIComponent(COURSE_SLUG)}/${encodeURIComponent(slug)}`);
    await page.getByRole("button", { name: "Dev: Schüler", exact: true }).click();
  };
  await reopen();
  const student = await logIn("student");
  return {
    reopen,
    change: async (details: object) => {
      const detail = await page.request.get(`/api/v2/assignments/${id}`, { headers: teacher });
      const { updatedAt } = (await detail.json()) as { updatedAt: string };
      const changed = await page.request.patch(`/api/v2/assignments/${id}`, {
        headers: teacher,
        data: { ...details, expectedUpdatedAt: updatedAt },
      });
      expect(changed.ok(), await changed.text()).toBe(true);
    },
    readFile: async () => {
      const opened = await page.request.post(`/api/v2/assignments/${id}/open`, { headers: student });
      return ((await opened.json()) as { files: { content: string }[] }).files[0]!.content;
    },
  };
}

async function openFile(page: Page, path: string): Promise<void> {
  await page.getByRole("tab", { name: "Projektdateien" }).click();
  await page.getByRole("button", { name: path }).click();
}

test.describe("Automata editor — drawing and editing", () => {
  test("a dragged state stays below the mouse while everything else stands still", async ({
    page,
  }) => {
    const pageErrors = trackPageErrors(page);
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const q0 = await settled(viewport);
    const q1 = await circleOf(viewport, "q1");
    const before = await documentPosition(viewport, "q1");

    // Grab the state off its center: it must not jump to the mouse either.
    const grab = { x: q1.x + 10, y: q1.y - 8 };
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i += 1) {
      await page.mouse.move(grab.x + i * 10, grab.y + i * 5);
    }
    // A trembling hand must not push the state further
    for (let i = 0; i < 20; i += 1) {
      await page.mouse.move(grab.x + 120 + (i % 2) * 2, grab.y + 60);
    }
    await page.mouse.move(grab.x + 120, grab.y + 60);
    await expect.poll(async () => (await circleOf(viewport, "q1")).x).toBeCloseTo(q1.x + 120, -0.5);
    const dragged = await circleOf(viewport, "q1");
    expect(Math.abs(dragged.x - q1.x - 120)).toBeLessThan(2);
    expect(Math.abs(dragged.y - q1.y - 60)).toBeLessThan(2);
    expect(Math.abs(dragged.width - q1.width)).toBeLessThan(1);
    const q0During = await circleOf(viewport, "q0");
    expect(Math.hypot(q0During.x - q0.x, q0During.y - q0.y)).toBeLessThan(1);

    await page.mouse.up();
    await expect(viewport.locator(stateNamed("q1"))).toHaveAttribute("aria-pressed", "true");
    const after = await documentPosition(viewport, "q1");
    expect(after[0]).toBeGreaterThan(before[0]!);
    // The whole drag is one step
    await undoButton(page).click();
    await expect.poll(() => documentPosition(viewport, "q1")).toEqual(before);
    await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    await redoButton(page).click();
    await expect.poll(() => documentPosition(viewport, "q1")).toEqual(after);
    expect(pageErrors).toEqual([]);
  });

  test("only the left mouse button moves a state", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const { x, y } = await settled(viewport, "q1");
    const position = await documentPosition(viewport, "q1");
    await page.mouse.move(x, y);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(x - 40, y + 30, { steps: 4 });
    await page.mouse.up({ button: "right" });
    await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    expect(await documentPosition(viewport, "q1")).toEqual(position);
  });

  for (const [name, key] of [
    ["undo", "ControlOrMeta+z"],
    ["delete", "Delete"],
  ] as const) {
    test(`a state that ${name} takes away during a drag comes back where it was`, async ({ page }) => {
      const viewport = await openAutomata(page, VIEWPORTS.laptop);
      await page.getByRole("button", { name: "+ Zustand" }).click();
      const q2 = viewport.locator(stateNamed("q2"));
      const { x, y } = await settled(viewport, "q2");
      const position = await documentPosition(viewport, "q2");

      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 40, y + 30, { steps: 4 });
      await expect.poll(() => documentPosition(viewport, "q2")).not.toEqual(position);
      await q2.focus();
      await page.keyboard.press(key);
      await expect(q2).toHaveCount(0);
      await page.mouse.up();
      await (name === "undo" ? redoButton(page) : undoButton(page)).click();
      await expect(q2).toHaveCount(1);
      expect(await documentPosition(viewport, "q2")).toEqual(position);
    });
  }

  test("the mouse selects an arrow next to its line, deselects it and deletes it", async ({
    page,
  }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await settled(viewport);
    await expect(edges(viewport)).toHaveCount(4);

    const beside = await pointBesideEdge(viewport, "Übergang von q0 nach q1", 8);
    await page.mouse.click(beside.x, beside.y);
    await expect(edgePanel(page)).toHaveText("Kante q0 → q1:");
    await settled(viewport);

    // Moving the view keeps the selection, a click on the empty area ends it
    const box = (await viewport.boundingBox())!;
    const empty = { x: box.x + 12, y: box.y + box.height - 12 };
    const q0 = await circleOf(viewport, "q0");
    await page.mouse.move(empty.x, empty.y);
    await page.mouse.down();
    await page.mouse.move(empty.x + 30, empty.y - 20, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await circleOf(viewport, "q0")).x).toBeCloseTo(q0.x + 30, 0);
    await expect(edgePanel(page)).toBeVisible();
    await page.mouse.click(empty.x, empty.y);
    await expect(edgePanel(page)).toHaveCount(0);

    await edges(viewport).locator("text").getByText("1", { exact: true }).first().click();
    await expect(edgePanel(page)).toHaveText("Kante q0 → q1:");
    await page.getByTitle("Übergang löschen").click();
    await expect(edges(viewport)).toHaveCount(3);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(edges(viewport)).toHaveCount(4);
    await expect(edgePanel(page)).toHaveCount(0);

    // A new state is selected instead of the arrow
    await edges(viewport).locator("text").getByText("1", { exact: true }).first().click();
    await expect(edgePanel(page)).toBeVisible();
    await page.getByRole("button", { name: "+ Zustand" }).click();
    await expect(viewport.locator(stateNamed("q2"))).toHaveAttribute("aria-pressed", "true");
    await expect(edgePanel(page)).toHaveCount(0);
  });

  test("states and arrows can be reached, moved and deleted with the keyboard", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "Safari tabs through elements only when set up to");
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await viewport.focus();
    // Zoom buttons come first
    for (let i = 0; i < 5; i += 1) {
      await page.keyboard.press("Tab");
    }
    const firstEdge = edges(viewport).first();
    await expect(firstEdge).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(edgePanel(page)).toHaveText("Kante q0 → q0:");
    await page.keyboard.press("Delete");
    await expect(edges(viewport)).toHaveCount(3);
    await expect(viewport).toBeFocused();

    const q1 = viewport.locator(stateNamed("q1"));
    for (let i = 0; i < 4 + 3 + 2; i += 1) {
      await page.keyboard.press("Tab");
    }
    await expect(q1).toBeFocused();
    await page.keyboard.press("Space");
    await expect(q1).toHaveAttribute("aria-pressed", "true");
    const [x, y] = await documentPosition(viewport, "q1");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => documentPosition(viewport, "q1")).toEqual([x! + 20, y! - 10]);
    await page.keyboard.press("Delete");
    await expect(q1).toHaveCount(0);
    await expect(edges(viewport)).toHaveCount(0);

    // Deleting, moving (keys in a row are one step) and deleting the loop
    await page.keyboard.press("ControlOrMeta+z");
    await expect(q1).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => documentPosition(viewport, "q1")).toEqual([x, y]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(edges(viewport)).toHaveCount(4);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(edges(viewport)).toHaveCount(3);

    // Deleting took the focus ring away, undoing a move keeps it
    await expect(viewport.locator(FOCUS_RING)).toHaveCount(0);
    await q1.press("ArrowRight");
    await expect(viewport.locator(FOCUS_RING)).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => documentPosition(viewport, "q1")).toEqual([x, y]);
    await expect(viewport.locator(FOCUS_RING)).toHaveCount(1);

    // Undo can take the focused state away; when it comes back it has no focus and shows no ring
    await page.getByRole("button", { name: "+ Zustand" }).press("Enter");
    const q2 = viewport.locator(stateNamed("q2"));
    await q2.press("Enter");
    await expect(viewport.locator(FOCUS_RING)).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(q2).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(q2).toHaveCount(1);
    await expect(viewport.locator(FOCUS_RING)).toHaveCount(0);
  });

  test("deleting a state right after it got the focus does not move the view away", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "Safari tabs through elements only when set up to");
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await settled(viewport);
    const q1 = viewport.locator(stateNamed("q1"));
    await viewport.focus();
    await page.keyboard.press("Tab"); // from now on focus is keyboard focus
    // Both within one frame, as with a fast typist on a slow computer
    await q1.evaluate((el) => {
      (el as SVGGElement).focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });
    await expect(q1).toHaveCount(0);
    const deleted = await settled(viewport);
    await viewport.getByRole("button", { name: "Diagramm einpassen" }).click();
    const fitted = await settled(viewport);
    expect(Math.hypot(deleted.x - fitted.x, deleted.y - fitted.y)).toBeLessThan(1);
  });

  test("keyboard focus brings hidden parts into view without breaking the fit button", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "Safari tabs through elements only when set up to");
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await settled(viewport);
    const area = (await viewport.boundingBox())!;
    const zoomIn = viewport.getByRole("button", { name: "Vergrößern" });
    const isInView = async (name: string) => {
      const { x, y, width } = await circleOf(viewport, name);
      const r = width / 2;
      return (
        x - r >= area.x &&
        x + r <= area.x + area.width &&
        y - r >= area.y &&
        y + r <= area.y + area.height
      );
    };
    const readScroll = () => viewport.evaluate((el) => [el.scrollLeft, el.scrollTop]);

    for (let i = 0; i < 6; i += 1) {
      await zoomIn.click();
    }
    await expect.poll(() => isInView("q0")).toBe(false);
    await expect.poll(() => isInView("q1")).toBe(false);

    // Three more buttons and four arrows come before q0, which is hidden on the left
    for (let i = 0; i < 3 + 4 + 1; i += 1) {
      await page.keyboard.press("Tab");
    }
    await expect(viewport.locator(stateNamed("q0"))).toBeFocused();
    await expect.poll(() => isInView("q0")).toBe(true);
    await page.keyboard.press("Tab");
    await expect(viewport.locator(stateNamed("q1"))).toBeFocused();
    await expect.poll(() => isInView("q1")).toBe(true);
    await expect.poll(readScroll).toEqual([0, 0]);
    await expect(zoomIn).toBeInViewport({ ratio: 1 });

    // "f" on the focused state shows everything again
    await page.keyboard.press("f");
    await expect.poll(() => isInView("q0")).toBe(true);
    await expect.poll(() => isInView("q1")).toBe(true);
    expect(await readScroll()).toEqual([0, 0]);
  });

  test("a typed grammar can be undone and comes back like every other step", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await page.getByRole("tab", { name: "Grammatik" }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    const original = await grammar.inputValue();

    await grammar.fill("S -> a S | ε\n");
    await page.getByRole("button", { name: /Grammatik → / }).click();
    await expect(viewport.locator(stateNamed("q1"))).toHaveCount(0);
    await grammar.fill("S -> b S | ε\n");

    await undoButton(page).click();
    await expect(grammar).toHaveValue("S -> a S | ε\n");
    await undoButton(page).click();
    await expect(viewport.locator(stateNamed("q1"))).toBeVisible();
    await expect(grammar).toHaveValue("S -> a S | ε\n");
    await undoButton(page).click();
    await expect(grammar).toHaveValue(original);
    for (let i = 0; i < 3; i += 1) {
      await redoButton(page).click();
    }
    await expect(grammar).toHaveValue("S -> b S | ε\n");
  });

  test("undo steps, selection and results stay with their file, even if another one has the same content", async ({
    page,
  }) => {
    await openTwoFiles(page, "automata", {
      schema: "oide.automata.v1",
      kind: "dfa",
      alphabet: ["a"],
      states: [{ id: "q0", label: "q0", x: 100, y: 100, isStart: true, isAccepting: true }],
      transitions: [],
    });

    const states = page.locator('g[role="button"][aria-label^="Zustand "]');
    await expect(states).toHaveCount(1);
    await page.getByRole("button", { name: "+ Zustand" }).click();
    await expect(states).toHaveCount(2);
    await undoButton(page).click();
    await expect(states).toHaveCount(1);
    await expect(redoButton(page)).toHaveAttribute("aria-disabled", "false");

    await openFile(page, "zweiter.json");
    await expect(redoButton(page)).toHaveAttribute("aria-disabled", "true");
    await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");
    await expect(states).toHaveCount(1);

    // Selection, example, results and typed grammar belong to one file as well
    await page.getByLabel(PRESETS).selectOption("even-ones-dfa");
    await expect(states).toHaveCount(2);
    await states.first().click();
    await expect(states.first()).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("tab", { name: "Simulation" }).click();
    await page.getByRole("button", { name: "Beispielwörter testen" }).click();
    await expect(page.getByText(/^Wörter zum Beispiel /)).toBeVisible();
    await page.getByRole("tab", { name: "Grammatik" }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    await grammar.fill("S -> b S | ε\n");
    await openFile(page, "erster.json");
    await expect(states.first()).toHaveAttribute("aria-pressed", "false");
    await page.getByRole("tab", { name: "Grammatik" }).click();
    await expect(grammar).not.toHaveValue("S -> b S | ε\n");
    await page.getByRole("tab", { name: "Simulation" }).click();
    await expect(page.getByText(/^Wörter zum Beispiel /)).toHaveCount(0);
    await expect(page.getByLabel(PRESETS)).toHaveValue("");
  });

  for (const { moduleKind, document, away, button, target } of [
    {
      moduleKind: "automata",
      document: {
        schema: "oide.automata.v1",
        kind: "dfa",
        alphabet: ["a"],
        states: [{ id: "q0", label: "q0", x: 100, y: 100, isStart: true, isAccepting: true }],
        transitions: [],
      },
      away: "Umwandlung",
      button: /^Automat → Reguläre Grammatik/,
      target: "Grammatik",
    },
    {
      moduleKind: "blocks",
      document: {
        schema: "oide.blocks.v1",
        mode: "turtle",
        fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      },
      away: "Variablen",
      button: /^Ausführen/,
      target: "Bühne",
    },
  ]) {
    test(`${moduleKind}: the first click opens the tab „${target}“ in every file`, async ({ page }) => {
      await openTwoFiles(page, moduleKind, document);
      const showResult = async () => {
        await page.getByRole("tab", { name: away }).click();
        await page.getByRole("button", { name: button }).first().click();
        await expect(page.getByRole("tab", { name: target })).toHaveAttribute("aria-selected", "true");
      };
      await showResult();
      await showResult();
      for (const path of ["zweiter.json", "erster.json"]) {
        await page.getByRole("tab", { name: away }).click();
        await openFile(page, path);
        await expect(page.locator('[aria-current="page"]', { hasText: path })).toBeVisible();
        // A request from the other file must not take effect here
        await expect(page.getByRole("tab", { name: away })).toHaveAttribute("aria-selected", "true");
        await showResult();
      }
    });
  }

  test("an own drawing comes back after loading an example or converting it", async ({ page }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    const presets = page.getByLabel(PRESETS);
    const defaultPreset = await presets.inputValue();
    await page.getByRole("button", { name: "+ Zustand" }).click();
    await expect(viewport.locator(stateNamed("q2"))).toBeVisible();

    await presets.selectOption("ends-with-ab-nfa");
    await expect(viewport.locator("svg")).toHaveAttribute("aria-label", /NFA/);
    await page.getByRole("tab", { name: "Umwandlung" }).click();
    await page.getByRole("button", { name: /^NEA → DEA/ }).click();
    await expect(viewport.locator("svg")).toHaveAttribute("aria-label", /DFA/);

    // The button that was used is outside of the drawing
    await page.keyboard.press("ControlOrMeta+z");
    await expect(viewport.locator("svg")).toHaveAttribute("aria-label", /NFA/);
    await expect(presets).toHaveValue("ends-with-ab-nfa");
    await undoButton(page).click();
    await expect(viewport.locator("svg")).toHaveAttribute("aria-label", /DFA.* 3 /);
    // Tests and target language belong to the example, so it has to come back as well
    await expect(presets).toHaveValue(defaultPreset);
    await redoButton(page).click();
    await expect(presets).toHaveValue("ends-with-ab-nfa");

    // Leaving the alphabet field without a change is no step, and text fields undo themselves
    await page.getByLabel("Alphabet").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("Tab");
    await expect(viewport.locator("svg")).toHaveAttribute("aria-label", /NFA/);
    await expect(redoButton(page)).toHaveAttribute("aria-disabled", "false");
  });

  test("a letter typed at the moment the file is locked does not stay on the screen", async ({
    page,
  }) => {
    const grammarText = "S -> a";
    const content = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["a"],
      states: [{ id: "q0", label: "q0", x: 100, y: 100, isStart: true, isAccepting: true }],
      transitions: [],
      grammarText,
    });
    const task = await openTask(page, [{ path: "automaton.json", content }]);
    await page.getByRole("tab", { name: "Grammatik" }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    await expect(grammar).toHaveValue(grammarText);

    await task.change({
      starterFiles: [
        { path: "automaton.json", content, mode: "readonly" },
        { path: "aufgabe.json", content: "" },
      ],
    });

    // One more key press after the editor was locked, before the browser has drawn the lock
    await grammar.evaluate((field: HTMLTextAreaElement) => {
      const addState = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "+ Zustand",
      )!;
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        if (!field.readOnly) {
          field.value += "b";
          field.dispatchEvent(new InputEvent("input", { bubbles: true }));
        }
        field.dataset["pressed"] = "";
      };
      new MutationObserver(() => {
        if (addState.disabled) {
          port2.postMessage(null);
        }
      }).observe(addState, { attributes: true });
    });
    // The page learns about the lock when it tries to save
    await grammar.press("End");
    await page.keyboard.type("b");
    await expect(grammar).toHaveAttribute("data-pressed", "");
    await expect(grammar).toHaveAttribute("readonly", "");
    await expect(grammar).toHaveValue(grammarText);
  });

  test("results disappear when the automaton changes, but not when it is only moved", async ({
    page,
  }) => {
    const viewport = await openAutomata(page, VIEWPORTS.laptop);
    await page.getByRole("tab", { name: "Umwandlung" }).click();
    const compare = page.getByRole("button", { name: /^Mit Beispiel .* vergleichen/ });
    // Without an example there is nothing to compare with
    await expect(page.getByRole("button", { name: /^NEA → DEA/ })).toBeVisible();
    await expect(compare).toHaveCount(0);

    await page.getByLabel(PRESETS).selectOption("even-ones-dfa");
    await compare.click();
    const proof = page.getByText("Äquivalenz bewiesen: L(A) = L(B)");
    await expect(proof).toBeVisible();
    const q0 = viewport.locator(stateNamed("q0"));
    const [x] = await documentPosition(viewport, "q0");
    await q0.press("ArrowRight");
    await expect.poll(async () => (await documentPosition(viewport, "q0"))[0]).toBe(x! + 10);
    await expect(proof).toBeVisible();

    await page.getByRole("button", { name: "Akzeptierend", exact: true }).click();
    await expect(proof).toHaveCount(0);
    await compare.click();
    await expect(page.getByText("Nicht äquivalent")).toBeVisible();

    await page.getByRole("tab", { name: "Simulation" }).click();
    await page.getByRole("button", { name: "Beispielwörter testen" }).click();
    const report = page.getByText(/^Wörter zum Beispiel /);
    await expect(report).toBeVisible();
    await page.getByRole("button", { name: "Akzeptierend", exact: true }).click();
    await expect(report).toHaveCount(0);
  });

  test("a new task starts empty and keeps a grammar that is not finished yet", async ({ page }) => {
    const task = await openTask(page, []);
    const states = page.locator('g[role="button"][aria-label^="Zustand "]');
    await expect(page.getByText("Noch leer. Lege mit „+ Zustand“ den ersten Zustand an.")).toBeVisible();
    await expect(states).toHaveCount(0);
    await page.getByRole("button", { name: "+ Zustand" }).click();
    await expect(page.locator(`${stateNamed("q0")}[aria-label*="Startzustand"]`)).toBeVisible();

    // Letters in the middle of the text must not send the cursor to the end
    await page.getByRole("tab", { name: "Grammatik" }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    await grammar.fill("# meine Grammatik\nS -> |");
    await grammar.press("ControlOrMeta+Home");
    await page.keyboard.press("End");
    await page.keyboard.type(" für Einsen", { delay: 0 });
    const text = "# meine Grammatik für Einsen\nS -> |";
    await expect(grammar).toHaveValue(text);
    await expect(page.getByRole("alert")).toContainText("Leere Alternative");
    await expect
      .poll(async () => (JSON.parse(await task.readFile()) as { grammarText?: string }).grammarText)
      .toBe(text);

    await task.reopen();
    await expect(states).toHaveCount(1);
    await page.getByRole("tab", { name: "Grammatik" }).click();
    await expect(grammar).toHaveValue(text);

    // Conversions keep the text as well
    await page.getByRole("tab", { name: "Umwandlung" }).click();
    await page.getByRole("button", { name: /^NEA → DEA/ }).click();
    await expect(page.getByText(/^Potenzmengenkonstruktion erfolgreich/)).toBeVisible();
    await page.getByRole("tab", { name: "Grammatik" }).click();
    await expect(grammar).toHaveValue(text);
  });

  test("a file that cannot be read is only replaced on request", async ({ page }) => {
    const broken = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "nea",
      alphabet: ["a"],
      states: [{ id: "z0", label: "z0", x: 100, y: 100, isStart: true, isAccepting: true }],
      transitions: [],
    });
    const task = await openTask(page, [{ path: "automaton.json", content: broken }]);
    const notice = page.getByRole("alert").filter({ hasText: "keinen lesbaren Automaten" });
    await expect(notice).toContainText("Ungültiger Automatentyp");
    await expect(page.locator('g[role="button"][aria-label^="Zustand "]')).toHaveCount(0);
    const addState = page.getByRole("button", { name: "+ Zustand" });
    await expect(addState).toBeDisabled();
    await expect(page.getByLabel(PRESETS)).toBeDisabled();
    expect(await task.readFile()).toBe(broken);

    await notice.getByRole("button", { name: "Datei ersetzen und neu beginnen" }).click();
    await expect(notice).toHaveCount(0);
    await addState.click();
    await expect(page.locator(stateNamed("q0"))).toBeVisible();
    await undoButton(page).click();
    await undoButton(page).click();
    await expect(notice).toBeVisible();
    await redoButton(page).click();
    await redoButton(page).click();
    await expect(page.locator(stateNamed("q0"))).toBeVisible();
  });

  test("a change that makes the automaton too large to be opened again is not made", async ({
    page,
  }) => {
    // Seventh symbol from the end is 1: its DFA has 128 states
    const nfa = {
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["0", "1"],
      states: Array.from({ length: 8 }, (_, i) => ({
        id: `q${i}`,
        label: `q${i}`,
        x: 100 + i * 90,
        y: 100,
        isStart: i === 0,
        isAccepting: i === 7,
      })),
      transitions: [
        { id: "a", from: "q0", to: "q0", symbol: "0" },
        { id: "b", from: "q0", to: "q0", symbol: "1" },
        { id: "c", from: "q0", to: "q1", symbol: "1" },
        ...[1, 2, 3, 4, 5, 6].flatMap((i) =>
          ["0", "1"].map((symbol) => ({
            id: `t${i}-${symbol}`,
            from: `q${i}`,
            to: `q${i + 1}`,
            symbol,
          })),
        ),
      ],
    };
    const content = JSON.stringify(nfa);
    const task = await openTask(page, [{ path: "automaton.json", content }]);
    const states = page.locator('g[role="button"][aria-label^="Zustand "]');
    await page.getByRole("tab", { name: "Umwandlung" }).click();
    await page.getByRole("button", { name: /^NEA → DEA/ }).click();
    const refusal = "Änderung nicht übernommen: Zu viele Zustände (128 > 64).";
    await expect(page.getByRole("alert").filter({ hasText: refusal })).toBeVisible();
    await expect(page.getByLabel("Automaten-Diagnose")).toContainText(refusal);
    await expect(page.getByText(/^Potenzmengenkonstruktion erfolgreich/)).toHaveCount(0);
    await expect(states).toHaveCount(8);
    await expect(undoButton(page)).toHaveAttribute("aria-disabled", "true");

    // The next change works and takes the message away
    await page.getByRole("button", { name: "+ Zustand" }).click();
    await expect(states).toHaveCount(9);
    await expect(page.getByText(refusal)).toHaveCount(0);
    await expect
      .poll(async () => (JSON.parse(await task.readFile()) as typeof nfa).states.length)
      .toBe(9);
  });

  test("a refused conversion says why next to its button and keeps earlier results", async ({
    page,
  }) => {
    // Here the panel covers the drawing and its messages
    await openAutomata(page, { width: 800, height: 900 });
    await page.getByLabel(PRESETS).selectOption("even-ones-dfa");
    await page.getByRole("tab", { name: "Ausgabe" }).click();
    await page.getByRole("button", { name: "Beispielwörter testen" }).click();
    const report = page.getByText(/^Wörter zum Beispiel /);
    await expect(report).toBeVisible();

    // 65 different letters: a correct grammar, but its automaton could not be opened again
    const letters = Array.from({ length: 65 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    await page.getByRole("tab", { name: /^Grammatik/ }).click();
    await page
      .getByLabel("Rechtslineare reguläre Grammatik")
      .fill(`S -> ${letters.map((letter) => `${letter} S`).join(" | ")} | ε`);
    await page.getByRole("button", { name: /Grammatik → / }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Änderung nicht übernommen:" }),
    ).toBeVisible();
    await page.getByRole("tab", { name: /^Test/ }).first().click();
    await expect(report).toBeVisible();
  });

  test("the reason for a failed conversion goes away with the next step", async ({ page }) => {
    await openTask(page, []);
    const alerts = page.getByRole("alert");
    await page.getByRole("tab", { name: "Umwandlung" }).click();
    await page.getByRole("button", { name: /^NEA → DEA/ }).click();
    await expect(alerts).toHaveText("Der Automat enthält keine Zustände.");
    await page.getByRole("button", { name: /^Automat → Reguläre Grammatik/ }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    await expect(grammar).toBeVisible();
    await expect(alerts).toHaveCount(0);

    const convert = page.getByRole("button", { name: /Grammatik → / });
    const names = Array.from({ length: 65 }, (_, i) => `N${i}`);
    await grammar.fill(names.map((name, i) => `${name} -> a ${names[i + 1] ?? "N0"}`).join("\n"));
    await convert.click();
    await expect(alerts).toHaveCount(1);
    await expect(alerts).toContainText("64");
    const letters = Array.from({ length: 65 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    await grammar.fill(`S -> ${letters.join(" | ")}`);
    await expect(alerts).toHaveCount(0);
    await convert.click();
    await expect(alerts).toHaveText("Änderung nicht übernommen: Zu viele Alphabetsymbole (65 > 64).");
  });

  test("an exam offers neither conversions nor examples", async ({ page }) => {
    const content = JSON.stringify({
      schema: "oide.automata.v1",
      kind: "nfa",
      alphabet: ["a"],
      states: [{ id: "q0", label: "q0", x: 100, y: 100, isStart: true, isAccepting: true }],
      transitions: [{ id: "t0", from: "q0", to: "q0", symbol: "a" }],
    });
    await openTask(page, [{ path: "automaton.json", content }], "exam");
    await expect(page.getByRole("status", { name: "Prüfungsmodus" })).toBeVisible();
    await expect(page.locator(stateNamed("q0"))).toBeVisible();
    await expect(page.getByLabel(PRESETS)).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Umwandlung" })).toHaveCount(0);
    await expect(page.getByLabel("Eingabewort für Simulation")).toBeVisible();
    await expect(page.getByRole("button", { name: "Beispielwörter testen" })).toHaveCount(0);

    await page.getByRole("tab", { name: "Grammatik" }).click();
    const grammar = page.getByLabel("Rechtslineare reguläre Grammatik");
    // The grammar of the automaton would be the solution
    await expect(grammar).toHaveValue("");
    await expect(page.getByRole("button", { name: /Automat (erzeugen|aktualisieren)/ })).toHaveCount(0);
    await grammar.fill("S -> a S | ε");
    await expect(page.getByText(/^Gültige rechtslineare Grammatik/)).toBeVisible();
  });

  test("a task that becomes an exam while it is open hides the loaded example", async ({ page }) => {
    const task = await openTask(page, []);
    await page.getByLabel(PRESETS).selectOption("even-ones-dfa");
    const testWords = page.getByRole("button", { name: "Beispielwörter testen" });
    await testWords.click();
    await expect(page.getByText(/^Wörter zum Beispiel /)).toBeVisible();
    await page.getByRole("button", { name: "Weitere Aktionen" }).click();
    await page.getByText(/^Verlauf/).first().click();
    const history = page.getByRole("dialog");
    await history.getByRole("button", { name: "Stand sichern" }).click();
    const restore = history.getByRole("button", { name: "Wiederherstellen", exact: true });
    await expect(restore.first()).toBeVisible();
    // Going back to an earlier version loads the task again, but the editor stays on the page
    await task.change({ dueAt: "2026-01-01T00:00:00.000Z" });
    await task.change({ preset: "exam" });
    await restore.first().click();
    await history.getByRole("button", { name: "Jetzt wiederherstellen" }).click();
    await expect(page.getByRole("status", { name: "Prüfungsmodus" })).toBeVisible();
    await expect(page.getByLabel("Eingabewort für Simulation")).toBeVisible();
    await expect(testWords).toHaveCount(0);
    await expect(page.getByText(/^Wörter zum Beispiel /)).toHaveCount(0);
  });

  test.describe("Touch", () => {
    test.use({ hasTouch: true });

    test("a finger selects an arrow next to its line and moves a state in place", async ({
      page,
      browserName,
    }) => {
      const viewport = await openAutomata(page, VIEWPORTS.phonePortrait);
      await settled(viewport);
      const beside = await pointBesideEdge(viewport, "Übergang von q1 nach q0", 8);
      await page.touchscreen.tap(beside.x, beside.y);
      await expect(edgePanel(page)).toHaveText("Kante q1 → q0:");

      test.skip(browserName !== "chromium", "Dragging a finger needs the Chrome DevTools Protocol");
      await settled(viewport);
      const q1 = await circleOf(viewport, "q1");
      const cdp = await page.context().newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", dx = 0, dy = 0) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x: q1.x + dx, y: q1.y + dy }],
        });
      await touch("touchStart");
      for (let i = 1; i <= 10; i += 1) {
        await touch("touchMove", i * 3, i * 8);
      }
      await expect
        .poll(async () => {
          const c = await circleOf(viewport, "q1");
          return Math.hypot(c.x - q1.x - 30, c.y - q1.y - 80) + Math.abs(c.width - q1.width);
        })
        .toBeLessThan(3);
      await touch("touchEnd");
      await expect(undoButton(page)).toHaveAttribute("aria-disabled", "false");
    });
  });
});
