import { h, render, type ComponentChild } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKS_SCHEMA_VERSION, type BlockProgramDocument, type ExprNode } from "./ast.js";
import { BlockTreeView } from "./BlockTreeView.js";
import { ExprBuilder, type ExprBuilderProps } from "./ExprBuilder.js";
import { ExprSlot } from "./ExprSlot.js";
import { VariableManager, type VariableManagerProps } from "./VariableManager.js";

let fakeActiveElement: FakeNode | null = null;

class FakeNode {
  readonly childNodes: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => {} };
  readonly listeners = new Map<string, (event: unknown) => void>();
  parentNode: FakeNode | null = null;
  value = "";
  disabled = false;
  private popoverOpen = false;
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
  contains(target: FakeNode | null): boolean {
    if (target === null) return false;
    let cur: FakeNode | null = target;
    while (cur !== null) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  insertBefore(node: FakeNode, before: FakeNode | null): FakeNode {
    node.parentNode?.removeChild(node);
    const index = before === null ? this.childNodes.length : this.childNodes.indexOf(before);
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: FakeNode): void {
    // Emulate browser behavior: removing a focused element drops focus out of the container.
    if (fakeActiveElement !== null && node.contains(fakeActiveElement)) {
      const lost = fakeActiveElement;
      fakeActiveElement = null;
      let cur: FakeNode | null = this;
      while (cur !== null) {
        cur.listeners.get("focusout")?.({ target: lost, relatedTarget: null });
        cur = cur.parentNode;
      }
    }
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
  querySelector(selector: string): FakeNode | null {
    if (selector === "[popover]") {
      return this.descendants.find((node) => node.attributes.has("popover")) ?? null;
    }
    if (selector === "[data-slot-trigger]") {
      return this.descendants.find((node) => node.attributes.has("data-slot-trigger")) ?? null;
    }
    return this.descendants.find((node) => node.attributes.get("data-active") === "true") ?? null;
  }
  togglePopover(force?: boolean): void {
    const nextOpen = force ?? !this.popoverOpen;
    const wasOpen = this.popoverOpen;
    this.popoverOpen = nextOpen;
    if (nextOpen && !wasOpen) {
      const auto = this.descendants.find((node) => node.attributes.has("autofocus"));
      if (auto !== undefined) {
        auto.focus();
      }
    }
  }
  focus(): void {
    fakeActiveElement = this;
  }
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
    fakeActiveElement = null;
    vi.stubGlobal("document", {
      createElementNS: (_ns: string, name: string) => new FakeNode(name),
      createTextNode: (data: string) => new FakeNode("#text", data),
      documentElement: { clientWidth: 1024 },
      get activeElement() {
        return fakeActiveElement;
      },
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

    it("hides Variable in OperandEditor when all variables are type-incompatible", async () => {
      const changes: ExprNode[] = [];
      const view = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "number", value: 1 }, right: { kind: "number", value: 2 } },
        expected: "number",
        mode: "turtle",
        variables: ["name", "fertig"],
        variableTypes: { name: "string", fertig: "boolean" },
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await view.rerender();

      const leftKindSelect = view.selects()[0]!;
      expect(leftKindSelect.text).not.toContain("Variable");
      // Even a programmatic switchKind("var") must never inject an incompatible variable
      await act(() => leftKindSelect.listeners.get("change")!({ currentTarget: { value: "var" } }));
      expect(changes).toEqual([]);
    });

    it("falls back to read-only 'custom' in OperandEditor when a nested operator group is disallowed", async () => {
      // (a + 1) < 5 under allowedOperators: ["<", ">"] (arithmetic disallowed)
      const cmpWithArith: ExprNode = {
        kind: "binary",
        op: "<",
        left: { kind: "binary", op: "+", left: { kind: "var", name: "a" }, right: { kind: "number", value: 1 } },
        right: { kind: "number", value: 5 },
      };
      const viewArith = mount(ExprBuilder, {
        expr: cmpWithArith,
        expected: "boolean",
        mode: "turtle",
        variables: ["a"],
        allowVariables: true,
        allowedOperators: ["<", ">"],
        onChange: () => {},
      });
      await viewArith.rerender();

      const leftSelect = viewArith.selects()[0]!;
      expect(leftSelect.value).toBe("custom");
      expect(leftSelect.text).toContain("Aktuell: a + 1");
      expect(
        viewArith.nodes().some(
          (n) => n.attributes.get("class") === "oide-blk-expr-ops" && n.childNodes.length === 0,
        ),
      ).toBe(false);

      // (not x) and y under allowedOperators: ["and"] (not disallowed)
      const logicWithNot: ExprNode = {
        kind: "binary",
        op: "and",
        left: { kind: "unary", op: "not", arg: { kind: "var", name: "x" } },
        right: { kind: "var", name: "y" },
      };
      const viewNot = mount(ExprBuilder, {
        expr: logicWithNot,
        expected: "boolean",
        mode: "grid",
        variables: ["x", "y"],
        allowVariables: true,
        allowedOperators: ["and"],
        onChange: () => {},
      });
      await viewNot.rerender();
      const notLeftSelect = viewNot.selects()[0]!;
      expect(notLeftSelect.value).toBe("custom");
      expect(notLeftSelect.text).toContain("Aktuell: nicht x");
      expect(viewNot.nodes().some((n) => n.attributes.get("class") === "oide-blk-operand--nested")).toBe(
        false,
      );
    });

    it("supports 2-level und/oder nesting and guards against wrapping incompatible variables", async () => {
      const changes: ExprNode[] = [];
      const nestedLogic: ExprNode = {
        kind: "binary",
        op: "or",
        left: {
          kind: "binary",
          op: "and",
          left: { kind: "var", name: "a" },
          right: { kind: "var", name: "b" },
        },
        right: { kind: "var", name: "c" },
      };
      const view = mount(ExprBuilder, {
        expr: nestedLogic,
        expected: "boolean",
        mode: "grid",
        variables: ["a", "b", "c"],
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await view.rerender();

      const leftKindSelect = view.selects()[0]!;
      expect(leftKindSelect.value).toBe("logic");
      expect(leftKindSelect.text).toContain("und / oder (Ebene 2)");

      // Inner nested logic card switches 'and' -> 'or' and caps children to leaves only
      const nestedCard = view
        .nodes()
        .find((n) => n.attributes.get("class") === "oide-blk-operand--nested")!;
      expect(nestedCard.text).not.toContain("Ebene 2");
      const innerOrBtn = nestedCard.descendants.find(
        (n) => n.localName === "button" && n.attributes.get("aria-label") === "Oder",
      )!;
      await act(() => innerOrBtn.listeners.get("click")!({}));
      expect(changes.at(-1)).toEqual({
        ...nestedLogic,
        left: { kind: "binary", op: "or", left: { kind: "var", name: "a" }, right: { kind: "var", name: "b" } },
      });

      // Switching to 'und / oder' on a numeric variable OR `y + 1` (untyped y) must NOT wrap it
      const logicGuardChanges: ExprNode[] = [];
      const numVarLogic = mount(ExprBuilder, {
        expr: { kind: "var", name: "laenge" },
        expected: "boolean",
        mode: "turtle",
        variables: ["laenge"],
        variableTypes: { laenge: "number" },
        allowVariables: true,
        onChange: (next) => logicGuardChanges.push(next),
      });
      await numVarLogic.rerender();
      const logicModeBtn = numVarLogic.buttons().find((b) => b.text === "und / oder")!;
      await act(() => logicModeBtn.listeners.get("click")!({}));
      expect(logicGuardChanges.at(-1)).toEqual({
        kind: "binary",
        op: "and",
        left: { kind: "boolean", value: true },
        right: { kind: "boolean", value: true },
      });

      const plusLogicChanges: ExprNode[] = [];
      const plusToLogic = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "var", name: "y" }, right: { kind: "number", value: 1 } },
        expected: "boolean",
        mode: "turtle",
        variables: ["y"],
        allowVariables: true,
        onChange: (next) => plusLogicChanges.push(next),
      });
      await plusToLogic.rerender();
      await act(() =>
        plusToLogic.buttons().find((b) => b.text === "und / oder")!.listeners.get("click")!({}),
      );
      expect(plusLogicChanges.at(-1)).toEqual({
        kind: "binary",
        op: "and",
        left: { kind: "boolean", value: true },
        right: { kind: "boolean", value: true },
      });

      // Switching a string operand in 'any' to 'Rechnung (Ebene 2)' must NOT wrap the string
      const arithGuardChanges: ExprNode[] = [];
      const strOperand = mount(ExprBuilder, {
        expr: { kind: "binary", op: "==", left: { kind: "string", value: "hi" }, right: { kind: "number", value: 0 } },
        expected: "any",
        mode: "turtle",
        variables: [],
        allowVariables: true,
        onChange: (next) => arithGuardChanges.push(next),
      });
      await strOperand.rerender();
      await act(() =>
        strOperand.selects()[0]!.listeners.get("change")!({ currentTarget: { value: "arith" } }),
      );
      expect(arithGuardChanges.at(-1)).toEqual({
        kind: "binary",
        op: "==",
        left: { kind: "binary", op: "+", left: { kind: "number", value: 0 }, right: { kind: "number", value: 1 } },
        right: { kind: "number", value: 0 },
      });
    });

    it("accepts Text + boolean sensor in concat without a spurious type error", async () => {
      const view = mount(ExprBuilder, {
        expr: {
          kind: "binary",
          op: "+",
          left: { kind: "string", value: "Ziel: " },
          right: { kind: "sensor", sensor: "grid_on_goal" },
        },
        expected: "string",
        mode: "grid",
        variables: [],
        allowVariables: true,
        onChange: () => {},
      });
      await view.rerender();
      expect(view.nodes().some((n) => n.attributes.get("role") === "status")).toBe(false);
    });

    it("edits 2-level string concatenation in 'string' and 'any' slots without falling back to 'arith'", async () => {
      // ("Punkte: " + punkte) + "!" in expected="string"
      const changes: ExprNode[] = [];
      const twoLevelConcat: ExprNode = {
        kind: "binary",
        op: "+",
        left: {
          kind: "binary",
          op: "+",
          left: { kind: "string", value: "Punkte: " },
          right: { kind: "var", name: "punkte" },
        },
        right: { kind: "string", value: "!" },
      };
      const sayView = mount(ExprBuilder, {
        expr: twoLevelConcat,
        expected: "string",
        mode: "turtle",
        variables: ["punkte", "text"],
        variableTypes: { punkte: "number", text: "string" },
        allowVariables: true,
        onChange: (next) => changes.push(next),
      });
      await sayView.rerender();

      // Inner Left classifies as 'concat', NOT 'arith' or 'custom'
      expect(sayView.selects()[0]!.value).toBe("concat");
      const nestedCard = sayView
        .nodes()
        .find((n) => n.attributes.get("class") === "oide-blk-operand--nested")!;
      const innerTextInput = nestedCard.descendants.find((n) => n.localName === "input")!;
      expect(innerTextInput.value).toBe("Punkte: ");
      await act(() =>
        innerTextInput.listeners.get("input")!({ currentTarget: { value: "Score: " } }),
      );
      expect(changes.at(-1)).toEqual({
        ...twoLevelConcat,
        left: { kind: "binary", op: "+", left: { kind: "string", value: "Score: " }, right: { kind: "var", name: "punkte" } },
      });

      // "P: " + punkte and text + 1 (variableTypes={text:"string"}) in expected="any"
      const anyLiteralConcat = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "string", value: "P: " }, right: { kind: "var", name: "punkte" } },
        expected: "any",
        mode: "turtle",
        variables: ["punkte", "text"],
        variableTypes: { punkte: "number", text: "string" },
        allowVariables: true,
        onChange: () => {},
      });
      await anyLiteralConcat.rerender();
      const concatModeBtn = anyLiteralConcat.buttons().find((b) => b.text === "Text + Wert")!;
      expect(concatModeBtn.attributes.get("aria-pressed")).toBe("true");
      expect(anyLiteralConcat.inputs().some((i) => i.value === "P: ")).toBe(true);

      const anyVarConcat = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "var", name: "text" }, right: { kind: "number", value: 1 } },
        expected: "any",
        mode: "turtle",
        variables: ["punkte", "text"],
        variableTypes: { punkte: "number", text: "string" },
        allowVariables: true,
        onChange: () => {},
      });
      await anyVarConcat.rerender();
      expect(
        anyVarConcat.buttons().find((b) => b.text === "Text + Wert")!.attributes.get("aria-pressed"),
      ).toBe("true");
      // String variable 'text' is editable and NOT locked as '(passt nicht)'
      expect(anyVarConcat.root.text).not.toContain("passt nicht");

      // "Hi" + x in expected="any" when '+' is disallowed (allowedOperators=["*"]) must NOT fall into arith
      const restrictedConcat = mount(ExprBuilder, {
        expr: { kind: "binary", op: "+", left: { kind: "string", value: "Hi" }, right: { kind: "var", name: "x" } },
        expected: "any",
        mode: "turtle",
        variables: ["x"],
        allowVariables: true,
        allowedOperators: ["*"],
        onChange: () => {},
      });
      await restrictedConcat.rerender();
      expect(
        restrictedConcat.buttons().find((b) => b.text === "Rechnung")!.attributes.get("aria-pressed"),
      ).toBe("false");
      // Even switching to 'Rechnung' shows the fallback '*' picker instead of forcing "Hi" into numeric operands
      await act(() =>
        restrictedConcat.buttons().find((b) => b.text === "Rechnung")!.listeners.get("click")!({}),
      );
      expect(restrictedConcat.selects()).toHaveLength(0);

      // Nested ("Hi" + x) == "Hi1" under allowedOperators=["==", "*"] classifies "Hi" + x as read-only 'custom'
      const nestedRestrictedConcat = mount(ExprBuilder, {
        expr: {
          kind: "binary",
          op: "==",
          left: { kind: "binary", op: "+", left: { kind: "string", value: "Hi" }, right: { kind: "var", name: "x" } },
          right: { kind: "string", value: "Hi1" },
        },
        expected: "any",
        mode: "turtle",
        variables: ["x"],
        allowVariables: true,
        allowedOperators: ["==", "*"],
        onChange: () => {},
      });
      await nestedRestrictedConcat.rerender();
      expect(nestedRestrictedConcat.selects()[0]!.value).toBe("custom");
      expect(nestedRestrictedConcat.selects()[0]!.text).toContain("Aktuell: Hi + x");
    });

    it("synchronizes activeMode and preserves popover focus when replacing depth >= 3 expressions", async () => {
      const deepArith: ExprNode = {
        kind: "binary",
        op: "+",
        left: {
          kind: "binary",
          op: "*",
          left: { kind: "binary", op: "+", left: { kind: "var", name: "a" }, right: { kind: "number", value: 1 } },
          right: { kind: "number", value: 2 },
        },
        right: { kind: "number", value: 3 },
      };

      // (a) expected="any" with variables=["a"] -> replaces with var "a" and selects mode "Variable"
      let beforeReplaceCalled = 0;
      function StatefulAnyDeep() {
        const [expr, setExpr] = useState<ExprNode>(deepArith);
        return h(ExprBuilder, {
          expr,
          expected: "any",
          mode: "turtle",
          variables: ["a"],
          allowVariables: true,
          onBeforeViewChange: () => {
            beforeReplaceCalled += 1;
          },
          onChange: setExpr,
        });
      }
      const anyDeepView = mount(StatefulAnyDeep, {});
      await anyDeepView.rerender();
      await act(() =>
        anyDeepView.buttons().find((b) => b.text === "Neuen Ausdruck erstellen")!.listeners.get("click")!({}),
      );
      expect(beforeReplaceCalled).toBe(1);
      expect(
        anyDeepView.buttons().find((b) => b.text === "Variable")!.attributes.get("aria-pressed"),
      ).toBe("true");

      // (b) expected="boolean" with allowedOperators=["and"] -> replaces with `and` and selects mode "und / oder"
      const deepBool: ExprNode = {
        kind: "binary",
        op: "and",
        left: {
          kind: "binary",
          op: "<",
          left: { kind: "binary", op: "+", left: { kind: "var", name: "a" }, right: { kind: "number", value: 1 } },
          right: { kind: "number", value: 10 },
        },
        right: { kind: "boolean", value: true },
      };
      function StatefulBoolDeep() {
        const [expr, setExpr] = useState<ExprNode>(deepBool);
        return h(ExprBuilder, {
          expr,
          expected: "boolean",
          mode: "turtle",
          variables: ["a"],
          allowVariables: true,
          allowedOperators: ["and"],
          onChange: setExpr,
        });
      }
      const boolDeepView = mount(StatefulBoolDeep, {});
      await boolDeepView.rerender();
      await act(() =>
        boolDeepView.buttons().find((b) => b.text === "Neuen Ausdruck erstellen")!.listeners.get("click")!({}),
      );
      expect(
        boolDeepView.buttons().find((b) => b.text === "und / oder")!.attributes.get("aria-pressed"),
      ).toBe("true");
      expect(boolDeepView.buttons().some((b) => b.attributes.get("aria-label") === "Und")).toBe(true);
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

    it("keeps set_var (expected='any') popover open across Zahl -> Text -> Rechnung -> Vergleich -> wahr -> nicht wahr and fires onLeft only on close", async () => {
      let currentExpr: ExprNode = { kind: "number", value: 20 };
      let leftCount = 0;

      function StatefulAnyHost({ initial }: { readonly initial: ExprNode }) {
        const [expr, setExpr] = useState<ExprNode>(initial);
        currentExpr = expr;
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Wert für x",
            expected: "any",
            expr,
            apply: (value) => ({ id: "s1", kind: "set_var", name: "x", value }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["x"],
          allowVariables: true,
          onChange: (next) => setExpr(next),
          onLeft: () => {
            leftCount += 1;
          },
        });
      }

      const view = mount(StatefulAnyHost, { initial: { kind: "number", value: 20 } });
      await view.rerender();
      const dialog = () => view.nodes().find((n) => n.attributes.get("role") === "dialog");

      // Open number popover -> switch to builder
      await act(() =>
        view.inputs()[0]!.listeners.get("click")!({ currentTarget: { select: () => {} } }),
      );
      expect(dialog()).toBeDefined();
      const toggle = view
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Variable, Text, Sensor oder Rechnung wählen")!;
      await act(() => toggle.listeners.get("click")!({}));
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);

      // 1. Zahl -> Text
      await act(() => view.buttons().find((b) => b.text === "Text")!.listeners.get("click")!({}));
      expect(currentExpr).toEqual({ kind: "string", value: "" });
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);

      // 2. Text -> Rechnung
      await act(() => view.buttons().find((b) => b.text === "Rechnung")!.listeners.get("click")!({}));
      expect(currentExpr.kind).toBe("binary");
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);

      // 3. Rechnung -> Vergleich
      await act(() => view.buttons().find((b) => b.text === "Vergleich")!.listeners.get("click")!({}));
      expect(currentExpr).toMatchObject({ kind: "binary", op: "==" });
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);

      // 4. Vergleich -> Wert -> Ja / Nein (wahr)
      await act(() => view.buttons().find((b) => b.text === "Wert")!.listeners.get("click")!({}));
      await act(() => view.buttons().find((b) => b.text === "Ja / Nein")!.listeners.get("click")!({}));
      expect(currentExpr).toEqual({ kind: "boolean", value: true });
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);

      // 5. wahr -> nicht wahr
      await act(() =>
        view.buttons().find((b) => b.text === "nicht (umkehren)")!.listeners.get("click")!({}),
      );
      expect(currentExpr).toEqual({ kind: "unary", op: "not", arg: { kind: "boolean", value: true } });
      expect(dialog()).toBeDefined();
      expect(leftCount).toBe(0);
      // Trigger renders hexagon shape for `not true`
      const shapeNode = view.nodes().find((n) => n.attributes.get("class") === "oide-blk-value");
      expect(shapeNode?.attributes.get("data-shape")).toBe("hexagon");

      // Closing via Fertig fires onLeft exactly once
      await act(() => view.buttons().find((b) => b.text === "Fertig")!.listeners.get("click")!({}));
      expect(dialog()).toBeUndefined();
      expect(leftCount).toBe(1);

      // Re-opening `not true` opens directly in AnySlot with `nicht (umkehren)` pressed
      const triggerBtn = view.buttons().find((b) => b.attributes.has("data-slot-trigger"))!;
      await act(() => triggerBtn.listeners.get("click")!({}));
      expect(dialog()).toBeDefined();
      const notToggle = view.buttons().find((b) => b.text === "nicht (umkehren)")!;
      expect(notToggle.attributes.get("aria-pressed")).toBe("true");
    });

    it("preserves popover focus across ConditionSlot, NumberSlot and AnySlot view toggles and handles Escape", async () => {
      // ConditionSlot: togglePopover focuses autofocus button; switching to builder and back must keep dialog open!
      const condView = mount(ExprSlot, {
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
        onChange: () => {},
      });
      await condView.rerender();
      const condDialog = () => condView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => condView.buttons()[0]!.listeners.get("click")!({}));
      expect(condDialog()).toBeDefined();
      // autofocus landed on a button inside .oide-blk-conditions
      expect(fakeActiveElement?.localName).toBe("button");

      // Switch to builder -> focus moves safely to [popover], dialog stays open
      await act(() =>
        condView.buttons().find((b) => b.text === "Vergleich / und / oder")!.listeners.get("click")!({}),
      );
      expect(condDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(condDialog());

      // Focus the back button (keyboard user) and switch back to Ja/Nein-Fragen -> dialog stays open
      const backBtn = condView.buttons().find((b) => b.text === "← Ja/Nein-Fragen")!;
      backBtn.focus();
      await act(() => backBtn.listeners.get("click")!({}));
      expect(condDialog()).toBeDefined();

      // Escape closes dialog and restores focus to trigger
      const slotSpan = condView.nodes().find((n) => n.attributes.get("class") === "oide-blk-slot")!;
      await act(() =>
        slotSpan.listeners.get("keydown")!({
          key: "Escape",
          preventDefault: () => {},
          stopPropagation: () => {},
        }),
      );
      expect(condDialog()).toBeUndefined();
      expect(fakeActiveElement?.attributes.has("data-slot-trigger")).toBe(true);

      // NumberSlot: keyboard focus on "← Zurück zur Zahl" keeps dialog open
      const numView = mount(ExprSlot, {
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
        variables: ["x"],
        allowVariables: true,
        onChange: () => {},
      });
      await numView.rerender();
      const numDialog = () => numView.nodes().find((n) => n.attributes.get("role") === "dialog");
      await act(() =>
        numView.inputs()[0]!.listeners.get("click")!({ currentTarget: { select: () => {} } }),
      );
      const numToggle = numView
        .buttons()
        .find((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen")!;
      numToggle.focus();
      await act(() => numToggle.listeners.get("click")!({}));
      expect(numDialog()).toBeDefined();
      const numBack = numView.buttons().find((b) => b.text === "← Zurück zur Zahl")!;
      numBack.focus();
      await act(() => numBack.listeners.get("click")!({}));
      expect(numDialog()).toBeDefined();
    });

    it("keeps popover open and focused when switching ExprBuilder modes or activating fallback operator buttons", async () => {
      // (1) Focus an operand <input> inside Rechnung, then switch mode Rechnung -> Variable
      function StatefulNumberHost() {
        const [expr, setExpr] = useState<ExprNode>({
          kind: "binary",
          op: "+",
          left: { kind: "var", name: "a" },
          right: { kind: "number", value: 1 },
        });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Schritte vorwärts",
            expected: "number",
            expr,
            apply: (steps) => ({ id: "f1", kind: "turtle_forward", steps }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["a", "b"],
          allowVariables: true,
          onChange: setExpr,
        });
      }
      const numView = mount(StatefulNumberHost, {});
      await numView.rerender();
      const numDialog = () => numView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => numView.buttons()[0]!.listeners.get("click")!({}));
      expect(numDialog()).toBeDefined();
      // Focus the right operand's numeric <input> (which unmounts when switching to Variable mode)
      const operandInput = numView.inputs()[0]!;
      operandInput.focus();
      expect(fakeActiveElement).toBe(operandInput);

      await act(() =>
        numView.buttons().find((b) => b.text === "Variable")!.listeners.get("click")!({}),
      );
      expect(numDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(numDialog());

      // (2) Focus a fallback <OperatorButtons> button ('<') in ConditionSlot, then activate it
      function StatefulCondHost() {
        const [expr, setExpr] = useState<ExprNode>({ kind: "boolean", value: true });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Bedingung",
            expected: "boolean",
            expr,
            apply: (cond) => ({ id: "if1", kind: "if_else", cond, thenBody: [], elseBody: [] }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["x"],
          allowVariables: true,
          onChange: setExpr,
        });
      }
      const condView = mount(StatefulCondHost, {});
      await condView.rerender();
      const condDialog = () => condView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => condView.buttons()[0]!.listeners.get("click")!({}));
      await act(() =>
        condView.buttons().find((b) => b.text === "Vergleich / und / oder")!.listeners.get("click")!({}),
      );
      const ltBtn = condView.buttons().find((b) => b.attributes.get("aria-label") === "Kleiner als (<)")!;
      ltBtn.focus();
      expect(fakeActiveElement).toBe(ltBtn);
      await act(() => ltBtn.listeners.get("click")!({}));
      expect(condDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(condDialog());
      expect(condView.selects().length).toBeGreaterThanOrEqual(2);

      // (3) AnySlot with draft !== null stays open when picking an expression of the same expr.kind
      function StatefulAnyDraftHost() {
        const [expr, setExpr] = useState<ExprNode>({ kind: "string", value: "Hi" });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Wert für x",
            expected: "any",
            expr,
            apply: (value) => ({ id: "v1", kind: "set_var", name: "x", value }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["x"],
          allowVariables: true,
          onChange: setExpr,
        });
      }
      const anyView = mount(StatefulAnyDraftHost, {});
      await anyView.rerender();
      const anyDialog = () => anyView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => anyView.inputs()[0]!.listeners.get("click")!({}));
      await act(() =>
        anyView.buttons().find((b) => b.text === "Stattdessen eine Zahl eingeben")!.listeners.get("click")!({}),
      );
      // Now draft === "" and the spinbutton is focused while expr.kind is still "string"
      const spin = anyView.inputs()[0]!;
      spin.focus();
      await act(() =>
        anyView
          .buttons()
          .find((b) => b.attributes.get("aria-label") === "Variable, Text, Sensor oder Rechnung wählen")!
          .listeners.get("click")!({}),
      );
      await act(() => anyView.buttons().find((b) => b.text === "Text")!.listeners.get("click")!({}));
      expect(anyDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(anyDialog());
    });

    it("fires onLeft exactly once after inline typing without opening popover in TextSlot and AnySlot", async () => {
      for (const expected of ["string", "any"] as const) {
        let leftCount = 0;
        let current: ExprNode = { kind: "string", value: "Hallo" };
        function Host() {
          const [expr, setExpr] = useState<ExprNode>(current);
          current = expr;
          return h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: expected === "string" ? "Ausgabetext" : "Wert für x",
              expected,
              expr,
              apply: (v) =>
                expected === "string"
                  ? { id: "s1", kind: "say", text: v }
                  : { id: "v1", kind: "set_var", name: "x", value: v },
            },
            mode: "turtle",
            readOnly: false,
            revision: 0,
            variables: ["x"],
            allowVariables: true,
            onChange: setExpr,
            onLeft: () => {
              leftCount += 1;
            },
          });
        }
        const view = mount(Host, {});
        await view.rerender();
        const slotSpan = view.nodes().find((n) => n.attributes.get("class") === "oide-blk-slot")!;
        const input = view.inputs()[0]!;

        // Tab in & out without typing -> onLeft does not fire
        input.focus();
        await act(() => slotSpan.listeners.get("focusout")!({ relatedTarget: null }));
        expect(leftCount).toBe(0);

        // Tab in, type directly (no click / no open popover), Tab out -> onLeft fires ONCE
        input.focus();
        await act(() => input.listeners.get("input")!({ currentTarget: { value: "Hallo Welt" } }));
        expect(current).toEqual({ kind: "string", value: "Hallo Welt" });
        expect(view.nodes().some((n) => n.attributes.get("role") === "dialog")).toBe(false);
        await act(() => slotSpan.listeners.get("focusout")!({ relatedTarget: null }));
        expect(leftCount).toBe(1);

        // Open popover, type, close via Fertig -> onLeft fires ONCE more (not twice)
        await act(() => input.listeners.get("click")!({}));
        await act(() => input.listeners.get("input")!({ currentTarget: { value: "Neu" } }));
        await act(() => view.buttons().find((b) => b.text === "Fertig")!.listeners.get("click")!({}));
        expect(leftCount).toBe(2);
      }
    });

    it("drops an unsaved min-clamped NumberSlot draft when switching to ExprBuilder so Fertig keeps 3 and picking a variable/sensor is not overwritten", async () => {
      function StatefulWidthHost() {
        const [expr, setExpr] = useState<ExprNode>({ kind: "number", value: 3 });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Stiftdicke",
            expected: "number",
            expr,
            number: { min: 1 },
            apply: (width) => ({ id: "w1", kind: "turtle_width", width }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["laenge"],
          allowVariables: true,
          onChange: setExpr,
        });
      }

      // (a) Type '0' (below min=1), switch to builder, click Fertig -> stays at 3 (not silently 1)
      const viewA = mount(StatefulWidthHost, {});
      await viewA.rerender();
      const inputA = viewA.inputs()[0]!;
      await act(() => inputA.listeners.get("click")!({ currentTarget: { select: () => {} } }));
      await act(() => inputA.listeners.get("input")!({ currentTarget: { value: "0" } }));
      await act(() =>
        viewA
          .buttons()
          .find((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen")!
          .listeners.get("click")!({}),
      );
      await act(() => viewA.buttons().find((b) => b.text === "Fertig")!.listeners.get("click")!({}));
      expect(viewA.inputs()[0]!.value).toBe("3");

      // (b) Type '0', switch to builder, pick variable 'laenge' -> stays 'laenge' (not overwritten by 1)
      const viewB = mount(StatefulWidthHost, {});
      await viewB.rerender();
      const inputB = viewB.inputs()[0]!;
      await act(() => inputB.listeners.get("click")!({ currentTarget: { select: () => {} } }));
      await act(() => inputB.listeners.get("input")!({ currentTarget: { value: "0" } }));
      await act(() =>
        viewB
          .buttons()
          .find((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen")!
          .listeners.get("click")!({}),
      );
      await act(() => viewB.buttons().find((b) => b.text === "laenge")!.listeners.get("click")!({}));
      expect(viewB.buttons()[0]!.attributes.get("aria-label")).toBe("Stiftdicke: laenge");

      // (c) Type '0', switch to builder, switch to Sensor, pick 'x-Position' -> stays 'x-Position'
      const viewC = mount(StatefulWidthHost, {});
      await viewC.rerender();
      const inputC = viewC.inputs()[0]!;
      await act(() => inputC.listeners.get("click")!({ currentTarget: { select: () => {} } }));
      await act(() => inputC.listeners.get("input")!({ currentTarget: { value: "0" } }));
      await act(() =>
        viewC
          .buttons()
          .find((b) => b.attributes.get("aria-label") === "Variable, Sensor oder Rechnung wählen")!
          .listeners.get("click")!({}),
      );
      await act(() => viewC.buttons().find((b) => b.text === "Sensor")!.listeners.get("click")!({}));
      await act(() =>
        viewC.buttons().find((b) => b.text === "x-Position")!.listeners.get("click")!({}),
      );
      expect(viewC.buttons()[0]!.attributes.get("aria-label")).toBe("Stiftdicke: x-Position");
    });

    it("keeps popover open when changing comparison op '==' -> '<' from a focused string operand or toggling 'nicht (umkehren)' when 'not' is disallowed", async () => {
      // (a) Level-1 comparison `==` with focused string operand -> click '<' keeps dialog open & focused
      function StatefulCmpHost() {
        const [expr, setExpr] = useState<ExprNode>({
          kind: "binary",
          op: "==",
          left: { kind: "string", value: "abc" },
          right: { kind: "string", value: "abc" },
        });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Bedingung",
            expected: "boolean",
            expr,
            apply: (cond) => ({ id: "if1", kind: "if_else", cond, thenBody: [], elseBody: [] }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["x"],
          allowVariables: true,
          onChange: setExpr,
        });
      }
      const cmpView = mount(StatefulCmpHost, {});
      await cmpView.rerender();
      const cmpDialog = () => cmpView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => cmpView.buttons()[0]!.listeners.get("click")!({}));
      await act(() =>
        cmpView.buttons().find((b) => b.text === "Ausdruck bearbeiten")!.listeners.get("click")!({}),
      );
      // Focus the left string operand <input> (which unmounts when op changes from '==' to '<')
      const strInput = cmpView.inputs()[0]!;
      strInput.focus();
      expect(fakeActiveElement).toBe(strInput);
      await act(() =>
        cmpView
          .buttons()
          .find((b) => b.attributes.get("aria-label") === "Kleiner als (<)")!
          .listeners.get("click")!({}),
      );
      expect(cmpDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(cmpDialog());

      // (b) Existing `not (x > 0)` under allowedOperators=['>'] -> activating focused `nicht (umkehren)` keeps dialog open
      function StatefulNotDisallowedHost() {
        const [expr, setExpr] = useState<ExprNode>({
          kind: "unary",
          op: "not",
          arg: { kind: "binary", op: ">", left: { kind: "var", name: "x" }, right: { kind: "number", value: 0 } },
        });
        return h(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Bedingung",
            expected: "boolean",
            expr,
            apply: (cond) => ({ id: "if2", kind: "if_else", cond, thenBody: [], elseBody: [] }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["x"],
          allowVariables: true,
          allowedOperators: [">"],
          onChange: setExpr,
        });
      }
      const notView = mount(StatefulNotDisallowedHost, {});
      await notView.rerender();
      const notDialog = () => notView.nodes().find((n) => n.attributes.get("role") === "dialog");

      await act(() => notView.buttons()[0]!.listeners.get("click")!({}));
      await act(() =>
        notView.buttons().find((b) => b.text === "Ausdruck bearbeiten")!.listeners.get("click")!({}),
      );
      const notBtn = notView.buttons().find((b) => b.text === "nicht (umkehren)")!;
      notBtn.focus();
      expect(fakeActiveElement).toBe(notBtn);
      await act(() => notBtn.listeners.get("click")!({}));
      expect(notDialog()).toBeDefined();
      expect(fakeActiveElement).toBe(notDialog());
      expect(notView.buttons().some((b) => b.text === "nicht (umkehren)")).toBe(false);
    });

    it("disables negating non-boolean values in both ConditionSlot and ExprBuilder, while allowing removal of existing outer 'not'", async () => {
      // (a) Non-boolean literal / numeric variable in expected="boolean": 'nicht' is disabled in both views
      for (const nonBool of [
        { kind: "number", value: 5 } as ExprNode,
        { kind: "var", name: "laenge" } as ExprNode,
      ]) {
        const view = mount(ExprSlot, {
          slot: {
            type: "slot",
            labelDe: "Bedingung",
            expected: "boolean",
            expr: nonBool,
            apply: (cond) => ({ id: "if1", kind: "if_else", cond, thenBody: [], elseBody: [] }),
          },
          mode: "turtle",
          readOnly: false,
          revision: 0,
          variables: ["laenge"],
          variableTypes: { laenge: "number" },
          allowVariables: true,
          onChange: () => {},
        });
        await view.rerender();
        await act(() => view.buttons()[0]!.listeners.get("click")!({}));
        expect(view.buttons().find((b) => b.text === "nicht")!.disabled).toBe(true);

        await act(() =>
          view.buttons().find((b) => b.text === "Vergleich / und / oder")!.listeners.get("click")!({}),
        );
        expect(view.buttons().find((b) => b.text === "nicht (umkehren)")!.disabled).toBe(true);
      }

      // (b) Existing `not(laenge)` (with laenge: "number") CAN be unwrapped in both ConditionSlot and ExprBuilder
      for (const useBuilder of [false, true]) {
        let current: ExprNode = { kind: "unary", op: "not", arg: { kind: "var", name: "laenge" } };
        function Host() {
          const [expr, setExpr] = useState<ExprNode>(current);
          current = expr;
          return h(ExprSlot, {
            slot: {
              type: "slot",
              labelDe: "Bedingung",
              expected: "boolean",
              expr,
              apply: (cond) => ({ id: "if2", kind: "if_else", cond, thenBody: [], elseBody: [] }),
            },
            mode: "turtle",
            readOnly: false,
            revision: 0,
            variables: ["laenge"],
            variableTypes: { laenge: "number" },
            allowVariables: true,
            onChange: setExpr,
          });
        }
        const view = mount(Host, {});
        await view.rerender();
        const dlg = () => view.nodes().find((n) => n.attributes.get("role") === "dialog");

        await act(() => view.buttons()[0]!.listeners.get("click")!({}));
        if (useBuilder) {
          await act(() =>
            view.buttons().find((b) => b.text === "Vergleich / und / oder")!.listeners.get("click")!({}),
          );
        }
        const btn = view
          .buttons()
          .find((b) => b.text === (useBuilder ? "nicht (umkehren)" : "nicht"))!;
        expect(btn.disabled).toBe(false);
        btn.focus();
        await act(() => btn.listeners.get("click")!({}));
        expect(current).toEqual({ kind: "var", name: "laenge" });
        expect(dlg()).toBeDefined();
        expect(fakeActiveElement).toBe(dlg());
      }
    });

    it("does not highlight any operator button as aria-pressed='true' in fallback pickers before an operator is chosen", async () => {
      // ConditionSlot: wahr -> Vergleich / und / oder -> fallback Vergleich picker has 0 pressed ops
      const condView = mount(ExprSlot, {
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
        onChange: () => {},
      });
      await condView.rerender();
      await act(() => condView.buttons()[0]!.listeners.get("click")!({}));
      await act(() =>
        condView.buttons().find((b) => b.text === "Vergleich / und / oder")!.listeners.get("click")!({}),
      );
      const cmpGroup = condView
        .nodes()
        .find((n) => n.attributes.get("aria-label") === "Vergleich wählen")!;
      const cmpButtons = cmpGroup.descendants.filter((n) => n.localName === "button");
      expect(cmpButtons.length).toBeGreaterThan(0);
      expect(cmpButtons.every((b) => b.attributes.get("aria-pressed") === "false")).toBe(true);

      // ExprBuilder fallback arith picker (e.g. number 5 under allowVariables=false, grid mode)
      const arithView = mount(ExprBuilder, {
        expr: { kind: "number", value: 5 },
        expected: "number",
        mode: "grid",
        variables: [],
        allowVariables: false,
        onChange: () => {},
      });
      await arithView.rerender();
      const arithGroup = arithView
        .nodes()
        .find((n) => n.attributes.get("aria-label") === "Rechenzeichen wählen")!;
      const arithButtons = arithGroup.descendants.filter((n) => n.localName === "button");
      expect(arithButtons.length).toBeGreaterThan(0);
      expect(arithButtons.every((b) => b.attributes.get("aria-pressed") === "false")).toBe(true);

      // ExprBuilder fallback logic picker (boolean true under allowedOperators=["and", "or"])
      const logicView = mount(ExprBuilder, {
        expr: { kind: "boolean", value: true },
        expected: "boolean",
        mode: "turtle",
        variables: [],
        allowVariables: false,
        allowedOperators: ["and", "or"],
        onChange: () => {},
      });
      await logicView.rerender();
      const logicGroup = logicView
        .nodes()
        .find((n) => n.attributes.get("aria-label") === "Verknüpfung wählen")!;
      const logicButtons = logicGroup.descendants.filter((n) => n.localName === "button");
      expect(logicButtons.length).toBe(2);
      expect(logicButtons.every((b) => b.attributes.get("aria-pressed") === "false")).toBe(true);
    });
  });
});
