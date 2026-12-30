import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION,
  serializeBlockProgram,
  type BlockProgramDocument,
} from "./ast.js";
import { BlocksWorkspaceView } from "./BlocksWorkspaceView.js";
import { getBlocksPreset } from "./examples.js";
import { BlocksVm } from "./vm.js";

/** Lightweight DOM shim for rendering `BlocksWorkspaceView` + `StageViewport` without JSDOM. */
class FakeElement {
  readonly childNodes: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  readonly style: Record<string, unknown> = { setProperty: () => {} };
  parentNode: FakeElement | null = null;
  width = 600;
  height = 460;
  value = "";
  disabled = false;
  scrollCalls = 0;

  constructor(
    readonly localName: string,
    readonly data = "",
  ) {}

  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeElement | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get textContent(): string {
    if (this.localName === "#text") {
      return this.data;
    }
    return this.childNodes.map((child) => child.textContent).join("");
  }

  insertBefore(node: FakeElement, before: FakeElement | null): FakeElement {
    node.parentNode?.removeChild(node);
    const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }

  removeChild(node: FakeElement): void {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
    }
    node.parentNode = null;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  setAttribute(name: string, value: unknown): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "value") {
      this.value = str;
    }
    if (name === "disabled") {
      this.disabled = str !== "false";
    }
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") {
      this.disabled = false;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const key = type.toLowerCase();
    const list = this.listeners.get(key) ?? [];
    list.push(listener.bind(this));
    this.listeners.set(key, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const key = type.toLowerCase();
    const list = this.listeners.get(key);
    if (list !== undefined) {
      this.listeners.set(
        key,
        list.filter((fn) => fn !== listener),
      );
    }
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const key = type.toLowerCase();
    const listeners = this.listeners.get(key) ?? [];
    for (const fn of listeners) {
      fn({
        type: key,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      });
    }
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 600, bottom: 460, width: 600, height: 460 };
  }

  getContext(id: string) {
    if (id !== "2d") return null;
    return {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      globalAlpha: 1,
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      save() {},
      restore() {},
      setTransform() {},
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {},
      stroke() {},
      fillText() {},
      setLineDash() {},
    };
  }

  scrollIntoView(): void {
    this.scrollCalls += 1;
  }

  focus(): void {}

  showModal(): void {}

  close(): void {}

  matches(): boolean {
    return false;
  }

  contains(other: FakeElement | null): boolean {
    return other === this || this.descendants.includes(other as FakeElement);
  }

  querySelector(selector: string): FakeElement | null {
    const blockMatch = selector.match(/\[data-block-id="([^"]+)"\]/);
    if (blockMatch !== null) {
      const id = blockMatch[1]!;
      const blockEl = this.descendants.find((n) => n.attributes.get("data-block-id") === id);
      if (blockEl === undefined) return null;
      if (selector.includes(".oide-blk-row")) {
        return blockEl.descendants.find((n) => n.attributes.get("class") === "oide-blk-row") ?? null;
      }
      return blockEl;
    }
    if (selector.includes("data-active=true")) {
      return this.descendants.find((n) => n.attributes.get("data-active") === "true") ?? null;
    }
    return null;
  }

  get descendants(): readonly FakeElement[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
}

function findButton(root: FakeElement, textOrAria: string): FakeElement | undefined {
  return root.descendants.find(
    (n) =>
      n.localName === "button" &&
      (n.textContent.trim() === textOrAria || n.attributes.get("aria-label") === textOrAria),
  );
}

describe("BlocksWorkspaceView unified O(1) timeline, PRIMM mode, live badges & Error Detective (#151)", () => {
  let root: FakeElement;
  let storageReads: number;
  let storageWrites: number;

  beforeEach(() => {
    vi.useFakeTimers();
    root = new FakeElement("root");
    storageReads = 0;
    storageWrites = 0;

    const guardedStorage = {
      getItem: () => {
        storageReads += 1;
        return null;
      },
      setItem: () => {
        storageWrites += 1;
      },
      removeItem: () => {
        storageWrites += 1;
      },
      clear: () => {
        storageWrites += 1;
      },
    };

    vi.stubGlobal("document", {
      createElement: (name: string) => new FakeElement(name),
      createElementNS: (_ns: string, name: string) => new FakeElement(name),
      createTextNode: (data: string) => new FakeElement("#text", data),
      addEventListener: () => {},
      removeEventListener: () => {},
      activeElement: null,
      body: new FakeElement("body"),
    });
    vi.stubGlobal("window", {
      innerHeight: 900,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
    vi.stubGlobal("localStorage", guardedStorage);
    vi.stubGlobal("sessionStorage", guardedStorage);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    act(() => {
      render(null, root as unknown as Element);
    });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const mount = async (source: string) => {
    await act(async () => {
      render(h(BlocksWorkspaceView, { source }) as ComponentChild, root as unknown as Element);
    });
  };

  it("starts in PRIMM Untersuchen start state without auto-running VM, without ghost-path spoiler, and without duplicate StageViewport timeline", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    const spiralSource = serializeBlockProgram(getBlocksPreset("spiral").document);
    await mount(spiralSource);

    // Explicit start: 0 VM block runs on initial mount
    expect(runSpy).toHaveBeenCalledTimes(0);

    // Only ONE timeline toolbar (blocks), NEVER StageViewport's internal "Zeitachsen-Steuerung"
    const stageTimelines = root.descendants.filter(
      (n) => n.attributes.get("aria-label") === "Zeitachsen-Steuerung",
    );
    expect(stageTimelines).toHaveLength(0);
    const blocksTimelines = root.descendants.filter(
      (n) => n.attributes.get("aria-label") === "Zeitreise-Steuerung für Blöcke",
    );
    expect(blocksTimelines).toHaveLength(1);

    // Mode starts in "Untersuchen" with Geisterpfad OFF (no PRIMM spoiler)
    expect(findButton(root, "Untersuchen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("false");
    expect(findButton(root, "Geodreieck")?.attributes.get("aria-pressed")).toBe("false");

    // Editing source does NOT auto-rerun the VM
    const editedDoc = structuredClone(getBlocksPreset("spiral").document);
    await mount(serializeBlockProgram({ ...editedDoc, meta: { title: "Geändert" } }));
    expect(runSpy).toHaveBeenCalledTimes(0);

    // Zero local/session storage touched (sharedDevice === true invariant)
    expect(storageReads).toBe(0);
    expect(storageWrites).toBe(0);
  });

  it("runs VM ONCE and performs 0 VM re-runs during single-stepping, scrubbing, mode switches, and playback while rendering live badges & stage HUD", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    const spiralSource = serializeBlockProgram(getBlocksPreset("spiral").document);
    await mount(spiralSource);

    const stepFwd = () => findButton(root, "Einen Block-Schritt vor")!;
    const stepBack = () => findButton(root, "Einen Block-Schritt zurück")!;

    // First click on Step Forward runs VM ONCE and steps to Step 1
    await act(async () => {
      stepFwd().dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Scrub directly to pass 4's `sp-grow` step:
    // Trace: 0=color, 1=width, 2=init(20), 3=repeat, then 3 steps per pass (fwd, turn, grow).
    // Pass 1: 4,5,6; Pass 2: 7,8,9; Pass 3: 10,11,12; Pass 4: 13=fwd, 14=turn, 15=grow -> cursor = 16
    const slider = root.descendants.find((n) => n.attributes.get("aria-label") === "Block-Zeitreise")!;
    await act(async () => {
      slider.value = "16";
      slider.dispatch("input", { currentTarget: slider });
    });
    // Still ONLY 1 VM execution!
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Loop badge `4 / 18` rendered directly inside sp-repeat
    const loopBadge = root.descendants.find((n) => n.attributes.get("data-live-kind") === "loop");
    expect(loopBadge?.textContent).toBe("4 / 18");

    // Live variable diff badge `laenge: 44 → 52` rendered directly inside sp-grow
    const varBadge = root.descendants.find((n) => n.attributes.get("data-live-kind") === "var");
    expect(varBadge?.textContent).toBe("laenge: 44 → 52");
    expect(varBadge?.attributes.get("data-changed")).toBe("true");

    // Spotlight auto-scrolled the active block row into view
    const growBlock = root.descendants.find((n) => n.attributes.get("data-block-id") === "sp-grow")!;
    const growRow = growBlock.descendants.find((n) => n.attributes.get("class") === "oide-blk-row")!;
    expect(growRow.scrollCalls).toBeGreaterThanOrEqual(1);

    // Pin Stage HUD and verify live diff appears on the stage HUD overlay
    await act(async () => {
      findButton(root, "HUD anpinnen")!.dispatch("click");
    });
    const hud = root.descendants.find((n) => n.attributes.get("aria-label") === "Live-Werte auf der Bühne");
    expect(hud).toBeDefined();
    expect(hud?.textContent).toContain("44 → 52");
    expect(hud?.textContent).toContain("4 / 18");

    // Toggle Geodreieck and Geisterpfad during inspection
    await act(async () => {
      findButton(root, "Geodreieck")!.dispatch("click");
      findButton(root, "Geisterpfad")!.dispatch("click");
    });
    expect(findButton(root, "Geodreieck")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("true");

    // Step back & switch modes (Sofort ansehen -> Abspielen at 0.25× -> Untersuchen) — STILL 1 VM run!
    await act(async () => {
      stepBack().dispatch("click");
      findButton(root, "Sofort ansehen")!.dispatch("click");
      findButton(root, "Abspielen")!.dispatch("click");
    });
    expect(findButton(root, "0.25×")).toBeDefined();
    expect(findButton(root, "0.5×")).toBeDefined();
    expect(findButton(root, "1×")).toBeDefined();
    await act(async () => {
      findButton(root, "0.25×")!.dispatch("click");
      vi.advanceTimersByTime(1200);
    });
    await act(async () => {
      findButton(root, "Untersuchen")!.dispatch("click");
    });
    // Returning to Untersuchen resets Geisterpfad to OFF to avoid PRIMM spoilers
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("false");
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Zero browser storage touched
    expect(storageReads).toBe(0);
    expect(storageWrites).toBe(0);
  });

  it("renders accessible JA / NEIN branch badges on GridWorld maze conditions", async () => {
    const mazeSource = serializeBlockProgram(getBlocksPreset("maze").document);
    await mount(mazeSource);

    // Step 1 -> maze-loop (`while_do`, condition true -> ✓ JA)
    await act(async () => {
      findButton(root, "Einen Block-Schritt vor")!.dispatch("click");
    });
    const branchYes = root.descendants.find((n) => n.attributes.get("data-live-kind") === "branch");
    expect(branchYes?.textContent).toBe("✓ JA");
    expect(branchYes?.attributes.get("data-branch")).toBe("yes");

    // Step 2 -> maze-check-item (`if_else` on start tile with no item -> ✗ NEIN)
    await act(async () => {
      findButton(root, "Einen Block-Schritt vor")!.dispatch("click");
    });
    const branchNo = root.descendants.find((n) => n.attributes.get("data-live-kind") === "branch");
    expect(branchNo?.textContent).toBe("✗ NEIN");
    expect(branchNo?.attributes.get("data-branch")).toBe("no");
  });

  it("shows didactic Error Detective cards and jumps to target block + step via „Zeig mir die Stelle“ without re-running VM", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    const buggyDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "ok-fwd", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
            {
              id: "bad-div",
              kind: "set_var",
              name: "q",
              value: {
                kind: "binary",
                op: "/",
                left: { kind: "number", value: 10 },
                right: { kind: "number", value: 0 },
              },
            },
            { id: "after-fwd", kind: "turtle_forward", steps: { kind: "number", value: 30 } },
          ],
        },
      ],
    };

    await mount(serializeBlockProgram(buggyDoc));
    // Run via "Sofort ansehen" -> jumps to step 3 (after-fwd)
    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);

    const detective = root.descendants.find((n) => n.attributes.get("aria-label") === "Fehlerdetektiv");
    expect(detective).toBeDefined();
    expect(detective?.textContent).toContain("Division durch 0");

    // Click "Zeig mir die Stelle" -> jumps back to step 2 (bad-div) with 0 extra VM runs
    const jumpBtn = findButton(root, "Zeig mir die Stelle")!;
    await act(async () => {
      jumpBtn.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);
    const badDivEl = root.descendants.find((n) => n.attributes.get("data-block-id") === "bad-div");
    expect(badDivEl?.attributes.get("data-active")).toBe("true");
  });

  it("jumps back to the generating block and loop iteration when clicking a drawn Turtle segment", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    const hexSource = serializeBlockProgram(getBlocksPreset("hexagon").document);
    await mount(hexSource);

    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Canvas is 600x460 matching BLOCKS_TURTLE_START (scale=1, offset=0).
    // Segment 1 of hexagon goes from world (0,0) to (80,0) -> screen (340, 230).
    const canvas = root.descendants.find((n) => n.localName === "canvas")!;
    await act(async () => {
      canvas.dispatch("click", { clientX: 340, clientY: 230 });
    });

    // Zero extra VM runs; timeline jumped to hex-fwd pass 1 / 6!
    expect(runSpy).toHaveBeenCalledTimes(1);
    const banner = root.descendants.find((n) =>
      n.textContent.includes("Bühnen-Rücksprung:"),
    );
    expect(banner?.textContent).toContain("Durchlauf 1 / 6");
    const fwdEl = root.descendants.find((n) => n.attributes.get("data-block-id") === "hex-fwd");
    expect(fwdEl?.attributes.get("data-active")).toBe("true");
  });

  it("jumps back to the generating block and loop iteration when clicking a visited GridWorld cell", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    const mazeSource = serializeBlockProgram(getBlocksPreset("maze").document);
    await mount(mazeSource);

    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Maze is 7x5 cells (336x240 logical units). Inside 600x460 canvas:
    // scale = min(600/336, 460/240) = 600/336 = 1.785714...
    // drawnH = 240 * scale = 428.5714..., offsetY = (460 - 428.5714)/2 = 15.714...
    // cellW = 600/7 = 85.714..., cellH = 428.5714/5 = 85.714...
    // Cell (1, 0) center: x = 1.5 * 85.714 = 128.6, y = 15.714 + 0.5 * 85.714 = 58.6
    const canvas = root.descendants.find((n) => n.localName === "canvas")!;
    await act(async () => {
      canvas.dispatch("click", { clientX: 129, clientY: 59 });
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    const banner = root.descendants.find((n) =>
      n.textContent.includes("Bühnen-Rücksprung:"),
    );
    expect(banner?.textContent).toContain("Schritt vor");
    expect(banner?.textContent).toContain("Durchlauf 1");
    const moveEl = root.descendants.find((n) => n.attributes.get("data-block-id") === "maze-move");
    expect(moveEl?.attributes.get("data-active")).toBe("true");
  });

  it("shows 'Geändert' instead of '<cursor> / 0' when editing after a run, and resets cleanly on same-mode template switch (hexagon -> spiral)", async () => {
    const runSpy = vi.spyOn(BlocksVm.prototype, "run");
    let currentSource = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const mountControlled = async (nextSource: string) => {
      currentSource = nextSource;
      await act(async () => {
        render(
          h(BlocksWorkspaceView, {
            source: currentSource,
            onChange: (updated) => {
              currentSource = updated;
            },
          }) as ComponentChild,
          root as unknown as Element,
        );
      });
    };

    await mountControlled(currentSource);
    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(findButton(root, "Sofort ansehen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("true");

    // 1. Edit the program after running -> NO auto-rerun, counter must show "Geändert" (NOT "<cursor> / 0")
    const hexDoc = getBlocksPreset("hexagon").document;
    const editedHex: BlockProgramDocument = {
      ...hexDoc,
      fibers: [
        {
          ...hexDoc.fibers[0]!,
          blocks: [
            ...hexDoc.fibers[0]!.blocks,
            {
              id: "extra-say",
              kind: "say",
              text: { kind: "string", value: "Neu" },
            },
          ],
        },
      ],
    };
    await mountControlled(serializeBlockProgram(editedHex));
    expect(runSpy).toHaveBeenCalledTimes(1);
    const counterAfterEdit = root.descendants.find((n) =>
      n.attributes.has("data-timeline-counter"),
    );
    expect(counterAfterEdit?.textContent).toBe("Geändert");
    expect(counterAfterEdit?.textContent).not.toContain("/ 0");

    // Run again in Sofort ansehen before switching template
    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(findButton(root, "Sofort ansehen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("true");

    // 2. Switch template hexagon -> spiral (same Turtle mode) via template select + ReplaceProgramDialog
    const select = root.descendants.find(
      (n) => n.attributes.get("aria-label") === "Block-Vorlage auswählen",
    )!;
    await act(async () => {
      select.value = "spiral";
      select.dispatch("change", { currentTarget: select });
    });
    const confirmBtn = findButton(root, "Programm ersetzen")!;
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn.dispatch("click");
    });
    // Re-render with the new source written to onChange (as the host shell does)
    await mountControlled(currentSource);

    // Must reset cleanly back to PRIMM Untersuchen start state without auto-running spiral
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(findButton(root, "Untersuchen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("false");
    const counterAfterTemplate = root.descendants.find((n) =>
      n.attributes.has("data-timeline-counter"),
    );
    expect(counterAfterTemplate?.textContent).toBe("Start");
    expect(
      root.descendants.some((n) => n.textContent.includes("noch nicht neu ausgeführt")),
    ).toBe(false);
  });

  it("shows '1 Fehler' (never '0 Hinweise') when a runtime error occurs without diagnostic cards", async () => {
    const overflowDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "s0", kind: "set_var", name: "s", value: { kind: "string", value: "abcdefgh" } },
            {
              id: "rep",
              kind: "repeat",
              times: { kind: "number", value: 20 },
              body: [
                {
                  id: "dbl",
                  kind: "set_var",
                  name: "s",
                  value: {
                    kind: "binary",
                    op: "+",
                    left: { kind: "var", name: "s" },
                    right: { kind: "var", name: "s" },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    await mount(serializeBlockProgram(overflowDoc));
    await act(async () => {
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });

    const detective = root.descendants.find((n) => n.attributes.get("aria-label") === "Fehlerdetektiv");
    expect(detective).toBeDefined();
    expect(detective?.textContent).toContain("1 Fehler");
    expect(detective?.textContent).not.toContain("0 Hinweise");
    expect(detective?.textContent).toContain("Zeichenkettenlänge");
  });

  it("switches from Sofort ansehen to Untersuchen (showGhostPath=false) on edit + Step Forward, updates pinned HUD to Geändert while stale, keeps HUD toggle fixed in one place, and clears back-jump banner on Play resume (#151)", async () => {
    const spiralDoc = getBlocksPreset("spiral").document;
    await mount(serializeBlockProgram(spiralDoc));

    // HUD toggle stays in `.oide-blk-timeline-modes` both before and after first variable is set
    const hudButtonsBefore = root.descendants.filter(
      (n) => n.localName === "button" && n.textContent.trim() === "HUD anpinnen",
    );
    expect(hudButtonsBefore).toHaveLength(1);
    expect(hudButtonsBefore[0]!.parentNode?.attributes.get("class")).toBe("oide-blk-timeline-modes");

    // Pin HUD and jump to "Sofort ansehen" (variables present, mode = instant, showGhostPath = true)
    await act(async () => {
      hudButtonsBefore[0]!.dispatch("click");
      findButton(root, "Sofort ansehen")!.dispatch("click");
    });
    const hudButtonsAfterVar = root.descendants.filter(
      (n) => n.localName === "button" && n.textContent.trim() === "HUD lösen",
    );
    expect(hudButtonsAfterVar).toHaveLength(1);
    expect(hudButtonsAfterVar[0]!.parentNode?.attributes.get("class")).toBe("oide-blk-timeline-modes");
    expect(findButton(root, "Sofort ansehen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("true");

    // Edit source -> stale HUD must show "Geändert" + "Noch nicht neu ausgeführt" (never "Start" / "Noch keine Variablen")
    const editedSpiral: BlockProgramDocument = {
      ...spiralDoc,
      fibers: [
        {
          ...spiralDoc.fibers[0]!,
          blocks: [
            ...spiralDoc.fibers[0]!.blocks,
            { id: "sp-done", kind: "say", text: { kind: "string", value: "Fertig" } },
          ],
        },
      ],
    };
    await mount(serializeBlockProgram(editedSpiral));
    const staleHud = root.descendants.find(
      (n) => n.attributes.get("aria-label") === "Live-Werte auf der Bühne",
    );
    expect(staleHud?.textContent).toContain("Geändert");
    expect(staleHud?.textContent).toContain("Noch nicht neu ausgeführt");
    expect(staleHud?.textContent).not.toContain("Noch keine Variablen");

    // Step Forward ("Vor") from stale Sofort ansehen -> switches cleanly to Untersuchen + Geisterpfad OFF
    await act(async () => {
      findButton(root, "Einen Block-Schritt vor")!.dispatch("click");
    });
    expect(findButton(root, "Untersuchen")?.attributes.get("aria-pressed")).toBe("true");
    expect(findButton(root, "Geisterpfad")?.attributes.get("aria-pressed")).toBe("false");
    const counter = root.descendants.find((n) => n.attributes.has("data-timeline-counter"));
    expect(counter?.textContent).toMatch(/^1 \/ \d+/);

    // Trigger stage back-jump in Abspielen mode, then resume via Play toggle -> back-jump banner disappears
    await act(async () => {
      findButton(root, "Abspielen")!.dispatch("click");
    });
    await act(async () => {
      vi.advanceTimersByTime(6000); // finish drawing spiral segments so segment 1 is clickable
    });
    const canvas = root.descendants.find((n) => n.localName === "canvas")!;
    // Segment 1 of spiral goes from (0,0) to (20,0) -> screen (310, 230)
    await act(async () => {
      canvas.dispatch("click", { clientX: 310, clientY: 230 });
    });
    expect(
      root.descendants.some((n) => n.textContent.includes("Bühnen-Rücksprung:")),
    ).toBe(true);

    // Click Play ("Abspielen starten") -> back-jump banner must be cleared
    await act(async () => {
      findButton(root, "Abspielen starten")!.dispatch("click");
    });
    expect(
      root.descendants.some((n) => n.textContent.includes("Bühnen-Rücksprung:")),
    ).toBe(false);
  });
});
