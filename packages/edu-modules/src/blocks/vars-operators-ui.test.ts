import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKS_SCHEMA_VERSION, type BlockProgramDocument, type ExprNode } from "./ast.js";
import { BlockTreeView } from "./BlockTreeView.js";
import { ExprBuilder, type ExprBuilderProps } from "./ExprBuilder.js";
import { ExprSlot } from "./ExprSlot.js";
import { VariableManager, type VariableManagerProps } from "./VariableManager.js";

class FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => {} };
  readonly listeners = new Map<string, (event: unknown) => void>();
  parentNode: FakeNode | null = null;
  value = "";
  disabled = false;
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
    this.listeners.set(type.toLowerCase(), listener.bind(this));
  }
  removeEventListener(): void {}
  querySelector(): FakeNode | null {
    return this.descendants.find((node) => node.attributes.get("data-active") === "true") ?? null;
  }
  togglePopover(): void {}
  focus(): void {}
  getBoundingClientRect() {
    return { left: 100, right: 170, top: 100, bottom: 148, width: 70, height: 48 };
  }
  get descendants(): readonly FakeNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.descendants]);
  }
  get text(): string {
    return this.localName === "#text"
      ? this.data
      : this.childNodes.map((child) => child.text).join("");
  }
}

function mount<P extends object>(
  Component: (props: P) => ComponentChild,
  initialProps: P,
) {
  const root = new FakeNode("root");
  let props = initialProps;
  const rerender = (next: Partial<P> = {}) => {
    props = { ...props, ...next };
    return act(() => {
      render(h(Component, props) as ComponentChild, root as unknown as Element);
    });
  };
  return {
    root,
    rerender,
    nodes: () => root.descendants,
    buttons: () => root.descendants.filter((n) => n.localName === "button"),
    inputs: () => root.descendants.filter((n) => n.localName === "input"),
    selects: () => root.descendants.filter((n) => n.localName === "select"),
  };
}

describe("VariableManager & ExprBuilder UI (#168)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElementNS: (_ns: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
      documentElement: { clientWidth: 1024 },
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", {
      innerHeight: 768,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("VariableManager", () => {
    it("creates, lists counts, renames in-DOM without window.prompt, and inserts blocks", async () => {
      const created: string[] = [];
      const renamed: [string, string][] = [];
      const inserted: [string, string][] = [];
      const removed: string[] = [];

      const props: VariableManagerProps = {
        variables: ["laenge", "unbenutzt"],
        referenceCounts: { laenge: 3 },
        onCreateVariable: (raw) => {
          if (raw.trim().length === 0) return "Bitte gib einen Variablennamen ein.";
          created.push(raw.trim());
          return null;
        },
        onRenameVariable: (oldName, nextName) => {
          if (nextName.trim() === "unbenutzt") return "Eine Variable mit dem Namen „unbenutzt“ gibt es bereits.";
          renamed.push([oldName, nextName.trim()]);
          return null;
        },
        onRemoveUnusedVariable: (name) => removed.push(name),
        onInsertSetVar: (name) => inserted.push(["set_var", name]),
        onInsertChangeVar: (name) => inserted.push(["change_var", name]),
      };
      const view = mount(VariableManager, props);
      await view.rerender();

      expect(view.root.text).toContain("3 Verwendungen");
      expect(view.root.text).toContain("0 Verwendungen");

      // Empty create shows inline German error
      const form = view.nodes().find((n) => n.localName === "form")!;
      await act(() => form.listeners.get("submit")!({ preventDefault: () => {} }));
      expect(view.root.text).toContain("Bitte gib einen Variablennamen ein.");

      // Valid create succeeds
      const createInput = view.inputs()[0]!;
      await act(() =>
        createInput.listeners.get("input")!({ currentTarget: { value: "punkte" } }),
      );
      await act(() => form.listeners.get("submit")!({ preventDefault: () => {} }));
      expect(created).toEqual(["punkte"]);

      // Insert Setze / Ändere & remove unused
      const setBtn = view
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Block „Setze laenge auf …“ einfügen")!;
      await act(() => setBtn.listeners.get("click")!({}));
      const changeBtn = view
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Block „Ändere laenge um …“ einfügen")!;
      await act(() => changeBtn.listeners.get("click")!({}));
      expect(inserted).toEqual([
        ["set_var", "laenge"],
        ["change_var", "laenge"],
      ]);

      const removeBtn = view
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Unbenutzte Variable „unbenutzt“ entfernen")!;
      await act(() => removeBtn.listeners.get("click")!({}));
      expect(removed).toEqual(["unbenutzt"]);

      // Inline rename: duplicate shows error, valid succeeds
      const renameBtn = view
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Variable „laenge“ umbenennen")!;
      await act(() => renameBtn.listeners.get("click")!({}));
      const renameForm = view.nodes().find((n) => n.attributes.get("class") === "oide-blk-var-rename")!;
      const renameInput = renameForm.descendants.find((n) => n.localName === "input")!;
      await act(() =>
        renameInput.listeners.get("input")!({ currentTarget: { value: "unbenutzt" } }),
      );
      await act(() => renameForm.listeners.get("submit")!({ preventDefault: () => {} }));
      expect(view.root.text).toContain("gibt es bereits");

      await act(() =>
        renameInput.listeners.get("input")!({ currentTarget: { value: "seite" } }),
      );
      await act(() => renameForm.listeners.get("submit")!({ preventDefault: () => {} }));
      expect(renamed).toEqual([["laenge", "seite"]]);
    });

    it("respects allowVariables=false while keeping existing program variables readable", async () => {
      const baseProps: VariableManagerProps = {
        variables: [],
        referenceCounts: {},
        allowVariables: false,
        onCreateVariable: () => null,
        onRenameVariable: () => null,
      };
      const emptyView = mount(VariableManager, baseProps);
      await emptyView.rerender();
      expect(emptyView.nodes()).toHaveLength(0);

      const existingView = mount(VariableManager, {
        ...baseProps,
        variables: ["laenge"],
        referenceCounts: { laenge: 2 },
      });
      await existingView.rerender();
      expect(existingView.root.text).toContain("laenge");
      expect(existingView.root.text).toContain("2 Verwendungen");
      expect(existingView.inputs()).toHaveLength(0);
      expect(existingView.buttons()).toHaveLength(0);
    });
  });

  describe("ExprBuilder", () => {
    it("edits 2-level arithmetic expressions and caps level-2 operands to leaves only", async () => {
      const changes: ExprNode[] = [];
      const twoLevel: ExprNode = {
        kind: "binary",
        op: "*",
        left: {
          kind: "binary",
          op: "+",
          left: { kind: "var", name: "a" },
          right: { kind: "number", value: 1 },
        },
        right: { kind: "number", value: 2 },
      };
      const props: ExprBuilderProps = {
        expr: twoLevel,
        expected: "number",
        mode: "turtle",
        variables: ["a", "b"],
        allowVariables: true,
        onChange: (next) => changes.push(next),
      };
      const view = mount(ExprBuilder, props);
      await view.rerender();

      // Level-1 operand selector offers "Rechnung (Ebene 2)"
      const selects = view.selects();
      const leftKindSelect = selects[0]!;
      expect(leftKindSelect.text).toContain("Rechnung (Ebene 2)");

      // Nested level-2 operand selectors MUST NOT offer a 3rd nesting level
      const nested = view.nodes().find((n) => n.attributes.get("class") === "oide-blk-operand--nested")!;
      const nestedSelects = nested.descendants.filter((n) => n.localName === "select");
      expect(nestedSelects.length).toBeGreaterThanOrEqual(2);
      for (const sel of nestedSelects) {
        expect(sel.text).not.toContain("Rechnung (Ebene 2)");
      }

      // Changing root operator updates expression cleanly
      const divBtn = view.buttons().find((b) => b.attributes.get("aria-label") === "Geteilt durch (÷)")!;
      await act(() => divBtn.listeners.get("click")!({}));
      expect(changes.at(-1)).toEqual({ ...twoLevel, op: "/" });
    });

    it("edits 2-level boolean expressions ((x > 0) and (y < 10)) and caps nesting at level 2", async () => {
      const changes: ExprNode[] = [];
      const logicExpr: ExprNode = {
        kind: "binary",
        op: "and",
        left: {
          kind: "binary",
          op: ">",
          left: { kind: "var", name: "x" },
          right: { kind: "number", value: 0 },
        },
        right: {
          kind: "binary",
          op: "<",
          left: { kind: "var", name: "y" },
          right: { kind: "number", value: 10 },
        },
      };
      const view = mount(ExprBuilder, {
        expr: logicExpr,
        expected: "boolean",
        mode: "grid",
        variables: ["x", "y"],
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await view.rerender();

      const orBtn = view.buttons().find((b) => b.attributes.get("aria-label") === "Oder")!;
      await act(() => orBtn.listeners.get("click")!({}));
      expect(changes.at(-1)).toEqual({ ...logicExpr, op: "or" });

      // Inner comparison operands have no 3rd-level Rechnung/Vergleich
      const nestedCards = view
        .nodes()
        .filter((n) => n.attributes.get("class") === "oide-blk-operand--nested");
      expect(nestedCards).toHaveLength(2);
      for (const card of nestedCards) {
        expect(card.text).not.toContain("Ebene 2");
      }
    });

    it("preserves >= 3-level ASTs read-only until explicitly replaced", async () => {
      const changes: ExprNode[] = [];
      const deep: ExprNode = {
        kind: "binary",
        op: "+",
        left: {
          kind: "binary",
          op: "*",
          left: {
            kind: "binary",
            op: "+",
            left: { kind: "var", name: "a" },
            right: { kind: "number", value: 1 },
          },
          right: { kind: "number", value: 2 },
        },
        right: { kind: "number", value: 3 },
      };
      const view = mount(ExprBuilder, {
        expr: deep,
        expected: "number",
        mode: "turtle",
        variables: ["a"],
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await view.rerender();

      expect(changes).toEqual([]);
      expect(view.root.text).toContain("3 Ebenen tief verschachtelt");
      const replaceBtn = view.buttons().find((b) => b.text === "Neuen Ausdruck erstellen")!;
      await act(() => replaceBtn.listeners.get("click")!({}));
      expect(changes).toHaveLength(1);
    });

    it("respects allowVariables=false and allowedOperators policy filters", async () => {
      const restricted = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "number", value: 1 }, right: { kind: "number", value: 2 } },
        expected: "number",
        mode: "grid",
        variables: ["a"],
        allowVariables: false,
        allowedOperators: ["+", "-"],
        onChange: () => {},
      });
      await restricted.rerender();
      const labels = restricted.buttons().map((b) => b.text);
      expect(labels).not.toContain("Variable");
      expect(labels).toEqual(["+", "−"]);

      // Empty operator list hides all operator groups cleanly
      const emptyOps = mount(ExprBuilder, {
        expr: { kind: "number", value: 5 },
        expected: "number",
        mode: "grid",
        variables: [],
        allowVariables: false,
        allowedOperators: [],
        onChange: () => {},
      });
      await emptyOps.rerender();
      expect(emptyOps.nodes()).toHaveLength(0);
    });

    it("blocks incompatible variable types in number slots and shows German hints", async () => {
      const view = mount(ExprBuilder, {
        expr: { kind: "number", value: 5 },
        expected: "number",
        mode: "turtle",
        variables: ["laenge", "name", "fertig"],
        variableTypes: { laenge: "number", name: "string", fertig: "boolean" },
        allowVariables: true,
        onChange: () => {},
      });
      await view.rerender();

      const varBtn = (name: string) => view.buttons().find((b) => b.text === name)!;
      expect(varBtn("laenge").disabled).toBe(false);
      expect(varBtn("name").disabled).toBe(true);
      expect(varBtn("fertig").disabled).toBe(true);
      expect(view.root.text).toContain("gesperrt");
    });
  });

  describe("BlockTreeView variable selector & allowVariables policy", () => {
    const doc: BlockProgramDocument = {
      schema: BLOCKS_SCHEMA_VERSION,
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "s1", kind: "set_var", name: "laenge", value: { kind: "number", value: 10 } },
          ],
        },
      ],
    };

    it("offers a variable selector on set_var when multiple variables exist and allowVariables=true", async () => {
      const enabled = mount(BlockTreeView, {
        doc,
        variables: ["laenge", "punkte"],
        allowVariables: true,
        onUpdateBlock: () => {},
      });
      await enabled.rerender();
      expect(
        enabled.selects().some((s) => s.attributes.get("aria-label") === "Variable wählen"),
      ).toBe(true);

      const disabled = mount(BlockTreeView, {
        doc,
        variables: ["laenge", "punkte"],
        allowVariables: false,
        onUpdateBlock: () => {},
      });
      await disabled.rerender();
      expect(
        disabled.selects().some((s) => s.attributes.get("aria-label") === "Variable wählen"),
      ).toBe(false);
      expect(disabled.root.text).toContain("laenge");
    });
  });

  describe("ExprSlot Popover integration (#168)", () => {
    it("opens NumberSlot popover with 'Rechnen / x' toggle and hides it when policy forbids all extras", async () => {
      const changes: ExprNode[] = [];
      const openable = mount(ExprSlot, {
        slot: {
          type: "slot",
          labelDe: "Schritte vorwärts",
          expected: "number",
          expr: { kind: "number", value: 60 },
          apply: (steps) => ({ id: "f1", kind: "turtle_forward", steps }),
        },
        mode: "turtle",
        readOnly: false,
        revision: 0,
        variables: ["laenge"],
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await openable.rerender();
      const input = openable.inputs()[0]!;
      await act(() => input.listeners.get("click")!({ currentTarget: { select: () => {} } }));

      const toggleBtn = openable
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen")!;
      expect(toggleBtn).toBeDefined();
      await act(() => toggleBtn.listeners.get("click")!({}));

      // Pick variable 'laenge' from builder
      const varBtn = openable.buttons().find((b) => b.text === "laenge")!;
      await act(() => varBtn.listeners.get("click")!({}));
      expect(changes).toEqual([{ kind: "var", name: "laenge" }]);

      // Policy blocking vars and operators in grid mode (no numeric sensors) hides the toggle button
      const locked = mount(ExprSlot, {
        slot: {
          type: "slot",
          labelDe: "Wiederholungen",
          expected: "number",
          expr: { kind: "number", value: 4 },
          apply: (times) => ({ id: "r1", kind: "repeat", times, body: [] }),
        },
        mode: "grid",
        readOnly: false,
        revision: 0,
        variables: ["laenge"],
        allowVariables: false,
        allowedOperators: [],
        onChange: () => {},
      });
      await locked.rerender();
      await act(() =>
        locked.inputs()[0]!.listeners.get("click")!({ currentTarget: { select: () => {} } }),
      );
      expect(
        locked
          .buttons()
          .some((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen"),
      ).toBe(false);
    });

    it("opens ConditionSlot comparison/logic builder and respects allowedOperators for 'not'", async () => {
      const changes: ExprNode[] = [];
      const view = mount(ExprSlot, {
        slot: {
          type: "slot",
          labelDe: "Bedingung",
          expected: "boolean",
          expr: { kind: "boolean", value: true },
          apply: (cond) => ({ id: "if1", kind: "if_else", cond, thenBody: [], elseBody: [] }),
        },
        mode: "turtle",
        readOnly: false,
        revision: 0,
        variables: ["x"],
        allowVariables: true,
        allowedOperators: ["<", ">", "and"],
        onChange: (next) => changes.push(next),
      });
      await view.rerender();
      await act(() => view.buttons()[0]!.listeners.get("click")!({}));

      // 'nicht' is disabled because 'not' is not in allowedOperators
      const notBtn = view.buttons().find((b) => b.text === "nicht")!;
      expect(notBtn.disabled).toBe(true);

      // Switch to Vergleich / und / oder and choose '<'
      const builderBtn = view.buttons().find((b) => b.text === "Vergleich / und / oder")!;
      await act(() => builderBtn.listeners.get("click")!({}));
      const ltBtn = view.buttons().find((b) => b.attributes.get("aria-label") === "Kleiner als (<)")!;
      await act(() => ltBtn.listeners.get("click")!({}));
      expect(changes.at(-1)).toEqual({
        kind: "binary",
        op: "<",
        left: { kind: "var", name: "x" },
        right: { kind: "number", value: 0 },
      });
    });
  });
});
