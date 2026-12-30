import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKS_SCHEMA_VERSION_V2, type BlockProgramDocument, type ProcedureParam } from "./ast.js";
import { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
import { BlockPalette } from "./BlockPalette.js";
import { VariablesPanel } from "./BlocksInspectorPanels.js";
import { ExprSlot } from "./ExprSlot.js";
import { getBlocksPreset } from "./examples.js";
import { getPaletteItems } from "./palette-items.js";
import { ProcedureDialog } from "./ProcedureDialog.js";
import { runBlocksProgram } from "./vm.js";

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
  open = false;
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  togglePopover(): void {}
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 180, bottom: 148, width: 80, height: 48 };
  }
  offsetWidth = 220;
  offsetHeight = 160;
  focus(): void {}
  contains(): boolean {
    return false;
  }
  matches(): boolean {
    return false;
  }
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

  it("shows 'Eigene Blöcke' category and create button when onCreateProcedure is provided", () => {
    const poly = getBlocksPreset("polygon").document;
    const items = getPaletteItems("turtle", poly.procedures);
    const root = new FakeNode("root");
    const onCreate = vi.fn();
    render(
      h(BlockPalette, {
        id: "p",
        items,
        onInsert: () => {},
        onCreateProcedure: onCreate,
        onLeave: () => {},
        isOverBin: null,
      }) as ComponentChild,
      root as unknown as Element,
    );
    const texts = root.descendants.filter((n) => n.localName === "#text").map((n) => n.data);
    expect(texts).toContain("Eigene Blöcke");
    expect(texts).toContain("Neuen Block erstellen…");
    expect(texts).toContain("Vieleck (seiten, laenge)");
  });
});

describe("Procedures UI (BlockTreeView, ProcedureDialog, VariablesPanel)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("renders procedure hats with parameter chips, and shows edit/delete controls only when editable", () => {
    const poly = getBlocksPreset("polygon").document;
    const pictureNodes = draw({ doc: poly });
    const pictureTexts = pictureNodes.filter((n) => n.localName === "#text").map((n) => n.data);
    expect(pictureTexts).toContain("Definiere");
    expect(pictureTexts).toContain("Vieleck");
    expect(pictureTexts).toContain("seiten");
    expect(pictureTexts).toContain("laenge");
    expect([...names(pictureNodes)].filter((n) => /button|input|select/.test(n))).toEqual([]);

    const editableNodes = draw({
      doc: poly,
      onSelectBlock: () => {},
      onEditProcedure: () => {},
      onDeleteProcedure: () => {},
    });
    const labels = editableNodes.flatMap((n) => n.attributes.get("aria-label") ?? []);
    expect(labels).toContain("Baustein „Vieleck“ bearbeiten");
    expect(labels).toContain("Baustein „Vieleck“ löschen");
  });

  it("renders ProcedureDialog without parameter controls in 'simple' mode and with them in 'params' mode", () => {
    const renderDialog = (mode: "simple" | "params") => {
      const root = new FakeNode("root");
      render(
        h(ProcedureDialog, {
          mode,
          existingNames: [],
          createParamId: () => "param-1",
          onCancel: () => {},
          onSave: () => {},
        }) as ComponentChild,
        root as unknown as Element,
      );
      return root.descendants.filter((n) => n.localName === "#text").map((n) => n.data);
    };

    const simpleTexts = renderDialog("simple");
    expect(simpleTexts).toContain("Neuen Baustein erstellen");
    expect(simpleTexts).not.toContain("+ Parameter hinzufügen");

    const paramsTexts = renderDialog("params");
    expect(paramsTexts).toContain("+ Parameter hinzufügen");
  });

  it("renders call stack, local parameters, and recursion errors in VariablesPanel", () => {
    const poly = getBlocksPreset("polygon").document;
    const run = runBlocksProgram(poly);
    const frame = run.trace.find((f) => f.blockId === "poly-fwd")!;
    const root = new FakeNode("root");
    render(
      h(VariablesPanel, { run, frame, stepIndex: frame.stepIndex, footer: null }) as ComponentChild,
      root as unknown as Element,
    );
    const texts = root.descendants.filter((n) => n.localName === "#text").map((n) => n.data);
    expect(texts).toContain("Vieleck");
    expect(texts).toContain("seiten");
    expect(texts).toContain("laenge");

    // Recursion error alert
    const overflowRun = runBlocksProgram({
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      procedures: [
        {
          id: "proc-inf",
          name: "Endlos",
          params: [],
          body: [{ id: "self", kind: "call_procedure", procedureId: "proc-inf", args: {} }],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [{ id: "go", kind: "call_procedure", procedureId: "proc-inf", args: {} }],
        },
      ],
    });
    const errRoot = new FakeNode("root");
    render(
      h(VariablesPanel, {
        run: overflowRun,
        frame: overflowRun.trace.at(-1) ?? null,
        stepIndex: Math.max(0, overflowRun.trace.length - 1),
        footer: null,
      }) as ComponentChild,
      errRoot as unknown as Element,
    );
    const errTexts = errRoot.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(errTexts.some((t) => t.includes("32") && t.includes("Endlos"))).toBe(true);
  });

  it("offers only type-compatible param_ref pills in ExprSlot popover when inside a procedure", async () => {
    vi.stubGlobal("window", {
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", String(data)),
      documentElement: { clientWidth: 1024 },
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const scopeParams: readonly ProcedureParam[] = [
      { id: "p-num", name: "laenge", type: "number" },
      { id: "p-str", name: "titel", type: "string" },
      { id: "p-bool", name: "aktiv", type: "boolean" },
    ];
    const allParamsById = new Map(scopeParams.map((p) => [p.id, p]));

    const openNumberPopover = async (availableParams: readonly ProcedureParam[]) => {
      const root = new FakeNode("root");
      const chosen: unknown[] = [];
      render(
        h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Schritte",
            expected: "number",
            expr: { kind: "number", value: 40 },
            apply: () => ({ id: "x", kind: "grid_move" as const }),
          },
          mode: "turtle",
          readOnly: false,
          availableParams,
          allParamsById,
          revision: 0,
          onChange: (expr) => chosen.push(expr),
        }) as ComponentChild,
        root as unknown as Element,
      );
      const input = root.descendants.find((n) => n.localName === "input")!;
      await act(() => {
        input.listeners.get("click")!({ currentTarget: { select: () => {} } });
      });
      return {
        texts: root.descendants.filter((n) => n.localName === "#text").map((n) => String(n.data)),
        root,
        chosen,
      };
    };

    // Inside procedure: only number param "laenge" is offered in number slot (not "titel" or "aktiv")
    const inside = await openNumberPopover(scopeParams);
    expect(inside.texts).toContain("laenge");
    expect(inside.texts).not.toContain("titel");
    expect(inside.texts).not.toContain("aktiv");

    // Clicking the "laenge" pill emits { kind: "param_ref", paramId: "p-num" }
    const laengeBtn = inside.root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => d.localName === "#text" && d.data === "laenge"),
    )!;
    await act(() => {
      laengeBtn.listeners.get("click")!({ type: "click" });
    });
    expect(inside.chosen).toContainEqual({ kind: "param_ref", paramId: "p-num" });

    // Outside procedure: no parameter picker is offered
    const outside = await openNumberPopover([]);
    expect(outside.texts).not.toContain("Parameter:");
    expect(outside.texts).not.toContain("laenge");
  });
});
