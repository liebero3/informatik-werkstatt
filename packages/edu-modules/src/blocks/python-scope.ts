import type { BlockFiber, BlockNode, BlockProgramDocument, ExprNode } from "./ast.js";

/**
 * Static facts about a block program that decide how its Python code has to look: names, value
 * types and variables that need a start value. Pure functions, zero DOM, zero `node:*`.
 */

/** `mixed`: the variable or expression can be text as well as a number or truth value. */
export type PythonValueType = "int" | "float" | "text" | "bool" | "mixed";

export interface PythonScope {
  readonly nameOf: (variable: string) => string;
  readonly functionNameOf: (fiber: BlockFiber) => string;
  readonly typeOf: (expr: ExprNode) => PythonValueType;
  readonly receiversOf: (eventName: string) => readonly BlockFiber[];
  /** Variables that may be read before a block sets them. Blocks treats them as 0. */
  readonly variablesStartingAtZero: readonly string[];
}

/** A turtle block does nothing in a grid program and vice versa. */
export function isForeignBlock(block: BlockNode, mode: BlockProgramDocument["mode"]): boolean {
  return block.kind.startsWith(mode === "turtle" ? "grid_" : "turtle_");
}

/** Variables a script assigns anywhere in its body, in order of appearance. */
export function assignedVariables(
  blocks: readonly BlockNode[],
  mode: BlockProgramDocument["mode"],
): ReadonlySet<string> {
  const names = new Set<string>();
  visitBlocks(blocks, mode, (block) => {
    if (block.kind === "set_var" || block.kind === "change_var") names.add(block.name);
  });
  return names;
}

export function analyzePythonScope(
  doc: BlockProgramDocument,
  reservedNames: readonly string[],
  sanitize: (raw: string) => string,
): PythonScope {
  const receivers = new Map<string, BlockFiber[]>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_broadcast") {
      const eventName = fiber.eventName ?? fiber.id;
      receivers.set(eventName, [...(receivers.get(eventName) ?? []), fiber]);
    }
  }
  const receiversOf = (eventName: string): readonly BlockFiber[] => receivers.get(eventName) ?? [];

  const variablesStartingAtZero = findVariablesStartingAtZero(doc, receiversOf);
  const types = inferVariableTypes(doc, variablesStartingAtZero);

  // Two block names may collapse to one identifier ("länge" and "laenge"), or hide `t` or `bot`.
  const usedNames = new Set(reservedNames);
  const claimName = (raw: string): string => {
    const base = sanitize(raw);
    let name = reservedNames.includes(base) ? `${base}_var` : base;
    for (let n = 2; usedNames.has(name); n += 1) name = `${base}_${n}`;
    usedNames.add(name);
    return name;
  };
  const variableNames = new Map<string, string>();
  for (const name of allVariables(doc)) variableNames.set(name, claimName(name));
  const functionNames = new Map<BlockFiber, string>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_broadcast") {
      functionNames.set(fiber, claimName(`on_event_${fiber.eventName ?? fiber.id}`));
    } else if (fiber.trigger === "on_key_pressed") {
      functionNames.set(fiber, claimName(`on_key_${fiber.key ?? fiber.id}`));
    }
  }

  return {
    nameOf: (variable) => variableNames.get(variable) ?? sanitize(variable),
    functionNameOf: (fiber) => functionNames.get(fiber) ?? sanitize(fiber.id),
    typeOf: (expr) => inferType(expr, types, doc.mode) ?? "int",
    receiversOf,
    variablesStartingAtZero,
  };
}

function childBodies(block: BlockNode): readonly (readonly BlockNode[])[] {
  switch (block.kind) {
    case "repeat":
    case "while_do":
    case "turtle_fill":
      return [block.body];
    case "if_else":
      return [block.thenBody, block.elseBody];
    default:
      return [];
  }
}

function expressionsOf(block: BlockNode): readonly ExprNode[] {
  switch (block.kind) {
    case "repeat":
      return [block.times];
    case "if_else":
    case "while_do":
      return [block.cond];
    case "set_var":
      return [block.value];
    case "change_var":
      return [block.delta];
    case "say":
      return [block.text];
    case "turtle_forward":
    case "turtle_backward":
      return [block.steps];
    case "turtle_turn_right":
    case "turtle_turn_left":
      return [block.deg];
    case "turtle_width":
      return [block.width];
    default:
      return [];
  }
}

function visitBlocks(
  blocks: readonly BlockNode[],
  mode: BlockProgramDocument["mode"],
  visit: (block: BlockNode) => void,
): void {
  for (const block of blocks) {
    if (isForeignBlock(block, mode)) continue;
    visit(block);
    for (const body of childBodies(block)) visitBlocks(body, mode, visit);
  }
}

function visitVariables(expr: ExprNode, visit: (name: string) => void): void {
  switch (expr.kind) {
    case "var":
      visit(expr.name);
      return;
    case "unary":
      visitVariables(expr.arg, visit);
      return;
    case "binary":
      visitVariables(expr.left, visit);
      visitVariables(expr.right, visit);
      return;
    default:
      return;
  }
}

function allVariables(doc: BlockProgramDocument): ReadonlySet<string> {
  const names = new Set<string>();
  for (const fiber of doc.fibers) {
    visitBlocks(fiber.blocks, doc.mode, (block) => {
      if (block.kind === "set_var" || block.kind === "change_var") names.add(block.name);
      for (const expr of expressionsOf(block)) visitVariables(expr, (name) => names.add(name));
    });
  }
  return names;
}

function inBoth(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  return new Set([...a].filter((name) => b.has(name)));
}

/** Definite-assignment analysis over the order in which the generated Python code runs. */
function findVariablesStartingAtZero(
  doc: BlockProgramDocument,
  receiversOf: (eventName: string) => readonly BlockFiber[],
): readonly string[] {
  const unset = new Set<string>();
  // Variables that are set at every call of a function. Shrinks until nothing changes any more.
  const setOnEntry = new Map<BlockFiber, ReadonlySet<string>>();
  const pending: BlockFiber[] = [];

  const enter = (fiber: BlockFiber, assigned: ReadonlySet<string>): void => {
    const known = setOnEntry.get(fiber);
    const common = known === undefined ? new Set(assigned) : inBoth(known, assigned);
    if (known === undefined || common.size < known.size) {
      setOnEntry.set(fiber, common);
      pending.push(fiber);
    }
  };

  const walk = (blocks: readonly BlockNode[], assigned: Set<string>): void => {
    const read = (name: string): void => {
      if (!assigned.has(name)) unset.add(name);
    };
    const walkBranch = (body: readonly BlockNode[]): Set<string> => {
      const branch = new Set(assigned);
      walk(body, branch);
      return branch;
    };
    const assignAll = (names: Iterable<string>): void => {
      for (const name of names) assigned.add(name);
    };

    for (const block of blocks) {
      if (isForeignBlock(block, doc.mode)) continue;
      for (const expr of expressionsOf(block)) visitVariables(expr, read);
      switch (block.kind) {
        case "set_var":
          assigned.add(block.name);
          break;
        case "change_var":
          read(block.name);
          assigned.add(block.name);
          break;
        case "repeat": {
          const afterBody = walkBranch(block.body);
          if (block.times.kind === "number" && block.times.value >= 1) assignAll(afterBody);
          break;
        }
        case "while_do":
          walkBranch(block.body);
          break;
        case "if_else":
          assignAll(inBoth(walkBranch(block.thenBody), walkBranch(block.elseBody)));
          break;
        case "turtle_fill":
          walk(block.body, assigned);
          break;
        case "broadcast":
          for (const receiver of receiversOf(block.eventName)) enter(receiver, assigned);
          break;
        default:
          break;
      }
    }
  };
  const walkPending = (): void => {
    for (let fiber = pending.pop(); fiber !== undefined; fiber = pending.pop()) {
      walk(fiber.blocks, new Set(setOnEntry.get(fiber)));
    }
  };

  const assigned = new Set<string>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_start") walk(fiber.blocks, assigned);
  }
  walkPending();
  // Key handlers and unheard receivers can only run after the start scripts.
  for (const fiber of doc.fibers) {
    if (fiber.trigger !== "on_start" && !setOnEntry.has(fiber)) enter(fiber, assigned);
  }
  walkPending();
  return [...unset];
}

function joinTypes(
  a: PythonValueType | undefined,
  b: PythonValueType | undefined,
): PythonValueType | undefined {
  if (a === undefined || a === b) return b;
  if (b === undefined) return a;
  return isNumber(a) && isNumber(b) ? "float" : "mixed";
}

function isNumber(type: PythonValueType): boolean {
  return type === "int" || type === "float";
}

/** `undefined`: depends on a variable whose type is not known yet. */
function inferType(
  expr: ExprNode,
  variables: ReadonlyMap<string, PythonValueType>,
  mode: BlockProgramDocument["mode"],
): PythonValueType | undefined {
  switch (expr.kind) {
    case "number":
      return Number.isSafeInteger(expr.value) ? "int" : "float";
    case "string":
      return "text";
    case "boolean":
      return "bool";
    case "var":
      return variables.get(expr.name);
    case "sensor":
      if (expr.sensor.startsWith("grid_")) return "bool";
      return mode === "turtle" ? "float" : "int";
    case "unary":
      return expr.op === "not" ? "bool" : arithmeticType(inferType(expr.arg, variables, mode), "int");
    case "binary": {
      const left = inferType(expr.left, variables, mode);
      const right = inferType(expr.right, variables, mode);
      switch (expr.op) {
        case "+":
          if (left === "text" || right === "text") return "text";
          if (left === undefined || right === undefined) return undefined;
          return left === "mixed" || right === "mixed" ? "mixed" : arithmeticType(left, right);
        case "-":
        case "*":
        case "%":
          return arithmeticType(left, right);
        case "/":
          return "float";
        case "and":
        case "or":
          // Python hands back one of the two operands, Blocks always a truth value.
          return joinTypes(left, right);
        default:
          return "bool";
      }
    }
  }
}

function arithmeticType(
  a: PythonValueType | undefined,
  b: PythonValueType | undefined,
): PythonValueType {
  const isWhole = (type: PythonValueType | undefined): boolean =>
    type === undefined || type === "int" || type === "bool";
  return isWhole(a) && isWhole(b) ? "int" : "float";
}

function inferVariableTypes(
  doc: BlockProgramDocument,
  startingAtZero: readonly string[],
): ReadonlyMap<string, PythonValueType> {
  const types = new Map<string, PythonValueType>();
  for (const name of startingAtZero) types.set(name, "int");

  // Types only ever widen (int -> float -> mixed), so this settles after a few rounds.
  let changed = true;
  const widen = (name: string, type: PythonValueType | undefined): void => {
    const joined = joinTypes(types.get(name), type);
    if (joined !== undefined && joined !== types.get(name)) {
      types.set(name, joined);
      changed = true;
    }
  };
  while (changed) {
    changed = false;
    for (const fiber of doc.fibers) {
      visitBlocks(fiber.blocks, doc.mode, (block) => {
        if (block.kind === "set_var") {
          widen(block.name, inferType(block.value, types, doc.mode));
        } else if (block.kind === "change_var") {
          widen(block.name, arithmeticType(inferType(block.delta, types, doc.mode), "int"));
        }
      });
    }
  }
  return types;
}
