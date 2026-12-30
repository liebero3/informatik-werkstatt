import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BeamerWorkspaceView } from "@oide/contracts";
import {
  getBlocksPreset,
  serializeBlockProgram,
  setBlocksOptOut,
} from "@oide/edu-modules/blocks/core";
import { BlocksReadOnlyRenderer } from "@oide/edu-modules/blocks/renderer";
import { BeamerSolutionView } from "./BeamerSolutionView.js";
import {
  hasInlineBeamerOptOut,
  resetZone2RendererCachesForTests,
} from "./lazy-diagram-renderers.js";
import { buildSubmissionsUrl } from "./speedgrader-helpers.js";
import { SpeedGraderPanel, type SubmissionItem } from "./SpeedGraderPanel.js";

vi.mock("@oide/edu-modules/blocks/blocks.css", () => ({}));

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
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
  get textContent(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((child) => child.textContent).join("");
  }
  click(): void {
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ type: "click", target: this, currentTarget: this });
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

function makeBlocksWorkspace(
  content: string,
  filesOverride?: BeamerWorkspaceView["files"],
): BeamerWorkspaceView {
  return {
    slotId: "slot-blocks-1",
    anonymousLabel: "Lösung A",
    moduleKind: "blocks",
    files: filesOverride ?? [{ path: "program.blocks.json", content }],
    frozenAt: "2026-12-30T03:00:00.000Z",
  };
}

describe("BeamerSolutionView & SpeedGraderPanel for Blocks (#158)", () => {
  let activeRoot: FakeNode | null = null;

  beforeEach(() => {
    resetZone2RendererCachesForTests();
    vi.stubGlobal("document", {
      createElementNS: (_namespace: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
    });
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    if (activeRoot !== null) {
      act(() => {
        render(null, activeRoot as unknown as Element);
      });
      activeRoot = null;
    }
    vi.unstubAllGlobals();
  });

  function mount(node: ComponentChild): FakeNode {
    const root = new FakeNode("root");
    activeRoot = root;
    act(() => {
      render(node, root as unknown as Element);
    });
    return root;
  }

  it("lazily renders program.blocks.json as visual read-only puzzle blocks (hc-light) instead of raw JSON", async () => {
    const hexJson = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const root = mount(
      h(BeamerSolutionView, {
        workspace: makeBlocksWorkspace(hexJson),
        displayLabel: "Lösung A",
        fontScale: "xl",
        lineWrap: false,
        options: { highlightLines: [] },
      }),
    );

    await waitForCondition(() => root.textContent.includes("Sechseck fertig!"));

    expect(root.textContent).toContain("Lösung A");
    expect(root.textContent).toContain("program.blocks.json");
    expect(root.textContent).toContain("Wenn Start geklickt");
    expect(root.textContent).toContain("Wiederhole");
    expect(root.textContent).toContain("Sechseck fertig!");
    // Must NOT render raw JSON keys or interactive form inputs
    expect(root.textContent).not.toContain('"schema"');
    expect(root.textContent).not.toContain("oide.blocks.v1");
    expect(
      root.descendants.filter((n) => /^(button|input|select)$/i.test(n.localName)),
    ).toEqual([]);
    expect(
      root.descendants.some(
        (n) =>
          n.attributes.get("data-theme") === "hc-light" &&
          (n.attributes.get("class") ?? "").includes("oide-blk-readonly--xl"),
      ),
    ).toBe(true);
  });

  it("picks program.blocks.json over auxiliary level.grid.json files via pickMainProgram", async () => {
    const mazeJson = serializeBlockProgram(getBlocksPreset("maze").document);
    const root = mount(
      h(BeamerSolutionView, {
        workspace: makeBlocksWorkspace(mazeJson, [
          { path: "level.grid.json", content: '{"schema":"oide.gridworld.v1"}' },
          { path: "program.blocks.json", content: mazeJson },
        ]),
        displayLabel: "Lösung B",
        fontScale: "lg",
        lineWrap: false,
        options: { highlightLines: [] },
      }),
    );

    await waitForCondition(() => root.textContent.includes("Ziel erreicht!"));

    expect(root.textContent).toContain("program.blocks.json");
    expect(root.textContent).toContain("Solange");
    expect(root.textContent).toContain("Ziel erreicht!");
  });

  it("immediately hides opted-out block programs (< 200 ms, zero blocks and zero PII rendered)", () => {
    const rawHex = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const optedOutJson = setBlocksOptOut(rawHex, true);
    const start = performance.now();
    const root = mount(
      h(BeamerSolutionView, {
        workspace: makeBlocksWorkspace(optedOutJson),
        displayLabel: "Lösung A",
        fontScale: "lg",
        lineWrap: false,
        options: { highlightLines: [] },
      }),
    );
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(200);
    expect(root.textContent).toContain("Beamer-Schutz aktiviert");
    expect(root.textContent).not.toContain("Sechseck fertig!");
    expect(root.textContent).not.toContain("Wiederhole");
    expect(root.textContent).not.toContain("program.blocks.json");
  });

  it("shows an accessible error and recovers cleanly when clicking Erneut versuchen after a transient chunk load failure", async () => {
    let attempts = 0;
    resetZone2RendererCachesForTests({
      blocks: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Transient chunk error");
        }
        return BlocksReadOnlyRenderer;
      },
    });

    const hexJson = serializeBlockProgram(getBlocksPreset("hexagon").document);
    const root = mount(
      h(BeamerSolutionView, {
        workspace: makeBlocksWorkspace(hexJson),
        displayLabel: "Lösung A",
        fontScale: "lg",
        lineWrap: false,
        options: { highlightLines: [] },
      }),
    );

    await waitForCondition(() =>
      root.textContent.includes("Block-Ansicht konnte nicht geladen werden."),
    );

    expect(attempts).toBe(1);
    expect(root.descendants.some((n) => n.attributes.get("role") === "alert")).toBe(true);

    const retryBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent.includes("Erneut versuchen"),
    );
    expect(retryBtn).toBeDefined();

    act(() => {
      retryBtn!.click();
    });

    await waitForCondition(() => root.textContent.includes("Sechseck fertig!"));

    expect(attempts).toBe(2);
    expect(root.textContent).toContain("Sechseck fertig!");
    expect(root.descendants.some((n) => n.attributes.get("role") === "alert")).toBe(false);
  });

  it("renders opted-out blocks submissions visually in SpeedGraderPanel with a raw-JSON toggle", async () => {
    const optedOutHex = setBlocksOptOut(
      serializeBlockProgram(getBlocksPreset("hexagon").document),
      true,
    );
    const submission: SubmissionItem = {
      workspaceId: "ws-blk-1",
      assignmentId: "asg-1",
      assignmentTitle: "Sechseck",
      moduleKind: "blocks",
      updatedAt: "2026-12-30T03:00:00.000Z",
      showcaseOptOut: true,
      blind: true,
      studentLabel: "Abgabe #1",
      submissionStatus: "pending",
      files: [
        {
          id: "file-1",
          path: "program.blocks.json",
          name: "program.blocks.json",
          content: optedOutHex,
          sizeBytes: optedOutHex.length,
        },
      ],
      feedback: [],
    };
    const root = mount(
      h(SpeedGraderPanel, {
        courses: [{ id: "crs-1", title: "Kl. 6a", role: "teacher" } as never],
        selectedCourseId: "crs-1",
        onSelectCourse: () => {},
        assignments: [],
        assignmentId: "",
        onSelectAssignment: () => {},
        grading: {
          feedback: {
            loaded: { url: buildSubmissionsUrl("crs-1", "", true), data: [submission] },
            setLoaded: () => {},
            selectedWorkspaceId: "ws-blk-1",
            select: () => {},
            drafts: {},
            change: () => {},
            discardSaved: () => {},
          },
          blindMode: true,
          setBlindMode: () => {},
        } as never,
        sessionExpired: false,
        apiFetch: async () => new Response(JSON.stringify([submission]), { status: 200 }),
        onNotice: () => {},
        onError: () => {},
      }),
    );

    await waitForCondition(() => root.textContent.includes("Sechseck fertig!"));

    // Teacher sees visual blocks even when showcaseOptOut is true (private grading view)
    expect(root.textContent).toContain("Wenn Start geklickt");
    expect(root.textContent).toContain("Sechseck fertig!");
    expect(root.textContent).not.toContain('"schema"');

    // Clicking "Roh-JSON" switches to raw JSON inspection
    const toggleBtn = root.descendants.find(
      (n) => n.localName === "button" && n.textContent.includes("Roh-JSON"),
    )!;
    expect(toggleBtn).toBeDefined();
    act(() => {
      toggleBtn.click();
    });
    expect(root.textContent).toContain('"schema"');
    expect(root.textContent).toContain("Als Blöcke anzeigen");
  });

  it("detects inline Beamer opt-out flags cleanly across module kinds", () => {
    const rawHex = serializeBlockProgram(getBlocksPreset("hexagon").document);
    expect(hasInlineBeamerOptOut("blocks", rawHex)).toBe(false);
    expect(hasInlineBeamerOptOut("blocks", setBlocksOptOut(rawHex, true))).toBe(true);
    expect(hasInlineBeamerOptOut("python", "# nicht zeigen\nprint(1)")).toBe(true);
    expect(hasInlineBeamerOptOut("java", "// nicht zeigen\nclass Main {}")).toBe(true);
    expect(hasInlineBeamerOptOut("struktogramm", '{"showcaseOptOut": true}')).toBe(true);
    expect(hasInlineBeamerOptOut("blocks", "{broken json")).toBe(false);
  });
});
