import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GridWorldEngine, TurtleEngine } from "@oide/stage/core";
import { StageViewport } from "./StageViewport.js";
import { COMPACT_STAGE_MAX_WIDTH_PX, isCompactStageWidth } from "./stage-viewport-helpers.js";

class MinimalNode {
  readonly childNodes: MinimalNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  readonly style: Record<string, unknown> = { setProperty: () => {} };
  parentNode: MinimalNode | null = null;
  width = 600;
  height = 360;
  value = "";
  constructor(
    readonly localName: string,
    readonly data = "",
  ) {}
  get firstChild(): MinimalNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MinimalNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((c) => c.textContent).join("");
  }
  insertBefore(node: MinimalNode, before: MinimalNode | null): MinimalNode {
    node.parentNode?.removeChild(node);
    const idx = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(idx, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: MinimalNode): void {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    node.parentNode = null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name: string, value: unknown): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "value") this.value = str;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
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
    const listeners = this.listeners.get(type.toLowerCase()) ?? [];
    for (const fn of listeners) {
      fn({
        type: type.toLowerCase(),
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      });
    }
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 600, bottom: 360, width: 600, height: 360 };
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
  get descendants(): readonly MinimalNode[] {
    return this.childNodes.flatMap((n) => [n, ...n.descendants]);
  }
}

describe("StageViewport responsive helpers (#130)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enables compact collapsible tools for narrow mobile/embed widths (320px, 360px, 520px)", () => {
    expect(isCompactStageWidth(320)).toBe(true);
    expect(isCompactStageWidth(360)).toBe(true);
    expect(isCompactStageWidth(COMPACT_STAGE_MAX_WIDTH_PX)).toBe(true);
  });

  it("keeps full inline toolbar on tablet/desktop widths and ignores non-positive widths", () => {
    expect(isCompactStageWidth(COMPACT_STAGE_MAX_WIDTH_PX + 1)).toBe(false);
    expect(isCompactStageWidth(768)).toBe(false);
    expect(isCompactStageWidth(1200)).toBe(false);
    expect(isCompactStageWidth(0)).toBe(false);
    expect(isCompactStageWidth(-10)).toBe(false);
    expect(isCompactStageWidth(Number.NaN)).toBe(false);
  });

  it("detects non-Turtle stageMode even when mounted with controlled seekSeq={0} (#151)", async () => {
    vi.stubGlobal("document", {
      createElement: (name: string) => new MinimalNode(name),
      createElementNS: (_ns: string, name: string) => new MinimalNode(name),
      createTextNode: (data: string) => new MinimalNode("#text", data),
    });
    vi.stubGlobal("window", { devicePixelRatio: 1 });

    const grid = new GridWorldEngine({
      schema: "oide.gridworld.v1",
      cols: 3,
      rows: 2,
      theme: "clean",
      cells: ["S.G", "..."],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
    });
    const gridPackets = grid.getPackets();

    const root = new MinimalNode("root");
    await act(async () => {
      render(
        h(StageViewport, {
          packets: gridPackets,
          seekSeq: 0,
          showDemoPicker: false,
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    const buttonLabels = root.descendants
      .filter((n) => n.localName === "button")
      .map((n) => n.textContent.trim());
    // Must NOT render Turtle-only overlay controls for GridWorld packets when seekSeq === 0
    expect(buttonLabels).not.toContain("Gitter");
    expect(buttonLabels).not.toContain("Geodreieck");
    expect(buttonLabels).not.toContain("Geisterpfad");
    expect(buttonLabels).not.toContain("SVG");

    act(() => {
      render(null, root as unknown as Element);
    });
  });

  it("re-syncs controlled seekSeq={maxSeq} after internal scrubbing via seekTo or playback (#151)", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("document", {
        createElement: (name: string) => new MinimalNode(name),
        createElementNS: (_ns: string, name: string) => new MinimalNode(name),
        createTextNode: (data: string) => new MinimalNode("#text", data),
      });
      vi.stubGlobal("window", {
        devicePixelRatio: 1,
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      });

      const turtle = new TurtleEngine();
      turtle.forward(50).left(90).forward(50).left(90).forward(50);
      const maxSeq = turtle.currentSeq;
      const packets = turtle.getPackets();

      const root = new MinimalNode("root");
      const show = async (seekSeq?: number) => {
        await act(async () => {
          render(
            h(StageViewport, {
              packets,
              showDemoPicker: false,
              ...(seekSeq !== undefined ? { seekSeq } : {}),
            }) as ComponentChild,
            root as unknown as Element,
          );
        });
      };

      const readCounter = () =>
        root.descendants.find((n) => n.attributes.get("class") === "oide-code")?.textContent.trim();

      // 1. Mount without external seekSeq -> starts at maxSeq
      await show(undefined);
      expect(readCounter()).toBe(`${maxSeq} / ${maxSeq}`);

      // 2. Scrub backward using StageViewport's own slider (internal seekTo)
      const slider = root.descendants.find((n) => n.attributes.get("aria-label") === "Zeitachse")!;
      await act(async () => {
        slider.value = "2";
        slider.dispatch("input", { currentTarget: slider });
      });
      expect(readCounter()).toBe(`2 / ${maxSeq}`);

      // 3. Parent now syncs seekSeq = maxSeq -> MUST NOT be skipped by stale appliedSeq!
      await show(maxSeq);
      expect(readCounter()).toBe(`${maxSeq} / ${maxSeq}`);

      // 4. Start internal playback from end (rewinds to 0 via seekTo, then interval advances to 1)
      const playBtn = root.descendants.find(
        (n) => n.localName === "button" && n.textContent.trim() === "Abspielen",
      )!;
      await act(async () => {
        playBtn.dispatch("click");
      });
      await act(async () => {
        vi.advanceTimersByTime(35);
      });
      expect(readCounter()).toBe(`1 / ${maxSeq}`);
      const pauseBtn = root.descendants.find(
        (n) => n.localName === "button" && n.textContent.trim() === "Pause",
      )!;
      await act(async () => {
        pauseBtn.dispatch("click");
      });
      // Parent seeks back to 0 (the pre-interval seq): MUST NOT be skipped by stale appliedSeq=0!
      await show(0);
      expect(readCounter()).toBe(`0 / ${maxSeq}`);
      await show(maxSeq);
      expect(readCounter()).toBe(`${maxSeq} / ${maxSeq}`);

      act(() => {
        render(null, root as unknown as Element);
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
