import { h, render, type ComponentChild } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockProgramDocument } from "./ast.js";
import { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
import { getBlocksPreset } from "./examples.js";

/** The few DOM parts Preact needs to draw a tree once; there is no DOM library in this repo. */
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
  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelector(): null {
    return null;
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

  it("can keep single blocks read-only while the rest stays editable", () => {
    const fields = (isBlockReadOnly?: BlockTreeViewProps["isBlockReadOnly"]) =>
      draw({
        doc: twoScripts,
        onUpdateBlock: () => {},
        ...(isBlockReadOnly !== undefined ? { isBlockReadOnly } : {}),
      })
        .filter((node) => /input|select/.test(node.localName))
        .map((node) => node.attributes.get("aria-label"));
    expect(fields()).toContain("Schritte vorwärts");
    const locked = fields((block) => block.kind === "turtle_forward");
    expect(locked).not.toContain("Schritte vorwärts");
    expect(locked).toHaveLength(fields().length - 1);
  });
});
