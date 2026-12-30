import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PROCEDURES,
  parseBlockProgram,
  serializeBlockProgram,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
} from "./ast.js";
import { describeBlock, parseNumberDe } from "./block-registry.js";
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

function open(source: string) {
  const root = { childNodes: [], firstChild: null };
  let props = { source, readOnly: false };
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
    call_procedure: { procedureId: "proc-1", args: {} },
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
});

describe("custom procedures in useBlockEditor", () => {
  it("creates, edits, calls, deletes, and undoes custom procedures cleanly", async () => {
    const view = await openWith(go("a"));
    let createdId = "";
    await view.do((editor) => {
      const created = editor.createProcedure("Vieleck", [
        { id: "p-1", name: "seiten", type: "number" },
      ]);
      createdId = created!.id;
    });
    expect(view.editor.doc.schema).toBe("oide.blocks.v2");
    expect(view.editor.doc.procedures).toHaveLength(1);
    expect(view.editor.insertionPoint).toEqual({
      fiberId: createdId,
      branch: "blocks",
      index: 0,
    });

    // Insert a block into the new procedure body and a call into main
    await view.do((editor) =>
      editor.insertItem({ labelDe: "Gehe", category: "motion", block: go("body-step") }),
    );
    expect(view.editor.doc.procedures![0]!.body).toHaveLength(1);

    await view.do((editor) =>
      editor.selectInsertionPoint({ fiberId: "main", branch: "blocks", index: 1 }),
    );
    const procItem = {
      labelDe: "Vieleck (seiten)",
      category: "procedures" as const,
      procedureId: createdId,
      block: {
        id: "call-1",
        kind: "call_procedure" as const,
        procedureId: createdId,
        args: { "p-1": { kind: "number" as const, value: 6 } },
      },
    };
    await view.do((editor) => editor.insertItem(procItem));
    expect(view.editor.recentItems.some((item) => item.procedureId === createdId)).toBe(true);

    // Renaming updates recentItems label and keeps call_procedure linked by stable id
    await view.do((editor) =>
      editor.editProcedure(createdId, {
        name: "Polygon",
        params: [
          { id: "p-1", name: "ecken", type: "number" },
          { id: "p-2", name: "groesse", type: "number" },
        ],
      }),
    );
    expect(view.editor.doc.procedures![0]!.name).toBe("Polygon");
    expect(view.editor.recentItems.find((i) => i.procedureId === createdId)?.labelDe).toBe(
      "Polygon (ecken, groesse)",
    );

    // Deleting removes procedure, calls, and recent item; focus returns to the active seam; undo restores everything
    focused = [];
    await view.do((editor) => editor.deleteProcedure(createdId));
    expect(view.editor.doc.procedures).toBeUndefined();
    expect(view.editor.doc.fibers[0]!.blocks).toHaveLength(1);
    expect(view.editor.recentItems.some((i) => i.procedureId === createdId)).toBe(false);
    expect(focused.at(-1)).toBe(".oide-blk-seam[data-active=true] button");

    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.doc.procedures).toHaveLength(1);
    expect(view.editor.doc.procedures![0]!.name).toBe("Polygon");
    expect(view.editor.doc.fibers[0]!.blocks).toHaveLength(2);
  });

  it("asks before replacing a program that contains only an empty procedure definition", async () => {
    const emptyDoc: BlockProgramDocument = {
      schema: "oide.blocks.v1",
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };
    const view = open(serializeBlockProgram(emptyDoc));
    await view.outside({});
    await view.do((editor) => {
      editor.createProcedure("Haus", []);
    });
    expect(view.editor.doc.procedures).toHaveLength(1);
    expect(view.editor.doc.fibers[0]!.blocks).toEqual([]);

    await view.do((editor) =>
      editor.requestTemplate({ labelDe: "Vorlage", document: emptyDoc }),
    );
    expect(view.editor.pendingTemplate?.labelDe).toBe("Vorlage");
    expect(view.editor.doc.procedures).toHaveLength(1);
  });

  it("keeps two argument edits on one call_procedure as two undo steps after endTyping, and lets Ctrl+Z pass through text slot inputs", async () => {
    const docWithCall: BlockProgramDocument = {
      schema: "oide.blocks.v2",
      mode: "turtle",
      procedures: [
        {
          id: "proc-msg",
          name: "Gruss",
          params: [
            { id: "p-a", name: "eins", type: "string" },
            { id: "p-b", name: "zwei", type: "string" },
          ],
          body: [],
        },
      ],
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "call-1",
              kind: "call_procedure",
              procedureId: "proc-msg",
              args: {
                "p-a": { kind: "string", value: "A" },
                "p-b": { kind: "string", value: "B" },
              },
            },
          ],
        },
      ],
    };
    const view = open(serializeBlockProgram(docWithCall));
    await view.outside({});

    const withArgs = (a: string, b: string): BlockNode => ({
      id: "call-1",
      kind: "call_procedure",
      procedureId: "proc-msg",
      args: {
        "p-a": { kind: "string", value: a },
        "p-b": { kind: "string", value: b },
      },
    });
    await view.do((editor) => editor.replaceBlock(withArgs("Hallo", "B"), true));
    await view.do((editor) => editor.endTyping());
    await view.do((editor) => editor.replaceBlock(withArgs("Hallo", "Welt"), true));
    await view.do((editor) => editor.endTyping());

    // First undo reverts only the second argument edit ("Welt" -> "B")
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.doc.fibers[0]!.blocks[0]).toEqual(withArgs("Hallo", "B"));
    // Second undo reverts the first argument edit ("Hallo" -> "A")
    await view.do((editor) => editor.travelHistory("undo", false));
    expect(view.editor.doc.fibers[0]!.blocks[0]).toEqual(withArgs("A", "B"));

    // Ctrl+Z inside a text slot input (even with data-slot-trigger, no role="spinbutton") must NOT trigger block undo!
    await view.do((editor) => editor.replaceBlock(withArgs("Neu", "B"), true));
    await view.do((editor) => editor.endTyping());
    const savedBeforeCtrlZ = view.source;
    const prevContains = pane.contains;
    pane.contains = () => true;
    try {
      const textInputTarget = {
        matches: (selector: string) => selector.includes('input:not([role="spinbutton"])'),
        closest: () => null,
      };
      const textUndo = Object.assign(new Event("keydown", { cancelable: true }), {
        key: "z",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
      });
      Object.defineProperty(textUndo, "target", { value: textInputTarget });
      await act(() => {
        document.dispatchEvent(textUndo);
      });
      expect(textUndo.defaultPrevented).toBe(false);
      expect(view.source).toBe(savedBeforeCtrlZ);

      // Spinbutton (number slot) STILL triggers block undo on Ctrl+Z
      const spinTarget = {
        matches: () => false,
        closest: () => null,
      };
      const spinUndo = Object.assign(new Event("keydown", { cancelable: true }), {
        key: "z",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
      });
      Object.defineProperty(spinUndo, "target", { value: spinTarget });
      await act(() => {
        document.dispatchEvent(spinUndo);
      });
      expect(spinUndo.defaultPrevented).toBe(true);
      expect(view.source).not.toBe(savedBeforeCtrlZ);
    } finally {
      pane.contains = prevContains;
    }
  });

  it("shows a visible German notice when trying to create more than MAX_PROCEDURES procedures", async () => {
    const fullDoc: BlockProgramDocument = {
      schema: "oide.blocks.v2",
      mode: "turtle",
      procedures: Array.from({ length: MAX_PROCEDURES }, (_, index) => ({
        id: `proc-${index + 1}`,
        name: `Block${index + 1}`,
        params: [],
        body: [],
      })),
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    };
    const view = open(serializeBlockProgram(fullDoc));
    await view.outside({});

    let created: unknown = "unset";
    await view.do((editor) => {
      created = editor.createProcedure("ZuViel", []);
    });

    expect(created).toBeNull();
    expect(view.editor.doc.procedures).toHaveLength(MAX_PROCEDURES);
    expect(view.editor.notice).toContain(String(MAX_PROCEDURES));
    expect(view.editor.notice).toContain("Bausteine");
    expect(view.editor.announcement).toContain(String(MAX_PROCEDURES));
  });

  it("skips disabled palette create buttons on keyboard open and cancels pending tree focus after dialog open", async () => {
    const fullDoc: BlockProgramDocument = {
      schema: "oide.blocks.v2",
      mode: "turtle",
      procedures: Array.from({ length: MAX_PROCEDURES }, (_, index) => ({
        id: `proc-${index + 1}`,
        name: `Block${index + 1}`,
        params: [],
        body: [],
      })),
      fibers: [{ id: "main", trigger: "on_start", blocks: [go("a")] }],
    };
    const view = open(serializeBlockProgram(fullDoc));
    await view.outside({});

    // Opening palette via '+' on the insertion mark must target `:not(:disabled)` buttons
    focused = [];
    await view.do((editor) =>
      editor.handleInsertionKeyDown(
        { fiberId: "main", branch: "blocks", index: 0 },
        {
          key: "+",
          preventDefault: () => {},
        } as KeyboardEvent,
      ),
    );
    expect(focused.at(-1)).toBe(".oide-blk-palette .oide-blocks-palette-btn:not(:disabled)");

    // Cancelling return focus (e.g. opening & cancelling procedure dialog) prevents a later
    // pointer/touch insert from yanking focus back to the block tree.
    focused = [];
    await view.do((editor) => {
      editor.cancelPaletteReturnFocus();
    });
    await view.do((editor) =>
      editor.insertItem({ labelDe: "Gehe", category: "motion", block: go("inserted") }),
    );
    expect(focused.some((selector) => selector.includes(".oide-blk-name"))).toBe(false);
  });
});
