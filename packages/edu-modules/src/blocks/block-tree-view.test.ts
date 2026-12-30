import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BLOCKS_SCHEMA_VERSION_V2,
  serializeBlockProgram,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureParam,
} from "./ast.js";
import { describeBlock, getBlockTextDe } from "./block-registry.js";
import { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
import { BlockPalette } from "./BlockPalette.js";
import { VariablesPanel } from "./BlocksInspectorPanels.js";
import { BlocksWorkspaceView, getVisibleBlocksPresets } from "./BlocksWorkspaceView.js";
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
    const wasOpen = this.open;
    this.open = false;
    if (wasOpen) {
      this.listeners.get("close")?.({ type: "close", currentTarget: this, target: this });
    }
  }
  scrollIntoView(): void {}
  closest(): null {
    return null;
  }
  togglePopover(): void {}
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 180, bottom: 148, width: 80, height: 48 };
  }
  offsetWidth = 220;
  offsetHeight = 160;
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type.toLowerCase(), listener.bind(this));
  }
  removeEventListener(): void {}
  /** Knows selectors used by BlockTreeView and useSlotVisit. */
  querySelector(selector = ""): FakeNode | null {
    if (selector === "[data-slot-trigger]") {
      return this.descendants.find((node) => node.attributes.has("data-slot-trigger")) ?? null;
    }
    if (selector === "[popover]") {
      return this.descendants.find((node) => node.attributes.has("popover")) ?? null;
    }
    return this.descendants.find((node) => node.attributes.get("data-active") === "true") ?? null;
  }
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
  focus(): void {
    const doc = globalThis.document as { activeElement?: unknown } | undefined;
    if (doc !== undefined && "activeElement" in doc) {
      doc.activeElement = this;
    }
    this.listeners.get("focus")?.({ type: "focus", currentTarget: this, target: this });
  }
  contains(node: unknown): boolean {
    return node === this || this.descendants.includes(node as FakeNode);
  }
  matches(): boolean {
    return false;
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

  it("resolves procedure-local parameter names correctly when two procedures share the same param.id", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
      procedures: [
        {
          id: "proc-a",
          name: "A",
          params: [{ id: "p-1", name: "seite", type: "number" }],
          body: [
            {
              id: "fwd-a",
              kind: "turtle_forward",
              steps: { kind: "param_ref", paramId: "p-1" },
            },
          ],
        },
        {
          id: "proc-b",
          name: "B",
          params: [{ id: "p-1", name: "strecke", type: "number" }],
          body: [
            {
              id: "fwd-b",
              kind: "turtle_forward",
              steps: { kind: "param_ref", paramId: "p-1" },
            },
          ],
        },
      ],
    };

    expect(getBlockTextDe(doc.procedures![0]!.body[0]!, doc)).toBe("Gehe seite vor");
    expect(getBlockTextDe(doc.procedures![1]!.body[0]!, doc)).toBe("Gehe strecke vor");

    const nodes = draw({ doc, onSelectBlock: () => {} });
    const labels = nodes.flatMap((n) => n.attributes.get("aria-label") ?? []);
    expect(labels).toContain("Gehe seite vor");
    expect(labels).toContain("Gehe strecke vor");
  });

  it("closes StringSlot popover on Escape and text switch without focus-reopen loop, and keeps RestoreButton", async () => {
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

    const scopeParams: readonly ProcedureParam[] = [{ id: "p-str", name: "titel", type: "string" }];
    const allParamsById = new Map(scopeParams.map((p) => [p.id, p]));
    const root = new FakeNode("root");
    let currentExpr: ExprNode = { kind: "param_ref", paramId: "p-str" };
    const show = (availableParams: readonly ProcedureParam[]) =>
      act(() => {
        render(
          h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Ausgabetext",
              expected: "string",
              expr: currentExpr,
              apply: () => ({ id: "s", kind: "grid_move" as const }),
            },
            mode: "turtle",
            readOnly: false,
            availableParams,
            allParamsById,
            revision: 0,
            onChange: (next) => {
              currentExpr = next;
            },
          }) as ComponentChild,
          root as unknown as Element,
        );
      });
    const hasPopover = () => root.descendants.some((n) => n.attributes.has("popover"));

    // Open popover on param_ref, switch to plain text -> popover stays closed even after focus!
    await show(scopeParams);
    const triggerBtn = root.descendants.find((n) => n.localName === "button")!;
    await act(() => triggerBtn.listeners.get("click")!({ type: "click" }));
    expect(hasPopover()).toBe(true);
    const switchBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => String(d.data).includes("Stattdessen einen Text eingeben")),
    )!;
    await act(() => switchBtn.listeners.get("click")!({ type: "click" }));
    await show(scopeParams);
    expect(currentExpr).toEqual({ kind: "string", value: "" });
    expect(hasPopover()).toBe(false);

    // Click input -> opens popover; Escape closes it and does not reopen on focus.
    const input = root.descendants.find((n) => n.localName === "input")!;
    await act(() => input.listeners.get("click")!({ type: "click" }));
    expect(hasPopover()).toBe(true);
    const slotSpan = root.descendants.find((n) => n.attributes.get("class") === "oide-blk-slot")!;
    await act(() =>
      slotSpan.listeners.get("keydown")!({
        key: "Escape",
        preventDefault: () => {},
        stopPropagation: () => {},
      }),
    );
    expect(hasPopover()).toBe(false);

    // Without matching params: replacing a complex expression keeps RestoreButton reachable!
    const complexRoot = new FakeNode("root");
    let complexExpr: ExprNode = {
      kind: "binary",
      op: "+",
      left: { kind: "string", value: "A" },
      right: { kind: "number", value: 1 },
    };
    const showComplex = () =>
      act(() => {
        render(
          h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Ausgabetext",
              expected: "string",
              expr: complexExpr,
              apply: () => ({ id: "s", kind: "grid_move" as const }),
            },
            mode: "turtle",
            readOnly: false,
            availableParams: [],
            revision: 0,
            onChange: (next) => {
              complexExpr = next;
            },
          }) as ComponentChild,
          complexRoot as unknown as Element,
        );
      });
    await showComplex();
    const complexBtn = complexRoot.descendants.find((n) => n.localName === "button")!;
    await act(() => complexBtn.listeners.get("click")!({ type: "click" }));
    const toTextBtn = complexRoot.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => String(d.data).includes("Stattdessen einen Text eingeben")),
    )!;
    await act(() => toTextBtn.listeners.get("click")!({ type: "click" }));
    await showComplex();
    const restoredInput = complexRoot.descendants.find((n) => n.localName === "input")!;
    await act(() => restoredInput.listeners.get("click")!({ type: "click" }));
    const restoreTexts = complexRoot.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(restoreTexts.some((t) => t.includes("Wieder"))).toBe(true);
  });

  it("handles expected='any' (set_var) typed params safely and shows RestoreButton on NumberSlot param_ref", async () => {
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

    // 1. expected="any" with boolean expr -> ConditionSlot offers ONLY boolean param in Ja/Nein-Fragen
    const boolRoot = new FakeNode("root");
    render(
      h(ExprSlot, {
        slot: {
          type: "slot",
          labelDe: "Wert für x",
          expected: "any",
          expr: { kind: "boolean", value: true },
          apply: () => ({ id: "v", kind: "grid_move" as const }),
        },
        mode: "turtle",
        readOnly: false,
        availableParams: scopeParams,
        allParamsById,
        revision: 0,
        onChange: () => {},
      }) as ComponentChild,
      boolRoot as unknown as Element,
    );
    const boolTrigger = boolRoot.descendants.find((n) => n.localName === "button")!;
    await act(() => boolTrigger.listeners.get("click")!({ type: "click" }));
    const condGroup = boolRoot.descendants.find(
      (n) => n.attributes.get("aria-label") === "Ja/Nein-Fragen",
    )!;
    const condTexts = condGroup.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(condTexts).toContain("aktiv");
    expect(condTexts).not.toContain("laenge");
    expect(condTexts).not.toContain("titel");
    const allBoolPopoverTexts = boolRoot.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(allBoolPopoverTexts).toContain("Stattdessen eine Zahl eingeben");
    expect(allBoolPopoverTexts).toContain("Stattdessen einen Text eingeben");

    // 2. expected="any" with string param_ref -> routes to StringSlot (offers text switch, not NumberSlot)
    const strRoot = new FakeNode("root");
    render(
      h(ExprSlot, {
        slot: {
          type: "slot",
          labelDe: "Wert für x",
          expected: "any",
          expr: { kind: "param_ref", paramId: "p-str" },
          apply: () => ({ id: "v", kind: "grid_move" as const }),
        },
        mode: "turtle",
        readOnly: false,
        availableParams: scopeParams,
        allParamsById,
        revision: 0,
        onChange: () => {},
      }) as ComponentChild,
      strRoot as unknown as Element,
    );
    const strTrigger = strRoot.descendants.find((n) => n.localName === "button")!;
    await act(() => strTrigger.listeners.get("click")!({ type: "click" }));
    const strTexts = strRoot.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(strTexts).toContain("Stattdessen einen Text eingeben");
    expect(strTexts).toContain("Stattdessen eine Zahl eingeben");

    // 3. NumberSlot !isField branch keeps RestoreButton after replacing binary expr with param_ref
    const numRoot = new FakeNode("root");
    let numExpr: ExprNode = {
      kind: "binary",
      op: "+",
      left: { kind: "number", value: 10 },
      right: { kind: "number", value: 20 },
    };
    const showNum = () =>
      act(() => {
        render(
          h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Schritte",
              expected: "number",
              expr: numExpr,
              apply: () => ({ id: "f", kind: "grid_move" as const }),
            },
            mode: "turtle",
            readOnly: false,
            availableParams: scopeParams,
            allParamsById,
            revision: 0,
            onChange: (next) => {
              numExpr = next;
            },
          }) as ComponentChild,
          numRoot as unknown as Element,
        );
      });
    await showNum();
    await act(() => numRoot.descendants.find((n) => n.localName === "button")!.listeners.get("click")!({}));
    const paramBtn = numRoot.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => d.localName === "#text" && d.data === "laenge"),
    )!;
    await act(() => paramBtn.listeners.get("click")!({}));
    await showNum();
    expect(numExpr).toEqual({ kind: "param_ref", paramId: "p-num" });
    await act(() => numRoot.descendants.find((n) => n.localName === "button")!.listeners.get("click")!({}));
    const numRestoreTexts = numRoot.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(numRestoreTexts.some((t) => t.includes("Wieder"))).toBe(true);
  });

  it("filters built-in block presets according to allowProcedures mode", () => {
    expect(getVisibleBlocksPresets("none").map((p) => p.id)).not.toContain("polygon");
    expect(getVisibleBlocksPresets("simple").map((p) => p.id)).not.toContain("polygon");
    expect(getVisibleBlocksPresets("params").map((p) => p.id)).toContain("polygon");
  });

  it("fires onLeft exactly once after direct typing in StringSlot without opening the popover", async () => {
    const pointerListeners: ((event: unknown) => void)[] = [];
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
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "pointerdown") pointerListeners.push(fn);
      },
      removeEventListener: () => {},
    });

    const scopeParams: readonly ProcedureParam[] = [{ id: "p-str", name: "titel", type: "string" }];
    const allParamsById = new Map(scopeParams.map((p) => [p.id, p]));
    const root = new FakeNode("root");
    let expr: ExprNode = { kind: "string", value: "" };
    const onLeft = vi.fn();
    const show = () =>
      act(() => {
        render(
          h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Ausgabetext",
              expected: "string",
              expr,
              apply: () => ({ id: "s", kind: "grid_move" as const }),
            },
            mode: "turtle",
            readOnly: false,
            availableParams: scopeParams,
            allParamsById,
            revision: 0,
            onChange: (next) => {
              expr = next;
            },
            onLeft,
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    await show();
    // Direct typing without opening popover (e.g. after Tab focus or switching from param_ref)
    const input = root.descendants.find((n) => n.localName === "input")!;
    await act(() => {
      input.listeners.get("input")!({ currentTarget: { value: "Hallo" } });
    });
    await show();
    expect(expr).toEqual({ kind: "string", value: "Hallo" });
    expect(root.descendants.some((n) => n.attributes.has("popover"))).toBe(false);

    // Leaving via pointerdown + focusout back-to-back calls onLeft exactly once
    const slotSpan = root.descendants.find((n) => n.attributes.get("class") === "oide-blk-slot")!;
    await act(() => {
      for (const fn of pointerListeners) fn({ target: new FakeNode("outside") });
      slotSpan.listeners.get("focusout")!({ relatedTarget: null });
    });
    expect(onLeft).toHaveBeenCalledTimes(1);
  });

  it("offers number, boolean, and string procedure parameters inside a 'Sage' block slot", async () => {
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
      { id: "p-num", name: "seiten", type: "number" },
      { id: "p-bool", name: "aktiv", type: "boolean" },
      { id: "p-str", name: "text", type: "string" },
    ];
    const allParamsById = new Map(scopeParams.map((p) => [p.id, p]));
    const saySlot = describeBlock({
      id: "say-1",
      kind: "say",
      text: { kind: "string", value: "Hallo!" },
    }).parts.find((part) => part.type === "slot")!;
    expect(saySlot.type === "slot" && saySlot.expected).toBe("any");

    const root = new FakeNode("root");
    const chosen: ExprNode[] = [];
    render(
      h(ExprSlot, {
        slot: saySlot,
        mode: "turtle",
        readOnly: false,
        availableParams: scopeParams,
        allParamsById,
        revision: 0,
        onChange: (next) => chosen.push(next),
      }) as ComponentChild,
      root as unknown as Element,
    );

    const input = root.descendants.find((n) => n.localName === "input")!;
    await act(() => input.listeners.get("click")!({ type: "click" }));
    const texts = root.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data));
    expect(texts).toContain("seiten");
    expect(texts).toContain("aktiv");
    expect(texts).toContain("text");

    const seitenBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => d.localName === "#text" && d.data === "seiten"),
    )!;
    await act(() => seitenBtn.listeners.get("click")!({ type: "click" }));
    expect(chosen).toContainEqual({ kind: "param_ref", paramId: "p-num" });
  });

  it("preserves trigger focus and RestoreButton across type switches in expected='any' slots", async () => {
    vi.stubGlobal("window", {
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const fakeDoc = {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", String(data)),
      documentElement: { clientWidth: 1024 },
      activeElement: null as FakeNode | null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    vi.stubGlobal("document", fakeDoc);

    const scopeParams: readonly ProcedureParam[] = [
      { id: "p-num", name: "laenge", type: "number" },
      { id: "p-str", name: "titel", type: "string" },
      { id: "p-bool", name: "aktiv", type: "boolean" },
    ];
    const allParamsById = new Map(scopeParams.map((p) => [p.id, p]));
    const originalExpr: ExprNode = {
      kind: "binary",
      op: "+",
      left: { kind: "number", value: 10 },
      right: { kind: "number", value: 20 },
    };

    const root = new FakeNode("root");
    let currentExpr: ExprNode = originalExpr;
    const show = () =>
      act(() => {
        render(
          h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Wert für x",
              expected: "any",
              expr: currentExpr,
              apply: () => ({ id: "v", kind: "grid_move" as const }),
            },
            mode: "turtle",
            readOnly: false,
            availableParams: scopeParams,
            allParamsById,
            revision: 0,
            onChange: (next) => {
              currentExpr = next;
            },
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    const getTrigger = () =>
      root.descendants.find((n) => n.attributes.has("data-slot-trigger"))!;
    const clickButtonContaining = async (needle: string) => {
      const btn = root.descendants.find(
        (n) =>
          n.localName === "button" &&
          n.descendants.some((d) => d.localName === "#text" && String(d.data).includes(needle)),
      )!;
      expect(btn, `button containing "${needle}"`).toBeDefined();
      await act(() => btn.listeners.get("click")!({ type: "click" }));
    };
    const openTrigger = async () => {
      const trigger = getTrigger();
      await act(() =>
        trigger.listeners.get("click")!({
          type: "click",
          currentTarget: { select: () => {} },
        }),
      );
    };
    const expectFocusAndRestore = async (expectedLocalName: string) => {
      const trigger = getTrigger();
      expect(trigger.localName).toBe(expectedLocalName);
      expect(fakeDoc.activeElement).toBe(trigger);
      expect(root.contains(fakeDoc.activeElement)).toBe(true);
      await openTrigger();
      const fullText = root.descendants
        .filter((n) => n.localName === "#text")
        .map((n) => String(n.data))
        .join("");
      expect(fullText).toContain("Wieder „10 + 20“ einsetzen");
    };

    // Start in NumberSlot (!isField) -> switch to StringSlot ("")
    await show();
    await openTrigger();
    await clickButtonContaining("Stattdessen einen Text eingeben");
    await show();
    expect(currentExpr).toEqual({ kind: "string", value: "" });
    await expectFocusAndRestore("input");

    // StringSlot -> NumberSlot (0)
    await clickButtonContaining("Stattdessen eine Zahl eingeben");
    await show();
    expect(currentExpr).toEqual({ kind: "number", value: 0 });
    expect(getTrigger().attributes.get("role")).toBe("spinbutton");
    await expectFocusAndRestore("input");

    // NumberSlot -> ConditionSlot via boolean param pill ("aktiv")
    await clickButtonContaining("aktiv");
    await show();
    expect(currentExpr).toEqual({ kind: "param_ref", paramId: "p-bool" });
    await expectFocusAndRestore("button");

    // ConditionSlot -> StringSlot via string param pill ("titel")
    await clickButtonContaining("titel");
    await show();
    expect(currentExpr).toEqual({ kind: "param_ref", paramId: "p-str" });
    await expectFocusAndRestore("button");

    // Restore original binary expression via RestoreButton
    await clickButtonContaining("Wieder");
    await show();
    expect(currentExpr).toEqual(originalExpr);
    expect(fakeDoc.activeElement).toBe(getTrigger());
  });

  it("disables the create-procedure button and shows a limit hint when MAX_PROCEDURES is reached", () => {
    const root = new FakeNode("root");
    render(
      h(BlockPalette, {
        id: "pal",
        items: getPaletteItems("turtle"),
        onInsert: () => {},
        onCreateProcedure: () => {},
        canCreateProcedure: false,
        onLeave: () => {},
        isOverBin: null,
      }) as ComponentChild,
      root as unknown as Element,
    );
    const createBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => String(d.data).includes("Neuen Block erstellen")),
    )!;
    expect(createBtn.attributes.has("disabled")).toBe(true);
    const text = root.descendants
      .filter((n) => n.localName === "#text")
      .map((n) => String(n.data))
      .join("");
    expect(text).toContain("32");
    expect(text).toContain("eigene Bausteine erreicht");
  });

  it("generates unique default parameter names in ProcedureDialog after removing a parameter", async () => {
    let seq = 0;
    const saved: Array<{ readonly name: string; readonly params: readonly ProcedureParam[] }> = [];
    const root = new FakeNode("root");
    render(
      h(ProcedureDialog, {
        mode: "params",
        existingNames: [],
        createParamId: () => `param-${++seq}`,
        onCancel: () => {},
        onSave: (result) => saved.push(result),
      }) as ComponentChild,
      root as unknown as Element,
    );

    const nameInput = root.descendants.find(
      (n) => n.localName === "input" && n.attributes.get("aria-label") === "Name des Bausteins",
    )!;
    await act(() => {
      nameInput.listeners.get("input")!({ currentTarget: { value: "MeinBlock" } });
    });

    const clickAddParam = async () => {
      const addBtn = root.descendants.find(
        (n) =>
          n.localName === "button" &&
          n.descendants.some((d) => String(d.data).includes("+ Parameter hinzufügen")),
      )!;
      await act(() => addBtn.listeners.get("click")!({ type: "click" }));
    };

    // Add wert1, wert2 -> remove wert1 -> add another -> must pick a unique name (not duplicate wert2)
    await clickAddParam();
    await clickAddParam();
    const removeFirstBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.attributes.get("aria-label") === "Parameter wert1 entfernen",
    )!;
    await act(() => removeFirstBtn.listeners.get("click")!({ type: "click" }));
    await clickAddParam();

    // Also ensure case-insensitive uniqueness when an existing param is renamed to "WERT3"
    const paramInputs = root.descendants.filter(
      (n) =>
        n.localName === "input" &&
        (n.attributes.get("aria-label") ?? "").startsWith("Name für Parameter "),
    );
    expect(paramInputs).toHaveLength(2);
    await act(() => {
      paramInputs[1]!.listeners.get("input")!({ currentTarget: { value: "WERT1" } });
    });
    await clickAddParam();

    const form = root.descendants.find((n) => n.localName === "form")!;
    await act(() => {
      form.listeners.get("submit")!({ preventDefault: () => {} });
    });

    // No duplicate error alert, saved cleanly with 3 distinct parameter names
    const alerts = root.descendants.filter((n) => n.attributes.get("role") === "alert");
    expect(alerts).toEqual([]);
    expect(saved).toHaveLength(1);
    const lowerNames = saved[0]!.params.map((p) => p.name.toLowerCase());
    expect(new Set(lowerNames).size).toBe(3);
  });

  it("clears stale procedure dialogs on readOnly, allowProcedures, and external procedure deletion without blocking Ctrl+Z", async () => {
    const keydownListeners = new Set<(event: unknown) => void>();
    const body = new FakeNode("body");
    vi.stubGlobal("window", {
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      cb();
      return 1;
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    vi.stubGlobal("document", {
      body,
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", String(data)),
      documentElement: { clientWidth: 1024 },
      activeElement: body,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "keydown") keydownListeners.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "keydown") keydownListeners.delete(fn);
      },
    });

    const polyDoc = getBlocksPreset("polygon").document;
    const withoutProcsDoc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION_V2,
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };

    const root = new FakeNode("root");
    let currentSource = serializeBlockProgram(polyDoc);
    let readOnly = false;
    let allowProcedures: "none" | "simple" | "params" = "params";
    const renderWorkspace = () =>
      act(() => {
        render(
          h(BlocksWorkspaceView, {
            source: currentSource,
            readOnly,
            allowProcedures,
            onChange: (next) => {
              currentSource = next;
            },
            onSecondarySlotChange: () => {},
          }) as ComponentChild,
          root as unknown as Element,
        );
      });

    const hasDialog = () => root.descendants.some((n) => n.localName === "dialog");
    const fireCtrlZ = async () => {
      let prevented = false;
      const event = {
        key: "z",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        defaultPrevented: false,
        target: body,
        preventDefault: () => {
          prevented = true;
        },
      };
      await act(() => {
        for (const fn of [...keydownListeners]) fn(event);
      });
      return prevented;
    };

    // 1. Open edit dialog, toggle readOnly false -> true -> false: must close and NOT reopen, and Ctrl+Z works again
    await renderWorkspace();
    const editBtn = root.descendants.find(
      (n) => n.attributes.get("aria-label") === "Baustein „Vieleck“ bearbeiten",
    )!;
    await act(() => editBtn.listeners.get("click")!({ type: "click" }));
    expect(hasDialog()).toBe(true);
    expect(await fireCtrlZ()).toBe(false);

    readOnly = true;
    await renderWorkspace();
    expect(hasDialog()).toBe(false);

    readOnly = false;
    await renderWorkspace();
    expect(hasDialog()).toBe(false);
    expect(await fireCtrlZ()).toBe(true);

    // 2. Open create dialog, toggle allowProcedures "params" -> "none" -> "params": must stay closed
    const createBtn = root.descendants.find(
      (n) =>
        n.localName === "button" &&
        n.descendants.some((d) => String(d.data).includes("Neuen Block erstellen")),
    )!;
    await act(() => createBtn.listeners.get("click")!({ type: "click" }));
    expect(hasDialog()).toBe(true);

    allowProcedures = "none";
    await renderWorkspace();
    expect(hasDialog()).toBe(false);
    expect(await fireCtrlZ()).toBe(true);

    allowProcedures = "params";
    await renderWorkspace();
    expect(hasDialog()).toBe(false);

    // 3. Open delete confirmation dialog, then externally delete the procedure in source:
    // dialog must close immediately and Ctrl+Z must not stay blocked.
    const deleteBtn = root.descendants.find(
      (n) => n.attributes.get("aria-label") === "Baustein „Vieleck“ löschen",
    )!;
    await act(() => deleteBtn.listeners.get("click")!({ type: "click" }));
    expect(hasDialog()).toBe(true);
    expect(await fireCtrlZ()).toBe(false);

    currentSource = serializeBlockProgram(withoutProcsDoc);
    await renderWorkspace();
    expect(hasDialog()).toBe(false);
    expect(await fireCtrlZ()).toBe(true);
  });
});
