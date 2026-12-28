import type { BlockFiber, BlockNode, BlockProgramDocument, ExprNode } from "./ast.js";

/**
 * Static facts about a block program that decide how its Python code has to look: names, value
 * types and variables that need a start value. Pure functions, zero DOM, zero `node:*`.
 */

/** An expression, or a `change_var` block for the value of its variable before the change. */
export type ValuePlace = ExprNode | BlockNode;

export interface PythonScope {
  readonly nameOf: (variable: string) => string;
  readonly functionNameOf: (fiber: BlockFiber) => string;
  /** The value is a text whenever the program gets here. */
  readonly isText: (place: ValuePlace) => boolean;
  /** The value can be a text, depending on what ran before. */
  readonly mayBeText: (place: ValuePlace) => boolean;
  readonly isWholeNumber: (place: ValuePlace) => boolean;
  readonly receiversOf: (eventName: string) => readonly BlockFiber[];
  /** Variables that may be read before a block sets them. Blocks treats them as 0. */
  readonly variablesStartingAtZero: readonly string[];
}

/** A turtle block does nothing in a grid program and vice versa. */
export function isForeignBlock(block: BlockNode, mode: BlockProgramDocument["mode"]): boolean {
  return block.kind.startsWith(mode === "turtle" ? "grid_" : "turtle_");
}

/** Blocks that are only written down in the generated code, but do nothing. */
function hasNoEffect(block: BlockNode, mode: BlockProgramDocument["mode"]): boolean {
  return block.disabled === true || isForeignBlock(block, mode);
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

  const { kinds, variablesStartingAtZero } = analyzeValues(doc, receiversOf);
  const kindsOf = (place: ValuePlace): Kinds => kinds.get(place) ?? 0;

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
    isText: (place) => kindsOf(place) === TEXT,
    mayBeText: (place) => (kindsOf(place) & TEXT) !== 0,
    isWholeNumber: (place) => isWhole(kindsOf(place)),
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
    if (hasNoEffect(block, mode)) continue;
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

/** What a value can be at one place of the program, as a set of bits. */
type Kinds = number;
const INT = 1;
const FLOAT = 2;
const TEXT = 4;
const BOOL = 8;
/** Only for variables: possibly not set yet. Blocks reads such a variable as 0. */
const UNSET = 16;

type Variables = ReadonlyMap<string, Kinds>;

function isWhole(kinds: Kinds): boolean {
  return (kinds & (FLOAT | TEXT)) === 0;
}

function arithmeticKinds(...operands: readonly Kinds[]): Kinds {
  return operands.every(isWhole) ? INT : FLOAT;
}

/** `undefined` stands for a place that the program does not reach. */
function joinVariables(a: Variables | undefined, b: Variables | undefined): Variables | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  return new Map([...a].map(([name, kinds]) => [name, kinds | (b.get(name) ?? UNSET)]));
}

function sameVariables(a: Variables, b: Variables): boolean {
  return [...a].every(([name, kinds]) => b.get(name) === kinds);
}

/** Variables that a call of the script can change, including the scripts it calls itself. */
function changedByCall(
  fiber: BlockFiber,
  mode: BlockProgramDocument["mode"],
  receiversOf: (eventName: string) => readonly BlockFiber[],
): ReadonlySet<string> {
  const names = new Set<string>();
  const called = new Set([fiber]);
  // The loop also visits the scripts that are added while it runs.
  for (const current of called) {
    for (const name of assignedVariables(current.blocks, mode)) names.add(name);
    visitBlocks(current.blocks, mode, (block) => {
      if (block.kind !== "broadcast") return;
      for (const receiver of receiversOf(block.eventName)) called.add(receiver);
    });
  }
  return names;
}

/**
 * Follows the program in the order in which the generated Python code runs, and collects for each
 * place which kinds of values it can see. States only grow, so repeating the walk settles.
 */
function analyzeValues(
  doc: BlockProgramDocument,
  receiversOf: (eventName: string) => readonly BlockFiber[],
): {
  readonly kinds: ReadonlyMap<ValuePlace, Kinds>;
  readonly variablesStartingAtZero: readonly string[];
} {
  const kinds = new Map<ValuePlace, Kinds>();
  const startingAtZero = new Set<string>();
  const atLoop = new Map<BlockNode, Variables>();
  const atCall = new Map<BlockFiber, Variables>();
  const atReturn = new Map<BlockFiber, Variables>();
  const changedBy = new Map(
    doc.fibers.map((fiber) => [fiber, changedByCall(fiber, doc.mode, receiversOf)]),
  );
  const nothingSet: Variables = new Map([...allVariables(doc)].map((name) => [name, UNSET]));
  let changed = false;

  /** Adds a state to the ones already seen at this point and returns all of them together. */
  const merge = <K>(states: Map<K, Variables>, key: K, state: Variables): Variables => {
    const known = states.get(key);
    const joined = joinVariables(known, state)!;
    if (known === undefined || !sameVariables(known, joined)) {
      states.set(key, joined);
      changed = true;
    }
    return joined;
  };

  const note = (place: ValuePlace, found: Kinds): Kinds => {
    kinds.set(place, (kinds.get(place) ?? 0) | found);
    return found;
  };

  const readVariable = (name: string, state: Variables): Kinds => {
    const found = state.get(name) ?? UNSET;
    if ((found & UNSET) === 0) return found;
    startingAtZero.add(name);
    return (found & ~UNSET) | INT;
  };

  const read = (expr: ExprNode, state: Variables): Kinds => note(expr, kindsOfExpr(expr, state));

  const kindsOfExpr = (expr: ExprNode, state: Variables): Kinds => {
    switch (expr.kind) {
      case "number":
        return Number.isSafeInteger(expr.value) ? INT : FLOAT;
      case "string":
        return TEXT;
      case "boolean":
        return BOOL;
      case "var":
        return readVariable(expr.name, state);
      case "sensor":
        if (expr.sensor.startsWith("grid_")) return BOOL;
        return doc.mode === "turtle" ? FLOAT : INT;
      case "unary": {
        const arg = read(expr.arg, state);
        return expr.op === "not" ? BOOL : arithmeticKinds(arg);
      }
      case "binary": {
        const left = read(expr.left, state);
        const right = read(expr.right, state);
        switch (expr.op) {
          case "+": {
            const joined = (left | right) & TEXT;
            const added = left !== TEXT && right !== TEXT ? arithmeticKinds(left & ~TEXT, right & ~TEXT) : 0;
            return joined | added;
          }
          case "-":
          case "*":
          case "%":
            return arithmeticKinds(left, right);
          case "/":
            return FLOAT;
          case "and":
          case "or":
            // Python hands back one of the operands. The code turns texts into truth values first.
            return [left, right].reduce((all, one) => all | ((one & TEXT) !== 0 ? BOOL : one), 0);
          default:
            return BOOL;
        }
      }
    }
  };

  const call = (receiver: BlockFiber, state: Variables): Variables | undefined => {
    merge(atCall, receiver, state);
    const returned = atReturn.get(receiver);
    if (returned === undefined) return undefined;
    const touched = changedBy.get(receiver)!;
    return new Map([...state].map(([name, own]) => [name, touched.has(name) ? returned.get(name)! : own]));
  };

  /** Returns the state after the blocks. */
  const walk = (blocks: readonly BlockNode[], before: Variables): Variables | undefined => {
    let state: Variables | undefined = before;
    for (const block of blocks) {
      if (state === undefined) return undefined;
      if (hasNoEffect(block, doc.mode)) continue;
      switch (block.kind) {
        case "set_var":
          state = new Map(state).set(block.name, read(block.value, state));
          break;
        case "change_var": {
          const own = note(block, readVariable(block.name, state));
          state = new Map(state).set(block.name, arithmeticKinds(own, read(block.delta, state)));
          break;
        }
        case "repeat": {
          read(block.times, state);
          const afterBody = walk(block.body, merge(atLoop, block, state));
          if (afterBody !== undefined) merge(atLoop, block, afterBody);
          const runs = block.times.kind === "number" && block.times.value >= 1;
          state = runs ? afterBody : joinVariables(state, afterBody);
          break;
        }
        case "while_do": {
          const atCondition = merge(atLoop, block, state);
          read(block.cond, atCondition);
          const afterBody = walk(block.body, atCondition);
          state = afterBody === undefined ? atCondition : merge(atLoop, block, afterBody);
          break;
        }
        case "if_else":
          read(block.cond, state);
          state = joinVariables(walk(block.thenBody, state), walk(block.elseBody, state));
          break;
        case "turtle_fill":
          state = walk(block.body, state);
          break;
        case "broadcast":
          for (const receiver of receiversOf(block.eventName)) {
            if (state !== undefined) state = call(receiver, state);
          }
          break;
        default:
          for (const expr of expressionsOf(block)) read(expr, state);
          break;
      }
    }
    return state;
  };

  /** Repeats the walk until no state changes any more; returns the state after the start scripts. */
  const settle = (afterwards: readonly BlockFiber[] = []): Variables | undefined => {
    let end: Variables | undefined;
    do {
      changed = false;
      end = nothingSet;
      for (const fiber of doc.fibers) {
        if (fiber.trigger === "on_start" && end !== undefined) end = walk(fiber.blocks, end);
      }
      // `afterwards` can run in any order, and more than once.
      let later = end ?? nothingSet;
      for (const fiber of afterwards) later = joinVariables(later, atReturn.get(fiber))!;
      for (const fiber of afterwards) merge(atCall, fiber, later);
      for (const [fiber, state] of atCall) {
        const returned = walk(fiber.blocks, state);
        if (returned !== undefined) merge(atReturn, fiber, returned);
      }
    } while (changed);
    return end;
  };

  settle();
  // Key handlers and unheard receivers can only run after the start scripts.
  const uncalled = doc.fibers.filter((fiber) => fiber.trigger !== "on_start" && !atCall.has(fiber));
  settle(uncalled);
  // Code after an endless chain of messages is never reached, but it is still written down.
  for (const [fiber, state] of atCall) {
    if (!atReturn.has(fiber)) atReturn.set(fiber, state);
  }
  settle(uncalled);
  return { kinds, variablesStartingAtZero: [...startingAtZero] };
}
