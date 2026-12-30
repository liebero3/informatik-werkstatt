import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockProgramDocument } from "./ast.js";
import { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
import { BlockPalette } from "./BlockPalette.js";
import { getBlocksPreset } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";

/** The few DOM parts Preact needs to draw and update a tree; there is no DOM library in this repo. */
class FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => {} };
  parentNode: FakeNode | null = null;
  constructor(
    readonly localName: string,
    readonly data = "",
  ) {}
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  insertBefore(node: FakeNode, before: FakeNode | null): FakeNode {
    node.parentNode?.removeChild(node);
    const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: FakeNode): void {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  readonly listeners = new Map<string, (event: unknown) => void>();
  scrollCalls = 0;
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type.toLowerCase(), listener.bind(this));
  }
  removeEventListener(): void {}
  scrollIntoView(): void {
    this.scrollCalls += 1;
  }
  /** Knows the selectors the tree uses: active insertion mark and spotlight block row. */
  querySelector(selector = ""): FakeNode | null {
    const blockMatch = selector.match(/\[data-block-id="([^"]+)"\]/);
    if (blockMatch !== null) {
      const id = blockMatch[1]!;
      const blockEl = this.descendants.find((node) => node.attributes.get("data-block-id") === id);
      if (blockEl === undefined) return null;
      return selector.includes(".oide-blk-row")
        ? (blockEl.descendants.find((node) => node.attributes.get("class") === "oide-blk-row") ?? null)
        : blockEl;
    }
    return this.descendants.find((node) => node.attributes.get("data-active") === "true") ?? null;
  }
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
}

function draw(props: BlockTreeViewProps): readonly FakeNode[] {
  const root = new FakeNode("root");
  render(h(BlockTreeView, props) as ComponentChild, root as unknown as Element);
  return root.descendants;
}

const names = (nodes: readonly FakeNode[]): ReadonlySet<string> =>
  new Set(nodes.map((node) => node.localName));

const maze = getBlocksPreset("maze").document;
const twoScripts: BlockProgramDocument = {
  ...getBlocksPreset("hexagon").document,
  fibers: [
    ...getBlocksPreset("hexagon").document.fibers,
    { id: "signal", trigger: "on_broadcast", eventName: "los", blocks: [] },
  ],
};

describe("BlockTreeView", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is a plain picture without callbacks: nothing to tap, even with several scripts", () => {
    for (const doc of [maze, twoScripts]) {
      const nodes = draw({ doc });
      expect(nodes.length).toBeGreaterThan(20);
      expect(nodes.some((node) => node.data === "Wenn Start geklickt")).toBe(true);
      expect([...names(nodes)].filter((n) => /button|input|select/.test(n))).toEqual([]);
    }
  });

  it("offers folding as soon as the tree can be used", () => {
    const nodes = draw({ doc: twoScripts, onSelectBlock: () => {} });
    const folds = nodes.filter((node) => node.attributes.has("aria-expanded"));
    expect(folds).toHaveLength(2);
  });

  it("allows folding the active script manually without snapping open or re-scrolling, and unfolds again when activeBlockId changes (#151)", async () => {
    const root = new FakeNode("root");
    const show = (activeBlockId: string | null) =>
      act(() => {
        render(
          h(BlockTreeView, {
            doc: twoScripts,
            activeBlockId,
            onSelectBlock: () => {},
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    await show("hex-fwd");
    const getFolds = () => root.descendants.filter((node) => node.attributes.has("aria-expanded"));
    const [mainFold, signalFold] = getFolds();
    expect(mainFold?.attributes.get("aria-expanded")).toBe("true");
    expect(signalFold?.attributes.get("aria-expanded")).toBe("true");

    const fwdRow = root.querySelector('[data-block-id="hex-fwd"] > .oide-blk-row')!;
    expect(fwdRow.scrollCalls).toBe(1);

    // Folding the OTHER script must NOT trigger an unexpected scrollIntoView on hex-fwd
    await act(() => signalFold!.listeners.get("click")!({ type: "click" }));
    expect(getFolds()[1]?.attributes.get("aria-expanded")).toBe("false");
    expect(fwdRow.scrollCalls).toBe(1);

    // Folding the script that contains activeBlockId must stay folded (`aria-expanded="false"`)
    await act(() => getFolds()[0]!.listeners.get("click")!({ type: "click" }));
    expect(getFolds()[0]?.attributes.get("aria-expanded")).toBe("false");

    // Moving activeBlockId to another block inside the folded script unfolds it and scrolls
    await show("hex-left");
    expect(getFolds()[0]?.attributes.get("aria-expanded")).toBe("true");
    const leftRow = root.querySelector('[data-block-id="hex-left"] > .oide-blk-row')!;
    expect(leftRow.scrollCalls).toBe(1);
  });

  it("shows a paused block as paused, for eyes and screen readers", () => {
    const [loop, ...others] = maze.fibers[0]!.blocks;
    const doc = {
      ...maze,
      fibers: [{ ...maze.fibers[0]!, blocks: [{ ...loop!, disabled: true }, ...others] }],
    };
    const nodes = draw({ doc, onSelectBlock: () => {} });
    expect(nodes.filter((node) => node.data === "Pausiert")).toHaveLength(1);
    const labels = nodes.flatMap((node) => node.attributes.get("aria-label") ?? []);
    expect(labels.filter((label) => label.endsWith(", pausiert"))).toEqual([
      "Solange nicht am Ziel?, pausiert",
    ]);
  });

  it("has grips only where blocks can be dragged", () => {
    const grips = (props: Partial<BlockTreeViewProps>) =>
      draw({ doc: maze, onSelectBlock: () => {}, ...props }).filter(
        (node) => node.attributes.get("class") === "oide-blk-grip",
      ).length;
    expect(grips({})).toBe(0);
    expect(grips({ onGripPointerDown: () => {} })).toBe(9);
  });

  it("watches the insertion mark as soon as a frozen program is unlocked, and no longer after", async () => {
    const observed: unknown[] = [];
    let running = 0;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(node: unknown): void {
          observed.push(node);
          running += 1;
        }
        disconnect(): void {
          running -= 1;
        }
      },
    );
    const root = new FakeNode("root");
    const props: BlockTreeViewProps = {
      doc: maze,
      insertionPoint: { fiberId: maze.fibers[0]!.id, branch: "blocks", index: 0 },
      onSelectInsertionPoint: () => {},
      onMarkVisibilityChange: () => {},
    };
    const show = (readOnly: boolean) =>
      act(() => {
        render(
          h(BlockTreeView, { ...props, readOnly }) as ComponentChild,
          root as unknown as Element,
        );
      });

    await show(true);
    expect(running).toBe(0);
    await show(false);
    expect(running).toBe(1);
    expect(observed).toEqual([root.querySelector()]);
    await show(true);
    expect(running).toBe(0);
  });

  describe("reports where the insertion mark is", () => {
    /** Every mark that is drawn counts as visible. */
    let reported: string | null = null;
    beforeEach(() => {
      reported = null;
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(private readonly report: (entries: readonly unknown[]) => void) {}
          observe(): void {
            this.report([{ isIntersecting: true, boundingClientRect: { top: 0 }, rootBounds: null }]);
          }
          disconnect(): void {}
        },
      );
    });
    const start = { fiberId: maze.fibers[0]!.id, branch: "blocks", index: 0 } as const;
    const watch = () => {
      const root = new FakeNode("root");
      const fixed = {
        onSelectInsertionPoint: () => {},
        onMarkVisibilityChange: (visibility: string) => {
          reported = visibility;
        },
      };
      return (props: BlockTreeViewProps) =>
        act(() => {
          render(h(BlockTreeView, { ...fixed, ...props }) as ComponentChild, root as unknown as Element);
        });
    };

    it("again after a drag that ended because the program changed", async () => {
      const show = watch();
      await show({ doc: maze, insertionPoint: start });
      expect(reported).toBe("visible");
      await show({ doc: maze, insertionPoint: start, dropPoint: null });
      // The drag only notices the new program after it was drawn once
      const changed = { ...maze };
      await show({ doc: changed, insertionPoint: start, dropPoint: null });
      await show({ doc: changed, insertionPoint: start });
      expect(reported).toBe("visible");
    });

    it("also in a Sonst that opens for it", async () => {
      const condition: BlockProgramDocument = {
        ...maze,
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              {
                id: "if",
                kind: "if_else",
                cond: { kind: "boolean", value: true },
                thenBody: [],
                elseBody: [],
              },
            ],
          },
        ],
      };
      const show = watch();
      await show({ doc: condition, insertionPoint: { fiberId: "main", branch: "blocks", index: 0 } });
      await show({
        doc: condition,
        insertionPoint: { fiberId: "main", containerBlockId: "if", branch: "elseBody", index: 0 },
      });
      expect(reported).toBe("visible");
    });
  });
});

describe("BlockPalette", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sorts blocks into categories only if there are more than eight", () => {
    const buttonsFor = (count: number) => {
      const root = new FakeNode("root");
      const items = getPaletteItems("turtle").slice(0, count);
      const props = { id: "p", items, onInsert: () => {}, onLeave: () => {}, isOverBin: null };
      render(h(BlockPalette, props) as ComponentChild, root as unknown as Element);
      return root.descendants.filter((node) => node.localName === "button").length;
    };
    expect(buttonsFor(8)).toBe(8);
    expect(buttonsFor(9)).toBe(9 + 5);
  });

  it("shows every block of a short list, even if a category was chosen in a long one", async () => {
    const root = new FakeNode("root");
    const all = getPaletteItems("turtle");
    const show = (items: typeof all) =>
      act(() => {
        const props = { id: "p", items, onInsert: () => {}, onLeave: () => {}, isOverBin: null };
        render(h(BlockPalette, props) as ComponentChild, root as unknown as Element);
      });
    const buttons = () => root.descendants.filter((node) => node.localName === "button");
    await show(all);
    const variables = buttons().find((node) => node.childNodes[0]?.data === "Variablen")!;
    await act(() => variables.listeners.get("click")!({ type: "click" }));
    expect(buttons().length).toBeLessThan(all.length);

    const motion = all.filter((item) => item.category === "motion");
    await show(motion);
    expect(buttons()).toHaveLength(motion.length);
  });
});
