import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeBlockProgram, type BlockNode, type BlockProgramDocument } from "./ast.js";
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
  const now = {} as { editor: Editor; drag: Drag };
  const View = () => {
    now.editor = useBlockEditor({
      ...props,
      onChange: (next) => {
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
