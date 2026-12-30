import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockProgramDocument } from "./ast.js";
import { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
import { BlockPalette } from "./BlockPalette.js";
import { getBlocksPreset } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { filterPaletteItemsByPolicy } from "./policy.js";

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
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type.toLowerCase(), listener.bind(this));
  }
  removeEventListener(): void {}
  /** Knows only the one selector the tree uses: the active insertion mark. */
  querySelector(): FakeNode | null {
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

  it("renders locked blocks without drag grip or editable fields while keeping open bodies editable (#152)", () => {
    const doc: BlockProgramDocument = {
      schema: "oide.blocks.v1",
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "locked-loop",
              kind: "repeat",
              locked: true,
              times: { kind: "number", value: 6 },
              body: [
                {
                  id: "free-fwd",
                  kind: "turtle_forward",
                  steps: { kind: "number", value: 80 },
                },
              ],
            },
          ],
        },
      ],
    };
    const nodes = draw({
      doc,
      onSelectBlock: () => {},
      onSelectInsertionPoint: () => {},
      onUpdateBlock: () => {},
      onGripPointerDown: () => {},
    });

    // Only the unlocked child block has a drag grip (not the locked repeat)
    expect(nodes.filter((n) => n.attributes.get("class") === "oide-blk-grip")).toHaveLength(1);
    // Locked block carries data-locked="true", badge "Fest", and screen-reader label
    expect(nodes.some((n) => n.attributes.get("data-locked") === "true")).toBe(true);
    expect(nodes.some((n) => n.data === "Fest")).toBe(true);
    expect(
      nodes.some((n) => (n.attributes.get("aria-label") ?? "").includes(", fest vorgegeben")),
    ).toBe(true);
    // Only the unlocked child's number slot is an editable input; locked repeat's times slot is read-only text!
    const inputs = nodes.filter((n) => n.localName === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.attributes.get("aria-label")).toBe("Schritte vorwärts");
    // Open body insertion points inside the locked repeat remain present
    expect(
      nodes.some((n) => (n.attributes.get("aria-label") ?? "").includes("in „Wiederhole 6 mal“")),
    ).toBe(true);
  });

  it("omits drag grip on an unlocked container that contains a locked child block", () => {
    const doc: BlockProgramDocument = {
      schema: "oide.blocks.v1",
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "outer-free",
              kind: "repeat",
              times: { kind: "number", value: 4 },
              body: [
                {
                  id: "inner-locked",
                  kind: "turtle_forward",
                  steps: { kind: "number", value: 50 },
                  locked: true,
                },
              ],
            },
          ],
        },
      ],
    };
    const nodes = draw({
      doc,
      onSelectBlock: () => {},
      onSelectInsertionPoint: () => {},
      onUpdateBlock: () => {},
      onGripPointerDown: () => {},
    });

    // Neither the unlocked outer container (contains a locked child) nor the locked child has a drag grip
    expect(nodes.filter((n) => n.attributes.get("class") === "oide-blk-grip")).toHaveLength(0);
    // Outer repeat itself is NOT marked directly locked, so its own times slot stays editable
    const outerNode = nodes.find((n) => n.attributes.get("data-block-id") === "outer-free");
    expect(outerNode?.attributes.get("data-locked")).toBe("false");
    const inputs = nodes.filter((n) => n.localName === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.attributes.get("aria-label")).toBe("Wiederholungen");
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

  it("shows remaining quota badges, disables exhausted items, and renders optional extra-blocks toggle (#152)", async () => {
    const root = new FakeNode("root");
    const doc: BlockProgramDocument = {
      schema: "oide.blocks.v1",
      mode: "grid",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "r1", kind: "repeat", times: { kind: "number", value: 2 }, body: [] }],
        },
      ],
    };
    const policy = {
      allowedBlocks: ["grid_move", "grid_turn_left", "repeat"],
      blockQuotas: { grid_move: 2, grid_turn_left: 1, repeat: 1 },
      allowExtraBlocksToggle: true,
    };
    const entries = filterPaletteItemsByPolicy(getPaletteItems("grid"), doc, policy);
    let toggled = 0;
    let inserted = 0;
    await act(() => {
      render(
        h(BlockPalette, {
          id: "p",
          items: entries.map((e) => e.item),
          policyEntries: entries,
          onInsert: () => {
            inserted += 1;
          },
          onLeave: () => {},
          isOverBin: null,
          canToggleExtraBlocks: true,
          extraBlocksUnlocked: false,
          onToggleExtraBlocks: () => {
            toggled += 1;
          },
        }) as ComponentChild,
        root as unknown as Element,
      );
    });

    const quotas = root.descendants
      .filter((n) => n.attributes.get("class") === "oide-blk-quota")
      .map((n) => n.childNodes.map((c) => c.data).join(""));
    expect(quotas).toEqual(["2×", "1×", "0×"]);

    const buttons = root.descendants.filter((n) => n.localName === "button");
    const repeatBtn = buttons.find((b) =>
      (b.attributes.get("aria-label") ?? "").includes("0× Wiederhole 4×"),
    );
    expect(repeatBtn).toBeDefined();
    expect(repeatBtn!.attributes.get("disabled")).toBe("true");
    await act(() => repeatBtn!.listeners.get("click")!({ type: "click" }));
    expect(inserted).toBe(0);

    const toggleBtn = buttons.find((b) =>
      b.childNodes.some((c) => c.data === "Zusatz-Bausteine freischalten"),
    );
    expect(toggleBtn).toBeDefined();
    await act(() => toggleBtn!.listeners.get("click")!({ type: "click" }));
    expect(toggled).toBe(1);
  });
});
