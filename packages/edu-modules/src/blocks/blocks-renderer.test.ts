import { readFileSync } from "node:fs";
import { h, render, type ComponentChild } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeId } from "@oide/contracts";
import { serializeBlockProgram, setBlocksOptOut } from "./ast.js";
import {
  BlocksReadOnlyRenderer,
  type BlocksReadOnlyRendererProps,
} from "./BlocksRenderer.js";
import { getBlocksPreset } from "./examples.js";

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
  addEventListener(): void {}
  removeEventListener(): void {}
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
  get textContent(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((child) => child.textContent).join("");
  }
}

function draw(props: BlocksReadOnlyRendererProps): FakeNode {
  const root = new FakeNode("root");
  render(h(BlocksReadOnlyRenderer, props) as ComponentChild, root as unknown as Element);
  return root;
}

describe("BlocksReadOnlyRenderer (#158)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("renders Turtle and GridWorld programs as strictly read-only puzzle blocks with zero interactive elements", () => {
    for (const presetId of ["hexagon", "spiral", "maze"] as const) {
      const source = serializeBlockProgram(getBlocksPreset(presetId).document);
      const root = draw({ value: source, theme: "hc-light", fontScale: "xl" });
      const nodes = root.descendants;

      const interactive = nodes.filter((node) =>
        /^(button|input|select|textarea)$/i.test(node.localName),
      );
      expect(interactive, `${presetId} must have zero interactive controls`).toEqual([]);
      expect(root.textContent).toContain("Wenn Start geklickt");
      expect(
        nodes.some((node) => node.attributes.get("aria-label") === "Blockprogramm (schreibgeschützt)"),
      ).toBe(true);
    }

    const mazeRoot = draw({
      value: serializeBlockProgram(getBlocksPreset("maze").document),
      theme: "hc-light",
      fontScale: "lg",
    });
    expect(mazeRoot.textContent).toContain("Solange");
    expect(mazeRoot.textContent).toContain("nicht am Ziel?");
    expect(mazeRoot.textContent).toContain("Sonst");
  });

  it.each(["light", "dark", "hc-light", "hc-dark"] as const satisfies readonly ThemeId[])(
    "applies theme %s and scales cleanly across BeamerFontScale values",
    (theme) => {
      const source = serializeBlockProgram(getBlocksPreset("hexagon").document);
      const root = draw({ value: source, theme, fontScale: "xl", compact: true });
      const wrapper = root.childNodes[0]!;
      expect(wrapper.attributes.get("data-theme")).toBe(theme);
      expect(wrapper.attributes.get("data-compact")).toBe("true");
      expect(wrapper.attributes.get("class")).toContain("oide-blk-readonly--xl");
      expect(wrapper.attributes.get("class")).toContain("oide-blk-readonly--compact");
    },
  );

  it("handles blank starters and broken/adversarial JSON gracefully without throwing", () => {
    for (const blank of ["", "   ", "{}"]) {
      const root = draw({ value: blank, theme: "hc-light" });
      expect(root.textContent).toContain("Wenn Start geklickt");
      expect(root.textContent).toContain("noch leer");
    }

    const malformed = draw({ value: "{not valid json", theme: "hc-light" });
    expect(malformed.descendants.some((node) => node.attributes.get("role") === "alert")).toBe(true);
    expect(malformed.textContent).toContain("kein lesbares Blockprogramm");

    const invalidSchema = draw({
      value: JSON.stringify({ schema: "wrong.v99", mode: "turtle", fibers: [] }),
      theme: "hc-light",
    });
    expect(invalidSchema.descendants.some((node) => node.attributes.get("role") === "alert")).toBe(
      true,
    );

    const protoPollute = draw({
      value: JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "turtle",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "b1", kind: "set_var", name: "__proto__", value: { kind: "number", value: 1 } },
            ],
          },
        ],
      }),
      theme: "hc-light",
    });
    expect(protoPollute.descendants.some((node) => node.attributes.get("role") === "alert")).toBe(
      true,
    );
  });

  it("enforces showcaseOptOut when respectOptOut is true and allows private grading when false", () => {
    const raw = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const optedOut = setBlocksOptOut(raw, true);

    const beamerRoot = draw({ value: optedOut, theme: "hc-light", respectOptOut: true });
    expect(beamerRoot.textContent).toContain("Beamer-Schutz aktiviert");
    expect(beamerRoot.textContent).not.toContain("Sechseck fertig!");
    expect(beamerRoot.textContent).not.toContain("Wiederhole");

    const speedGraderRoot = draw({ value: optedOut, theme: "light", respectOptOut: false });
    expect(speedGraderRoot.textContent).toContain("Sechseck fertig!");
    expect(speedGraderRoot.textContent).toContain("Wiederhole");
  });

  it("maintains strict Zone-2 source isolation (never imports VM, editor UI, popovers, or @oide/stage engines)", () => {
    const rendererSrc = readFileSync(new URL("./BlocksRenderer.tsx", import.meta.url), "utf8");
    const entrySrc = readFileSync(new URL("./renderer.ts", import.meta.url), "utf8");
    const astCoreSrc = readFileSync(new URL("./ast-core.ts", import.meta.url), "utf8");
    const registrySrc = readFileSync(new URL("./block-registry.ts", import.meta.url), "utf8");
    const allSpecifiers = (src: string) =>
      [...src.matchAll(/(?:from|import\s*\()\s*["']([^"']+)["']/g)].map(([, spec]) => spec!);
    const runtimeSpecifiers = (src: string) =>
      [
        ...src.matchAll(/^(?!import\s+type\b)(?:import|export)\b[^\n]*?\bfrom\s+["']([^"']+)["']/gm),
        ...src.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g),
      ].map(([, spec]) => spec!);

    const rendererImports = [...allSpecifiers(rendererSrc), ...allSpecifiers(entrySrc)];
    for (const forbidden of [
      "./vm.js",
      "./BlocksWorkspaceView.js",
      "./BlockPalette.js",
      "./SlotPopover.js",
      "./AngleDial.js",
      "./ExprSlot.js",
      "./use-block-drag.js",
      "StageViewport",
      "@oide/stage",
    ]) {
      expect(
        rendererImports.some((spec) => spec.includes(forbidden)),
        `BlocksRenderer must never import ${forbidden}`,
      ).toBe(false);
    }

    // ast-core.ts and block-registry.ts must have ZERO runtime @oide/stage imports
    for (const [name, src] of [
      ["ast-core.ts", astCoreSrc],
      ["block-registry.ts", registrySrc],
    ] as const) {
      expect(
        runtimeSpecifiers(src).filter((spec) => spec.includes("@oide/stage")),
        `${name} must have zero runtime @oide/stage imports`,
      ).toEqual([]);
    }
  });
});
