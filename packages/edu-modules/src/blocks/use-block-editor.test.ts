import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGridWorldV1 } from "@oide/stage/core";
import {
  parseBlockProgram,
  serializeBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import { describeBlock, parseNumberDe } from "./block-registry.js";
import { getPaletteItems } from "./palette-items.js";
import type { BlocksPolicyConfig } from "./policy.js";
import { useBlockDrag } from "./use-block-drag.js";
import { useBlockEditor } from "./use-block-editor.js";

/**
 * What happens to the selection, the insertion mark, a choice of blocks to wrap, a waiting focus
 * and a running drag when the program changes under them. The hooks run without a page: the pane
 * only knows which selectors it can find.
 */

const go = (id: string): BlockNode => ({
  id,
  kind: "turtle_forward",
  steps: { kind: "number", value: 1 },
});
const steps = (id: string, value: number): BlockNode =>
  ({ ...go(id), steps: { kind: "number", value } }) as BlockNode;
const loop = (id: string, body: readonly BlockNode[]): BlockNode => ({
  id,
  kind: "repeat",
  times: { kind: "number", value: 2 },
  body,
});
const programOf = (...blocks: readonly BlockNode[]): string => {
  const doc: BlockProgramDocument = {
    schema: "oide.blocks.v1",
    mode: "turtle",
    fibers: [
      { id: "main", trigger: "on_start", blocks },
      { id: "signal", trigger: "on_broadcast", eventName: "los", blocks: [go("other")] },
    ],
  };
  return serializeBlockProgram(doc);
};
const at = (index: number) => ({ fiberId: "main", branch: "blocks", index });

type Editor = ReturnType<typeof useBlockEditor>;
type Drag = ReturnType<typeof useBlockDrag>;

let frames: (() => void)[] = [];
/** Selectors that find nothing, e.g. because the script around the block is folded. */
let hidden: string[] = [];
let focused: string[] = [];

const pane = {
  contains: () => false,
  querySelector: (selector: string) =>
    hidden.some((part) => selector.includes(part))
      ? null
      : { focus: () => focused.push(selector), scrollIntoView: () => {} },
};

function open(
  source: string,
  extraOptions?: {
    readonly policy?: BlocksPolicyConfig;
    readonly extraBlocksUnlocked?: boolean;
    readonly inExam?: boolean;
    readonly hasServerGridSpec?: boolean;
  },
) {
  const root = { childNodes: [], firstChild: null };
  let props = {
    source,
    readOnly: false,
    ...(extraOptions?.policy !== undefined ? { policy: extraOptions.policy } : {}),
    ...(extraOptions?.extraBlocksUnlocked !== undefined
      ? { extraBlocksUnlocked: extraOptions.extraBlocksUnlocked }
      : {}),
    ...(extraOptions?.inExam !== undefined ? { inExam: extraOptions.inExam } : {}),
    ...(extraOptions?.hasServerGridSpec !== undefined
      ? { hasServerGridSpec: extraOptions.hasServerGridSpec }
      : {}),
  };
  let writes = 0;
  const now = {} as { editor: Editor; drag: Drag };
  const View = () => {
    now.editor = useBlockEditor({
      ...props,
      onChange: (next) => {
        writes += 1;
        props = { ...props, source: next };
      },
      onInteract: () => {},
      onOpenPalette: () => {},
    });
    now.editor.paneRef.current = pane as unknown as HTMLDivElement;
    now.drag = useBlockDrag({
      paneRef: now.editor.paneRef,
      source: props.source,
      isEnabled: now.editor.canEdit,
      onDrop: now.editor.dropBlock,
    });
    return null;
  };
  const show = (tree: ComponentChild) => render(tree, root as unknown as Element);
  return {
    get editor() {
      return now.editor;
    },
    get drag() {
      return now.drag.drag;
    },
    get source() {
      return props.source;
    },
    /** How often the file was written, whatever was in it. */
    get writes() {
      return writes;
    },
    startDrag: (blockId: string, event: PointerEvent) => now.drag.startDrag(blockId, event),
    /** Runs one user action, then everything that waits for the next frame. */
    async do(effect: (editor: Editor) => void) {
      await act(() => {
        effect(now.editor);
        show(h(View, null));
      });
      await this.nextFrame();
    },
    nextFrame: () => act(() => frames.splice(0).forEach((run) => run())),
    /** Somebody else changes the file, or the teacher freezes it. */
    outside: (change: Partial<typeof props>) =>
      act(() => {
        props = { ...props, ...change };
        show(h(View, null));
      }),
    close: () => act(() => show(null)),
  };
}

const key = (name: string, modifiers: Partial<KeyboardEvent> = {}): KeyboardEvent =>
  ({ key: name, preventDefault: () => {}, ...modifiers }) as KeyboardEvent;

beforeEach(() => {
  frames = [];
  hidden = [];
  focused = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("HTMLInputElement", class {});
  vi.stubGlobal("document", Object.assign(new EventTarget(), { activeElement: null, body: {} }));
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => vi.unstubAllGlobals());

async function openWith(...blocks: readonly BlockNode[]) {
  const view = open(programOf(...blocks));
  await view.outside({});
  return view;
}

describe("selection and insertion mark", () => {
  it("stay together when blocks are added or moved from outside", async () => {
    const view = await openWith(go("a"), go("b"));
    await view.do((editor) => editor.selectBlock("a"));
    expect(view.editor.insertionPoint).toEqual(at(1));
    await view.outside({ source: programOf(go("new"), go("b"), go("a")) });
    expect(view.editor.selectedBlock?.id).toBe("a");
    expect(view.editor.insertionPoint).toEqual(at(3));
  });

  it("stay together when a move is undone", async () => {
    const view = await openWith(go("a"), go("b"), go("c"));
    await view.do((editor) => editor.selectBlock("a"));
    await view.do((editor) => editor.applyAction("down", "a"));
    await view.do((editor) => editor.applyAction("down", "a"));
    expect(view.editor.insertionPoint).toEqual(at(3));
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.insertionPoint).toEqual(at(2));
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.insertionPoint).toEqual(at(1));
    await view.do((editor) => editor.travelHistory("redo", false));
    expect(view.editor.insertionPoint).toEqual(at(2));
  });

  it("keep a mark behind a bracket behind that bracket", async () => {
    const view = await openWith(loop("loop", [go("a")]));
    await view.do((editor) => editor.selectBlock("loop", { ...at(1), branch: "blocks" }));
    await view.outside({ source: programOf(go("new"), loop("loop", [go("a")])) });
    expect(view.editor.insertionPoint).toEqual(at(2));
  });

  it("end with the block: the mark takes its place, and nothing comes back later", async () => {
    const view = await openWith(go("a"), go("b"), go("c"));
    await view.do((editor) => editor.selectBlock("b"));
    await view.outside({ source: programOf(go("a"), go("c")) });
    expect(view.editor.selectedBlock).toBeNull();
    expect(view.editor.insertionPoint).toEqual(at(1));
    await view.outside({ source: programOf(go("a"), go("b"), go("c")) });
    expect(view.editor.selectedBlock).toBeNull();
    expect(view.editor.insertionPoint).toEqual(at(1));
  });

  it("move to the end of the program when the place of the mark is gone, and stay there", async () => {
    const long = programOf(go("a"), go("b"), go("c"));
    const view = await openWith(go("a"), go("b"), go("c"));
    await view.do((editor) => editor.selectInsertionPoint({ ...at(2), branch: "blocks" }));
    await view.outside({ source: programOf(go("a")) });
    expect(view.editor.insertionPoint).toEqual(at(1));
    await view.outside({ source: long });
    expect(view.editor.insertionPoint).toEqual(at(3));
  });

  it("survive freezing, but nothing can be changed meanwhile", async () => {
    const view = await openWith(go("a"), go("b"));
    await view.do((editor) => editor.selectBlock("a"));
    await view.outside({ readOnly: true });
    await view.do((editor) => editor.applyAction("delete", "a"));
    await view.outside({ readOnly: false });
    expect(view.editor.selectedBlock?.id).toBe("a");
    expect(view.editor.insertionPoint).toEqual(at(1));
  });
});

describe("a change that arrives late", () => {
  // Browsers report "focus left" while a field is being removed. Its handler still knows the old
  // program, and a number that was too small is saved then.
  it.each([
    ["its block was deleted by somebody else", { source: programOf(go("b"), go("c")) }],
    ["the program was frozen", { readOnly: true }],
  ])("does not overwrite the file when %s", async (_name, change) => {
    const view = await openWith(go("a"), go("b"));
    const { replaceBlock, applyAction } = view.editor;
    await view.outside(change);
    const before = view.editor.doc;
    await view.do(() => {
      replaceBlock({ ...go("a"), kind: "turtle_backward" } as BlockNode, true);
      applyAction("duplicate", "b");
    });
    expect(view.editor.doc).toEqual(before);
    expect(view.editor.canUndo).toBe(false);
  });

  it("does not bring back what an outdated undo knows", async () => {
    const view = await openWith(go("a"));
    await view.do((editor) => editor.replaceBlock(steps("a", 5), true));
    const { travelHistory } = view.editor;
    await view.do((editor) => editor.replaceBlock(steps("a", 7), true));
    await view.do(() => travelHistory("undo", false));
    expect(view.source).toBe(programOf(steps("a", 7)));
  });

  it("does not reach the next file after the editor was closed", async () => {
    const view = await openWith(go("a"));
    const { replaceBlock } = view.editor;
    const before = view.source;
    await view.close();
    replaceBlock(steps("a", 9), true);
    expect(view.source).toBe(before);
  });

  it("is refused if the same moment already brought a change", async () => {
    const view = await openWith(go("a"));
    await view.do((editor) => {
      editor.replaceBlock(steps("a", 5), true);
      editor.replaceBlock(steps("a", 9), true);
    });
    expect(view.source).toBe(programOf(steps("a", 5)));
  });
});

describe("typed text and open boxes", () => {
  it("survive every edit made here", async () => {
    const view = await openWith(go("a"), go("b"));
    const { revision } = view.editor;
    await view.do((editor) => editor.replaceBlock(steps("a", 5), true));
    await view.do((editor) => editor.replaceBlock(steps("a", 50), true));
    await view.do((editor) => editor.applyAction("duplicate", "b"));
    await view.outside({}); // rendered again without a change
    expect(view.editor.revision).toBe(revision);
  });

  it("end with every other change: undo, redo, somebody else, a template", async () => {
    const view = await openWith(go("a"), go("b"));
    await view.do((editor) => editor.replaceBlock(steps("a", 5), true));
    const own = view.source;
    const changes = [
      () => view.do((editor) => editor.travelHistory("undo", false)),
      () => view.do((editor) => editor.travelHistory("redo", false)),
      () => view.outside({ source: programOf(go("b")) }),
      () => view.outside({ source: own }), // also back to what was written here
      () =>
        view.do((editor) =>
          editor.replaceProgram({ labelDe: "x", document: { ...editor.doc, meta: {} } }),
        ),
    ];
    for (const [index, change] of changes.entries()) {
      const { revision } = view.editor;
      await change();
      expect(view.editor.revision, String(index)).toBe(revision + 1);
    }
  });

  it("make one step per value until it is left", async () => {
    const view = await openWith(go("a"));
    const type = (value: number) => view.do((editor) => editor.replaceBlock(steps("a", value), true));
    await type(5);
    await type(50);
    await view.do((editor) => editor.endTyping());
    await type(7);
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.source).toBe(programOf(steps("a", 50)));
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.source).toBe(programOf(go("a")));
  });
});

describe("choosing blocks to wrap", () => {
  const blocks = [go("a"), loop("loop", [go("b"), go("c")]), go("d")];
  const startAt = async (blockId: string) => {
    const view = await openWith(...blocks);
    await view.do((editor) => editor.selectBlock(blockId));
    await view.do((editor) => editor.applyAction("wrap", blockId));
    return view;
  };
  const shift = (name: "ArrowUp" | "ArrowDown", focusedId: string) => (editor: Editor) =>
    editor.handleBlockKeyDown(focusedId, key(name, { shiftKey: true }));

  it("goes on from the bracket after a block inside it was tapped", async () => {
    const view = await startAt("a");
    await view.do((editor) => editor.selectBlock("b"));
    expect(view.editor.wrapIds).toEqual(["a", "loop"]);
    await view.do(shift("ArrowDown", "b"));
    expect(view.editor.wrapIds).toEqual(["a", "loop", "d"]);
    await view.do(shift("ArrowUp", "b"));
    await view.do(shift("ArrowUp", "b"));
    expect(view.editor.wrapIds).toEqual(["a"]);
    await view.do(shift("ArrowUp", "b"));
    expect(view.editor.wrapIds).toEqual(["a"]);
  });

  it("goes on in the list outside after starting inside a bracket", async () => {
    const view = await startAt("c");
    await view.do((editor) => editor.selectBlock("d"));
    expect(view.editor.wrapIds).toEqual(["loop", "d"]);
    await view.do(shift("ArrowUp", "d"));
    await view.do(shift("ArrowUp", "d"));
    expect(view.editor.wrapIds).toEqual(["a", "loop"]);
  });

  it("ends when a chosen block disappears, and does not come back with it", async () => {
    const view = await startAt("a");
    await view.outside({ source: programOf(...blocks.slice(1)) });
    expect(view.editor.wrapIds).toEqual([]);
    await view.outside({ source: programOf(...blocks) });
    expect(view.editor.wrapIds).toEqual([]);
  });

  it("ends when the program is frozen", async () => {
    const view = await startAt("a");
    await view.outside({ readOnly: true });
    expect(view.editor.wrapIds).toEqual([]);
    await view.outside({ readOnly: false });
    expect(view.editor.wrapIds).toEqual([]);
  });

  it("goes on when something else changes, and ends with undo", async () => {
    const view = await openWith(...blocks);
    await view.do((editor) => editor.selectBlock("d"));
    await view.do((editor) => editor.applyAction("duplicate", "d"));
    await view.do((editor) => editor.applyAction("wrap", "a"));
    await view.outside({}); // a render without any change
    expect(view.editor.wrapIds).toEqual(["a"]);
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.wrapIds).toEqual([]);
  });
});

describe("waiting focus", () => {
  it("is given up if its block cannot be seen, instead of striking later", async () => {
    const view = await openWith(go("a"));
    await view.do((editor) => editor.selectBlock("other"));
    hidden = ["other"]; // folded
    focused = [];
    await view.do((editor) => editor.leavePalette());
    expect(focused).toEqual([]);
    hidden = [];
    await view.outside({ source: programOf(go("a"), go("typed")) });
    expect(focused).toEqual([]);
  });

  it("leaving the palette or the wrap card opens the folded script around the block", async () => {
    const view = await openWith(go("a"));
    await view.do((editor) => editor.selectBlock("other"));
    let point = view.editor.insertionPoint;
    await view.do((editor) => editor.leavePalette());
    expect(view.editor.insertionPoint).toEqual(point);
    expect(view.editor.insertionPoint).not.toBe(point); // a new object unfolds the script

    await view.do((editor) => editor.applyAction("wrap", "other"));
    point = view.editor.insertionPoint;
    await view.do((editor) => editor.cancelWrap());
    expect(view.editor.insertionPoint).not.toBe(point);
    expect(focused.at(-1)).toContain("other");
  });

  it("goes to the insertion mark when the selected block is gone", async () => {
    const view = await openWith(go("a"), go("b"));
    await view.do((editor) => editor.selectBlock("b"));
    await view.outside({ source: programOf(go("a")) });
    focused = [];
    await view.do((editor) => editor.leavePalette());
    expect(focused).toEqual([".oide-blk-seam[data-active=true] button"]);
  });

  it("does not follow a tap in the palette after the keyboard was used there before", async () => {
    const view = await openWith(go("a"));
    await view.do((editor) => editor.handleBlockKeyDown("a", key("+")));
    await view.do((editor) => editor.selectBlock("a")); // back in the program by finger
    focused = [];
    const item = { labelDe: "Gehe", category: "motion", block: go("x") } as const;
    await view.do((editor) => editor.insertItem(item));
    expect(view.editor.doc.fibers[0]!.blocks).toHaveLength(2);
    expect(focused).toEqual([]);
  });
});

describe("a running drag", () => {
  const box = { left: 0, top: 0, right: 300, bottom: 300 };
  const pointer = (type: string, y: number) =>
    Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      buttons: 1,
      clientX: 20,
      clientY: y,
    });

  async function dragOverSeam(changeBeforeMove?: { readonly source: string }) {
    const seam = {
      dataset: { dropPoint: JSON.stringify(at(0)) },
      matches: () => true,
      getBoundingClientRect: () => ({ ...box, top: 10, bottom: 10 }),
    };
    vi.spyOn(pane, "querySelector").mockImplementation(((selector: string) =>
      selector.includes("viewport")
        ? { getBoundingClientRect: () => box, scrollTop: 0 }
        : null) as unknown as typeof pane.querySelector);
    Object.assign(pane, { querySelectorAll: () => [seam] });
    const grip = Object.assign(new EventTarget(), {
      setPointerCapture: () => {},
      closest: () => ({ contains: () => false }),
    });
    const view = await openWith(go("a"), go("b"));
    await act(() => {
      const down = pointer("pointerdown", 200);
      Object.defineProperty(down, "currentTarget", { value: grip });
      view.startDrag("b", down as unknown as PointerEvent);
    });
    if (changeBeforeMove !== undefined) {
      await view.outside(changeBeforeMove);
    }
    await act(() => {
      window.dispatchEvent(pointer("pointermove", 20));
    });
    expect(view.drag).toEqual({ blockId: "b", target: { kind: "place", point: at(0) } });
    const release = () =>
      act(() => {
        window.dispatchEvent(pointer("pointerup", 20));
      });
    return { view, release };
  }
  afterEach(() => vi.restoreAllMocks());

  const idsOf = (editor: Editor) => editor.doc.fibers[0]!.blocks.map(({ id }) => id);

  it("moves the block on release", async () => {
    const { view, release } = await dragOverSeam();
    await release();
    await view.outside({});
    expect(idsOf(view.editor)).toEqual(["b", "a"]);
  });

  it.each([
    ["the program changes", { source: programOf(go("a"), go("b"), go("c")) }],
    ["the program is frozen", { readOnly: true }],
    ["the file becomes unreadable", { source: "{" }],
  ])("ends without a move when %s", async (_name, change) => {
    const { view, release } = await dragOverSeam();
    await view.outside(change);
    expect(view.drag).toBeNull();
    const before = idsOf(view.editor);
    await release();
    await view.outside({});
    expect(idsOf(view.editor)).toEqual(before);
  });

  it("still starts if touching the grip completed a number in a field", async () => {
    const { view, release } = await dragOverSeam({ source: programOf(go("a"), go("b"), go("c")) });
    await release();
    await view.outside({});
    expect(idsOf(view.editor)).toEqual(["b", "a", "c"]);
  });

  it("ends when the editor goes away", async () => {
    const { view, release } = await dragOverSeam();
    await view.close();
    await release();
    await view.outside({});
    expect(idsOf(view.editor)).toEqual(["a", "b"]);
  });
});

describe("an edit that leaves the program as it is", () => {
  const number: ExprNode = { kind: "number", value: 6 };
  const yes: ExprNode = { kind: "boolean", value: true };
  /** One block of every kind; a new kind does not compile until it is listed here. */
  const EVERY_KIND: { readonly [K in BlockNode["kind"]]: Omit<Extract<BlockNode, { kind: K }>, "id" | "kind"> } = {
    repeat: { times: number, body: [] },
    if_else: { cond: yes, thenBody: [], elseBody: [] },
    while_do: { cond: yes, body: [] },
    set_var: { name: "x", value: number },
    change_var: { name: "x", delta: number },
    say: { text: { kind: "string", value: "Hallo" } },
    broadcast: { eventName: "los" },
    turtle_forward: { steps: number },
    turtle_backward: { steps: number },
    turtle_turn_right: { deg: number },
    turtle_turn_left: { deg: number },
    turtle_pen: { down: true },
    turtle_color: { color: "#0072b2" }, // written in another way than in the list of colours
    turtle_width: { width: number },
    turtle_fill: { color: "#123456", body: [] },
    grid_move: {},
    grid_turn_left: {},
    grid_turn_right: {},
    grid_pick_up: {},
    grid_put_down: {},
    grid_mark: {},
    grid_unmark: {},
  };
  const TYPED = [
    "6", "06", " 6 ", "6.0", "6,", "6,5", "6,999", "5,5", "−6", "-3", "0", "−0", "00", "0,4", "1", "360",
    "−90", "390", "99999999999999999999", "1" + "0".repeat(30),
  ];
  const VALUES: readonly ExprNode[] = [
    ...TYPED.map((typed): ExprNode => ({ kind: "number", value: parseNumberDe(typed)! })),
    yes,
    { kind: "boolean", value: false },
    { kind: "unary", op: "not", arg: yes },
    { kind: "sensor", sensor: "grid_on_goal" },
    { kind: "var", name: "x" },
    { kind: "string", value: "Hallo" },
    { kind: "string", value: "Hallo " },
    { kind: "string", value: "" },
  ];

  /** Starts with one step to undo and one to redo, so that losing either of them shows. */
  async function openWithSteps(block: BlockNode) {
    const view = await openWith(block, go("next"));
    await view.do((editor) => editor.applyAction("duplicate", "next"));
    await view.do((editor) => editor.applyAction("duplicate", "next"));
    await view.do((editor) => editor.travelHistory("undo", false));
    return view;
  }

  /** Either nothing happens at all, or it is a real change that can be taken back. */
  async function expectHonest(
    block: BlockNode,
    label: string,
    act: (editor: Editor) => void,
    expected?: "changed" | "unchanged",
  ): Promise<boolean> {
    const view = await openWithSteps(block);
    const before = { source: view.source, writes: view.writes };
    await view.do(act);
    await view.do((editor) => editor.endTyping());
    const isChanged =
      JSON.stringify(parseBlockProgram(view.source)) !== JSON.stringify(parseBlockProgram(before.source));
    if (expected !== undefined) expect(isChanged, label).toBe(expected === "changed");
    expect(view.writes - before.writes, `${label}: writes`).toBe(isChanged ? 1 : 0);
    expect(view.editor.canRedo, `${label}: redo`).toBe(!isChanged);
    if (isChanged) {
      await view.do((editor) => editor.travelHistory("undo", false));
      expect(view.source, `${label}: undo`).toBe(before.source);
    }
    // The step from the beginning is the next one, not an empty one
    expect(view.source).toBe(before.source);
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.source, `${label}: step before`).not.toBe(before.source);
    expect(view.editor.canUndo, label).toBe(false);
    return isChanged;
  }

  for (const [kind, fields] of Object.entries(EVERY_KIND)) {
    const block = { id: "a", kind, ...fields } as BlockNode;

    it(`${kind}: every value is a real change or nothing at all`, async () => {
      for (const part of describeBlock(block).parts) {
        const tried =
          part.type === "slot"
            ? [part.expr, ...VALUES].map((value) => [JSON.stringify(value), part.apply(value)] as const)
            : part.type === "choice"
              ? [part.value, ...part.options.map(({ value }) => value)].map(
                  (value) => [value, part.apply(value)] as const,
                )
              : [];
        for (const [index, [label, next]] of tried.entries()) {
          for (const isValue of [true, false]) {
            await expectHonest(
              block,
              `${kind} ${label}`,
              (editor) => editor.replaceBlock(next, isValue),
              index === 0 ? "unchanged" : undefined, // the value it already has
            );
          }
        }
      }
    });

    it(`${kind}: putting it back in its place is nothing, pausing is a step`, async () => {
      for (const index of [0, 1]) {
        const target = { kind: "place", point: { ...at(index), branch: "blocks" } } as const;
        await expectHonest(block, `place ${index}`, (e) => e.dropBlock("a", target), "unchanged");
      }
      await expectHonest(block, "up", (editor) => editor.applyAction("up", "a"), "unchanged");
      await expectHonest(block, "pause", (editor) => editor.applyAction("pause", "a"), "changed");
    });
  }

  it("counts pausing and going on as two steps, because both could be seen", async () => {
    const view = await openWith(go("a"));
    const before = view.source;
    await view.do((editor) => editor.applyAction("pause", "a"));
    const paused = view.source;
    await view.do((editor) => editor.applyAction("pause", "a"));
    expect(view.source).toBe(before);
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.source).toBe(paused);
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.source).toBe(before);
    expect(view.editor.canUndo).toBe(false);
  });

  it("includes loading the template that is already there", async () => {
    await expectHonest(
      go("a"),
      "template",
      // Same content, but new objects with their fields in another order
      (editor) => {
        const { schema, ...rest } = parseBlockProgram(serializeBlockProgram(editor.doc));
        editor.replaceProgram({ labelDe: "x", document: { ...rest, schema } });
      },
      "unchanged",
    );
  });

  it("keeps the layout of a file that was written elsewhere", async () => {
    const view = open(JSON.stringify(parseBlockProgram(programOf(loop("a", [])))));
    await view.outside({});
    const before = view.source;
    const [slot] = describeBlock(view.editor.doc.fibers[0]!.blocks[0]!).parts.filter(
      (part) => part.type === "slot",
    );
    await view.do((editor) => editor.replaceBlock(slot!.apply({ kind: "number", value: 2.5 }), true));
    expect(view.source).toBe(before);
    expect(view.writes).toBe(0);
  });

  it("enforces locked blocks and toolbox quotas/maxBlocks in editor actions (#152)", async () => {
    const lockedLoop: BlockNode = { ...loop("r", [go("inside")]), locked: true };
    // programOf adds a 2nd fiber with 1 block ("other"), so total initial blocks = 3
    const view = open(programOf(lockedLoop), {
      policy: {
        toolboxProfile: "turtle-basic",
        maxBlocks: 3,
        blockQuotas: { turtle_forward: 2 },
      },
    });
    await view.outside({});

    // Selecting the locked repeat disables destructive actions
    await view.do((editor) => editor.selectBlock("r"));
    expect(view.editor.canApplyAction("delete")).toBe(false);
    expect(view.editor.canApplyAction("pause")).toBe(false);
    expect(view.editor.canApplyAction("duplicate")).toBe(false);
    expect(view.editor.canApplyAction("wrap")).toBe(false);

    // Selecting the unlocked child allows delete/pause, while policy blocks inserting another block (maxBlocks: 2)
    await view.do((editor) => editor.selectBlock("inside"));
    expect(view.editor.canApplyAction("delete")).toBe(true);
    expect(view.editor.canApplyAction("pause")).toBe(true);
    const fwdItem = getPaletteItems("turtle").find((i) => i.block.kind === "turtle_forward")!;
    await view.do((editor) => editor.insertItem(fwdItem));
    expect(view.writes).toBe(0);
    expect(view.editor.notice).toContain("Höchstzahl");

    // Deleting the unlocked child inside the locked repeat succeeds and frees a slot
    await view.do((editor) => editor.applyAction("delete", "inside"));
    expect(view.writes).toBe(1);
    expect(view.editor.doc.fibers[0]!.blocks[0]!.kind).toBe("repeat");
    if (view.editor.doc.fibers[0]!.blocks[0]!.kind === "repeat") {
      expect(view.editor.doc.fibers[0]!.blocks[0]!.body).toHaveLength(0);
    }
    // Inserting into the open body of the locked repeat succeeds
    await view.do((editor) =>
      editor.selectInsertionPoint({
        fiberId: "main",
        containerBlockId: "r",
        branch: "body",
        index: 0,
      }),
    );
    await view.do((editor) => editor.insertItem(fwdItem));
    expect(view.writes).toBe(2);
    if (view.editor.doc.fibers[0]!.blocks[0]!.kind === "repeat") {
      expect(view.editor.doc.fibers[0]!.blocks[0]!.body).toHaveLength(1);
    }
  });

  it("commits GridWorld level edits via updateGridMap while preserving variants and undo history (#153)", async () => {
    const initialMap = parseGridWorldV1({
      schema: "oide.gridworld.v1",
      title: "Start",
      cols: 4,
      rows: 2,
      theme: "clean",
      cells: ["S..G", "...."],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
      variants: [
        {
          id: "v1",
          title: "Variante 1",
          hidden: false,
          cols: 4,
          rows: 2,
          cells: ["S.#G", "...."],
          actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
        },
      ],
    });
    const gridDoc: BlockProgramDocument = {
      schema: "oide.blocks.v1",
      mode: "grid",
      gridMap: initialMap,
      fibers: [{ id: "main", trigger: "on_start", blocks: [{ id: "m1", kind: "grid_move" }] }],
    };
    const view = open(serializeBlockProgram(gridDoc));
    await view.outside({});

    const editedPrimary = parseGridWorldV1({
      schema: "oide.gridworld.v1",
      title: "Bearbeitet",
      cols: 4,
      rows: 2,
      theme: "meadow",
      cells: ["S#.G", "...."],
      actors: [{ id: "bot", x: 0, y: 0, dir: "south", skin: "robot" }],
    });
    await view.do((editor) => editor.updateGridMap(editedPrimary));
    expect(view.writes).toBe(1);
    expect(view.editor.doc.gridMap?.theme).toBe("meadow");
    expect(view.editor.doc.gridMap?.variants).toHaveLength(1);
    expect(view.editor.canUndo).toBe(true);

    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.doc.gridMap?.theme).toBe("clean");
  });

  it("blocks template loading & replacement for locked blocks, active policy (prop or meta), exams, and server grid specs", async () => {
    const template = {
      labelDe: "Labyrinth",
      document: parseBlockProgram(programOf(go("tpl"))),
    };

    // 1. Document containing a locked block
    const lockedSource = programOf({ ...loop("r", [go("inside")]), locked: true });
    const lockedView = open(lockedSource);
    await lockedView.outside({});
    expect(lockedView.editor.canLoadTemplates).toBe(false);
    expect(lockedView.editor.templatesRestrictedByTask).toBe(true);
    await lockedView.do((editor) => editor.requestTemplate(template));
    expect(lockedView.editor.pendingTemplate).toBeNull();
    await lockedView.do((editor) => editor.replaceProgram(template));
    expect(lockedView.writes).toBe(0);
    expect(lockedView.source).toBe(lockedSource);
    expect(lockedView.editor.notice).toContain("keine anderen Vorlagen");

    // 2. Active policy via prop
    const policyView = open(programOf(go("a")), { policy: { toolboxProfile: "turtle-basic" } });
    await policyView.outside({});
    expect(policyView.editor.canLoadTemplates).toBe(false);
    expect(policyView.editor.templatesRestrictedByTask).toBe(true);
    await policyView.do((editor) => editor.replaceProgram(template));
    expect(policyView.writes).toBe(0);

    // 3. Active policy via doc.meta.blocksPolicy (standalone/serverless)
    const metaPolicyDoc: BlockProgramDocument = {
      ...parseBlockProgram(programOf(go("a"))),
      meta: { blocksPolicy: { toolboxProfile: "grid-sensors", maxBlocks: 10 } },
    };
    const metaView = open(serializeBlockProgram(metaPolicyDoc));
    await metaView.outside({});
    expect(metaView.editor.effectivePolicy).toEqual({
      toolboxProfile: "grid-sensors",
      maxBlocks: 10,
    });
    expect(metaView.editor.canLoadTemplates).toBe(false);
    await metaView.do((editor) => editor.requestTemplate(template));
    expect(metaView.editor.pendingTemplate).toBeNull();
    expect(metaView.writes).toBe(0);

    // 4. Exam mode
    const examView = open(programOf(go("a")), { inExam: true });
    await examView.outside({});
    expect(examView.editor.canLoadTemplates).toBe(false);
    await examView.do((editor) => editor.replaceProgram(template));
    expect(examView.writes).toBe(0);

    // 5. Server-graded GridWorld assignment
    const serverGridView = open(programOf(go("a")), { hasServerGridSpec: true });
    await serverGridView.outside({});
    expect(serverGridView.editor.canLoadTemplates).toBe(false);
    await serverGridView.do((editor) => editor.replaceProgram(template));
    expect(serverGridView.writes).toBe(0);
  });

  it("disables wrap action and refuses wrap mode when neither repeat nor if_else is allowed by policy", async () => {
    const view = open(programOf(go("a")), {
      policy: { allowedBlocks: ["turtle_forward", "turtle_turn_right"] },
    });
    await view.outside({});
    await view.do((editor) => editor.selectBlock("a"));
    expect(view.editor.canWrapRepeat).toBe(false);
    expect(view.editor.canWrapIfElse).toBe(false);
    expect(view.editor.canApplyAction("wrap")).toBe(false);

    // Invoking wrap action directly must not enter empty wrap mode
    await view.do((editor) => editor.applyAction("wrap", "a"));
    expect(view.editor.wrapIds).toEqual([]);
    expect(view.editor.notice).toContain("Umschließen");
  });
});
