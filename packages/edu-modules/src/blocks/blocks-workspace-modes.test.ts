import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseStruktogrammDocument } from "../struktogramm/struktogramm-doc.js";
import type { StruktogrammRendererProps } from "../struktogramm/StruktogrammRenderer.js";
import { serializeBlockProgram } from "./ast.js";
import {
  DEFAULT_PREDICT_QUESTION_DE,
  resetBlocksStruktogrammRendererCacheForTests,
} from "./BlocksInspectorPanels.js";
import { BlocksWorkspaceView, type BlocksWorkspaceViewProps } from "./BlocksWorkspaceView.js";
import { getBlocksPreset } from "./examples.js";

const mockState = vi.hoisted(() => ({
  struktogrammImportCount: 0,
  struktogrammCalls: [] as StruktogrammRendererProps[],
}));

vi.mock("../stage/StageViewport.js", () => ({
  StageViewport: () => h("div", { "data-mock-stage": "true" }, "MockStage"),
}));

vi.mock("../struktogramm/StruktogrammRenderer.js", () => {
  mockState.struktogrammImportCount += 1;
  return {
    StruktogrammRenderer: (props: StruktogrammRendererProps) => {
      mockState.struktogrammCalls.push(props);
      return h(
        "div",
        {
          "data-mock-struktogramm": "true",
          "data-theme": props.theme,
          "data-pseudocode-lock": String(props.pseudocodeLock),
        },
        "MockStruktogramm",
      );
    },
  };
});

class FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => {} };
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  parentNode: FakeNode | null = null;
  value = "";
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
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const key = type.toLowerCase();
    const list = this.listeners.get(key) ?? [];
    list.push(listener.bind(this));
    this.listeners.set(key, list);
  }
  removeEventListener(): void {}
  matches(): boolean {
    return false;
  }
  querySelector(): FakeNode | null {
    return null;
  }
  querySelectorAll(): readonly FakeNode[] {
    return [];
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 600, bottom: 400, width: 600, height: 400 };
  }
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
  get textContent(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((child) => child.textContent).join("");
  }
  click(): void {
    let stopped = false;
    let cursor: FakeNode | null = this;
    while (cursor !== null && !stopped) {
      for (const listener of cursor.listeners.get("click") ?? []) {
        listener({
          type: "click",
          target: this,
          currentTarget: cursor,
          stopPropagation: () => {
            stopped = true;
          },
          preventDefault: () => {},
        });
      }
      cursor = cursor.parentNode;
    }
  }
}

async function waitForCondition(check: () => boolean, maxTicks = 40): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) {
      return;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

describe("BlocksWorkspaceView Tafelmodus (#158) & Lazy Struktogramm Tab (#170)", () => {
  const storageSetItem = vi.fn();
  const sessionSetItem = vi.fn();

  beforeEach(() => {
    mockState.struktogrammCalls.length = 0;
    resetBlocksStruktogrammRendererCacheForTests();
    storageSetItem.mockClear();
    sessionSetItem.mockClear();

    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
      createElement: (name: string) => new FakeNode(name),
      addEventListener: () => {},
      removeEventListener: () => {},
      activeElement: null,
    });
    vi.stubGlobal("window", {
      innerHeight: 900,
      innerWidth: 1280,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("CSS", {
      escape: (value: string) => value,
    });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("ResizeObserver", class {
      observe(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal("IntersectionObserver", class {
      observe(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: storageSetItem,
      removeItem: () => {},
    });
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: sessionSetItem,
      removeItem: () => {},
    });
  });

  let activeRoot: FakeNode | null = null;

  afterEach(() => {
    if (activeRoot !== null) {
      act(() => {
        render(null, activeRoot as unknown as Element);
      });
      activeRoot = null;
    }
    vi.unstubAllGlobals();
  });

  function mountWorkspace(props: BlocksWorkspaceViewProps): FakeNode {
    const root = new FakeNode("root");
    activeRoot = root;
    act(() => {
      render(h(BlocksWorkspaceView, props) as ComponentChild, root as unknown as Element);
    });
    return root;
  }

  function findButtonByText(root: FakeNode, text: string): FakeNode {
    const btn = root.descendants.find(
      (node) => node.localName === "button" && node.textContent.includes(text),
    );
    if (btn === undefined) {
      throw new Error(`Button containing "${text}" not found`);
    }
    return btn;
  }

  it("toggles serverless Tafelmodus (125% zoom, hidden palette, live vars) and PRIMM Vorhersage-Stopp with 0 browser storage", async () => {
    const spiralSource = serializeBlockProgram(getBlocksPreset("spiral").document);
    const root = mountWorkspace({
      source: spiralSource,
      theme: "light",
      onChange: () => {},
    });

    // Normal mode: palette, insertion marks, and grips are shown; board mode is off
    expect(root.descendants.some((n) => n.attributes.get("id") === "oide-blocks-palette-drawer")).toBe(true);
    expect(root.descendants.some((n) => n.attributes.get("data-board-mode") === "true")).toBe(false);
    expect(root.descendants.some((n) => n.attributes.get("class") === "oide-blk-insert")).toBe(true);
    expect(root.descendants.some((n) => n.attributes.get("class") === "oide-blk-grip")).toBe(true);
    expect(root.textContent).not.toContain("Bühne verdecken");

    // 1-click Tafelmodus ON
    await act(() => {
      findButtonByText(root, "Tafelmodus").click();
    });

    expect(root.descendants.some((n) => n.attributes.get("data-board-mode") === "true")).toBe(true);
    expect(root.descendants.some((n) => n.attributes.get("id") === "oide-blocks-palette-drawer")).toBe(false);
    expect(root.textContent).toContain("Tafelmodus beenden");
    expect(root.textContent).toContain("Bühne verdecken");
    // Editing/insertion chrome is completely disabled in Tafelmodus (#158 review)
    const treeNode = root.descendants.find((n) =>
      (n.attributes.get("class") ?? "").includes("oide-blk-tree"),
    )!;
    expect(treeNode.attributes.get("data-editable")).toBe("false");
    expect(root.descendants.filter((n) => n.attributes.get("class") === "oide-blk-insert")).toEqual([]);
    expect(root.descendants.filter((n) => n.attributes.get("class") === "oide-blk-grip")).toEqual([]);
    expect(
      root.descendants.filter((n) => (n.attributes.get("class") ?? "").includes("oide-blk-mark-hint")),
    ).toEqual([]);
    expect(root.textContent).not.toContain("Hier einfügen");
    // Block selection for classroom discussion still works in Tafelmodus
    const firstBlockBtn = treeNode.descendants.find(
      (n) => n.localName === "button" && n.attributes.get("class") === "oide-blk-name",
    )!;
    expect(firstBlockBtn).toBeDefined();
    await act(() => {
      firstBlockBtn.click();
    });
    expect(
      treeNode.descendants.some((n) => n.attributes.get("data-selected") === "true"),
    ).toBe(true);
    // Live variables strip shown in Tafelmodus while uncovered
    expect(root.textContent).toContain("laenge");
    expect(root.textContent).toContain("164");

    // Toggle PRIMM Vorhersage-Stopp curtain ON -> default German prompt covers stage and hides live vars
    await act(() => {
      findButtonByText(root, "Bühne verdecken").click();
    });

    expect(root.textContent).toContain("PRIMM · Vorhersage-Stopp");
    expect(root.textContent).toContain(DEFAULT_PREDICT_QUESTION_DE);
    expect(
      root.descendants.some((n) => n.attributes.get("aria-label") === "Live-Variablen im Tafelmodus"),
    ).toBe(false);

    // Reveal stage directly via the curtain's primary button
    await act(() => {
      const curtainReveal = root.descendants.find(
        (n) =>
          n.localName === "button" &&
          (n.attributes.get("class") ?? "").includes("oide-blk-predict-reveal"),
      )!;
      curtainReveal.click();
    });

    expect(root.textContent).not.toContain("PRIMM · Vorhersage-Stopp");
    expect(
      root.descendants.some((n) => n.attributes.get("aria-label") === "Live-Variablen im Tafelmodus"),
    ).toBe(true);

    // Exiting Tafelmodus restores palette and resets curtain
    await act(() => {
      findButtonByText(root, "Bühne verdecken").click();
    });
    await act(() => {
      findButtonByText(root, "Tafelmodus beenden").click();
    });
    expect(root.descendants.some((n) => n.attributes.get("data-board-mode") === "true")).toBe(false);
    expect(root.descendants.some((n) => n.attributes.get("id") === "oide-blocks-palette-drawer")).toBe(true);
    expect(root.textContent).not.toContain("PRIMM · Vorhersage-Stopp");

    // Strictly 0 bytes written to browser storage (sharedDevice === true invariant)
    expect(storageSetItem).not.toHaveBeenCalled();
    expect(sessionSetItem).not.toHaveBeenCalled();
  });

  it("displays a custom predictQuestionDe prop on the PRIMM Vorhersage-Stopp card", async () => {
    const customQuestion = "Welche Figur entsteht bei 6 Wiederholungen mit 60° Linksdrehung?";
    const root = mountWorkspace({
      source: serializeBlockProgram(getBlocksPreset("hexagon").document),
      predictQuestionDe: customQuestion,
      onChange: () => {},
    });

    await act(() => {
      findButtonByText(root, "Tafelmodus").click();
    });
    await act(() => {
      findButtonByText(root, "Bühne verdecken").click();
    });

    expect(root.textContent).toContain(customQuestion);
    expect(root.textContent).not.toContain(DEFAULT_PREDICT_QUESTION_DE);
  });

  it("lazy-loads StruktogrammRenderer ONLY when the Struktogramm tab is opened and passes pseudocodeLock + active theme", async () => {
    const hexSource = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const root = mountWorkspace({
      source: hexSource,
      theme: "hc-dark",
      onChange: () => {},
    });

    // Default tab is Stage: StruktogrammRenderer must NOT have been imported or rendered yet!
    expect(mockState.struktogrammImportCount).toBe(0);
    expect(mockState.struktogrammCalls).toHaveLength(0);
    expect(root.textContent).not.toContain("MockStruktogramm");

    // Switch to the "Struktogramm" tab
    act(() => {
      findButtonByText(root, "Struktogramm").click();
    });
    await waitForCondition(() => mockState.struktogrammCalls.length > 0);

    expect(mockState.struktogrammImportCount).toBe(1);
    expect(mockState.struktogrammCalls.length).toBeGreaterThanOrEqual(1);
    const lastCall = mockState.struktogrammCalls.at(-1)!;
    expect(lastCall.theme).toBe("hc-dark");
    expect(lastCall.pseudocodeLock).toBe(true);

    const parsed = parseStruktogrammDocument(lastCall.value);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.doc.model?.text).toBe("Stiftfarbe Blau");
    }
    expect(root.textContent).toContain("MockStruktogramm");
  });
});
