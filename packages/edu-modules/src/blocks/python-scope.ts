import {
  defaultExprForParamType,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureDefinition,
  type ProcedureParamType,
} from "./ast.js";

/**
 * Static facts about a block program that decide how its Python code has to look: names, value
 * types and variables that need a start value. Pure functions, zero DOM, zero `node:*`.
 */

/** An expression, or a `change_var` block for the value of its variable before the change. */
export type ValuePlace = ExprNode | BlockNode;

export interface PythonScope {
  readonly nameOf: (variable: string) => string;
  readonly functionNameOf: (fiber: BlockFiber) => string;
  readonly procedureNameOf: (procedureId: string) => string;
  readonly paramNameOf: (procedureId: string, paramId: string) => string;
  readonly procedureById: (procedureId: string) => ProcedureDefinition | undefined;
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
  const procedures = doc.procedures ?? [];
  const proceduresById = new Map<string, ProcedureDefinition>(
    procedures.map((proc) => [proc.id, proc]),
  );
  const receivers = new Map<string, BlockFiber[]>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_broadcast") {
      const eventName = fiber.eventName ?? fiber.id;
      receivers.set(eventName, [...(receivers.get(eventName) ?? []), fiber]);
    }
  }
  const receiversOf = (eventName: string): readonly BlockFiber[] => receivers.get(eventName) ?? [];

  const { kinds, variablesStartingAtZero } = analyzeValues(doc, proceduresById, receiversOf);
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
  const procedureNames = new Map<string, string>();
  for (const proc of procedures) procedureNames.set(proc.id, claimName(proc.name));
  const functionNames = new Map<BlockFiber, string>();
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_broadcast") {
      functionNames.set(fiber, claimName(`on_event_${fiber.eventName ?? fiber.id}`));
    } else if (fiber.trigger === "on_key_pressed") {
      functionNames.set(fiber, claimName(`on_key_${fiber.key ?? fiber.id}`));
    }
  }

  // Per-procedure local parameter names: avoid reserved names, other parameters in the same
  // procedure, and any global variable or function referenced inside this procedure's body.
  const paramNames = new Map<string, Map<string, string>>();
  for (const proc of procedures) {
    const localUsed = new Set<string>(reservedNames);
    visitBlocks(proc.body, doc.mode, (block) => {
      if (block.kind === "set_var" || block.kind === "change_var") {
        localUsed.add(variableNames.get(block.name) ?? sanitize(block.name));
      } else if (block.kind === "call_procedure") {
        const pyProc = procedureNames.get(block.procedureId);
        if (pyProc !== undefined) localUsed.add(pyProc);
      } else if (block.kind === "broadcast") {
        for (const receiver of receiversOf(block.eventName)) {
          const pyFn = functionNames.get(receiver);
          if (pyFn !== undefined) localUsed.add(pyFn);
        }
      }
      for (const expr of expressionsOf(block)) {
        visitVariables(expr, (varName) => {
          localUsed.add(variableNames.get(varName) ?? sanitize(varName));
        });
      }
    });
    const procParamMap = new Map<string, string>();
    for (const param of proc.params) {
      const base = sanitize(param.name);
      let name = localUsed.has(base) ? `${base}_param` : base;
      for (let n = 2; localUsed.has(name); n += 1) name = `${base}_param_${n}`;
      localUsed.add(name);
      procParamMap.set(param.id, name);
    }
    paramNames.set(proc.id, procParamMap);
  }

  return {
    nameOf: (variable) => variableNames.get(variable) ?? sanitize(variable),
    functionNameOf: (fiber) => functionNames.get(fiber) ?? sanitize(fiber.id),
    procedureNameOf: (procedureId) => procedureNames.get(procedureId) ?? sanitize(procedureId),
    paramNameOf: (procedureId, paramId) =>
      paramNames.get(procedureId)?.get(paramId) ?? sanitize(paramId),
    procedureById: (procedureId) => proceduresById.get(procedureId),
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
    case "call_procedure":
      return Object.values(block.args);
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
  const collect = (blocks: readonly BlockNode[]): void => {
    visitBlocks(blocks, doc.mode, (block) => {
      if (block.kind === "set_var" || block.kind === "change_var") names.add(block.name);
      for (const expr of expressionsOf(block)) visitVariables(expr, (name) => names.add(name));
    });
  };
  for (const fiber of doc.fibers) collect(fiber.blocks);
  for (const proc of doc.procedures ?? []) collect(proc.body);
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

function defaultKindsForParamType(type: ProcedureParamType): Kinds {
  switch (type) {
    case "number":
      return FLOAT;
    case "string":
      return TEXT;
    case "boolean":
      return BOOL;
  }
}

type CallableTarget = BlockFiber | ProcedureDefinition;

function bodyOfTarget(target: CallableTarget): readonly BlockNode[] {
  return "blocks" in target ? target.blocks : target.body;
}

/** Variables that a call of the script or procedure can change, including transitive callees. */
function changedByCall(
  entry: CallableTarget,
  mode: BlockProgramDocument["mode"],
  proceduresById: ReadonlyMap<string, ProcedureDefinition>,
  receiversOf: (eventName: string) => readonly BlockFiber[],
): ReadonlySet<string> {
  const names = new Set<string>();
  const called = new Set<CallableTarget>([entry]);
  // The loop also visits targets that are added while it runs.
  for (const current of called) {
    const blocks = bodyOfTarget(current);
    for (const name of assignedVariables(blocks, mode)) names.add(name);
    visitBlocks(blocks, mode, (block) => {
      if (block.kind === "broadcast") {
        for (const receiver of receiversOf(block.eventName)) called.add(receiver);
      } else if (block.kind === "call_procedure") {
        const proc = proceduresById.get(block.procedureId);
        if (proc !== undefined) called.add(proc);
      }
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
  proceduresById: ReadonlyMap<string, ProcedureDefinition>,
  receiversOf: (eventName: string) => readonly BlockFiber[],
): {
  readonly kinds: ReadonlyMap<ValuePlace, Kinds>;
  readonly variablesStartingAtZero: readonly string[];
} {
  const procedures = doc.procedures ?? [];
  const kinds = new Map<ValuePlace, Kinds>();
  const startingAtZero = new Set<string>();
  const atLoop = new Map<BlockNode, Variables>();
  const atCall = new Map<CallableTarget, Variables>();
  const atReturn = new Map<CallableTarget, Variables>();
  const procParamKinds = new Map<string, Map<string, Kinds>>();
  const getParamKinds = (procId: string, paramId: string): Kinds =>
    procParamKinds.get(procId)?.get(paramId) ?? 0;
  const setParamKinds = (procId: string, paramId: string, value: Kinds): void => {
    let map = procParamKinds.get(procId);
    if (map === undefined) {
      map = new Map<string, Kinds>();
      procParamKinds.set(procId, map);
    }
    map.set(paramId, value);
  };
  const changedBy = new Map<CallableTarget, ReadonlySet<string>>([
    ...doc.fibers.map(
      (fiber): readonly [CallableTarget, ReadonlySet<string>] => [
        fiber,
        changedByCall(fiber, doc.mode, proceduresById, receiversOf),
      ],
    ),
    ...procedures.map(
      (proc): readonly [CallableTarget, ReadonlySet<string>] => [
        proc,
        changedByCall(proc, doc.mode, proceduresById, receiversOf),
      ],
    ),
  ]);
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

  const read = (
    expr: ExprNode,
    state: Variables,
    currentProc: ProcedureDefinition | null,
  ): Kinds => note(expr, kindsOfExpr(expr, state, currentProc));

  const kindsOfExpr = (
    expr: ExprNode,
    state: Variables,
    currentProc: ProcedureDefinition | null,
  ): Kinds => {
    switch (expr.kind) {
      case "number":
        return Number.isSafeInteger(expr.value) ? INT : FLOAT;
      case "string":
        return TEXT;
      case "boolean":
        return BOOL;
      case "var":
        return readVariable(expr.name, state);
      case "param_ref": {
        if (currentProc === null) return INT;
        const known = getParamKinds(currentProc.id, expr.paramId);
        if (known !== 0) return known;
        const param = currentProc.params.find((p) => p.id === expr.paramId);
        return param === undefined ? INT : defaultKindsForParamType(param.type);
      }
      case "sensor":
        if (expr.sensor.startsWith("grid_")) return BOOL;
        return doc.mode === "turtle" ? FLOAT : INT;
      case "unary": {
        const arg = read(expr.arg, state, currentProc);
        return expr.op === "not" ? BOOL : arithmeticKinds(arg);
      }
      case "binary": {
        const left = read(expr.left, state, currentProc);
        const right = read(expr.right, state, currentProc);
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

  const call = (target: CallableTarget, state: Variables): Variables | undefined => {
    merge(atCall, target, state);
    const returned = atReturn.get(target);
    if (returned === undefined) return undefined;
    const touched = changedBy.get(target)!;
    return new Map([...state].map(([name, own]) => [name, touched.has(name) ? returned.get(name)! : own]));
  };

  /** Returns the state after the blocks. */
  const walk = (
    blocks: readonly BlockNode[],
    before: Variables,
    currentProc: ProcedureDefinition | null,
  ): Variables | undefined => {
    let state: Variables | undefined = before;
    for (const block of blocks) {
      if (state === undefined) return undefined;
      if (hasNoEffect(block, doc.mode)) continue;
      switch (block.kind) {
        case "set_var":
          state = new Map(state).set(block.name, read(block.value, state, currentProc));
          break;
        case "change_var": {
          const own = note(block, readVariable(block.name, state));
          state = new Map(state).set(
            block.name,
            arithmeticKinds(own, read(block.delta, state, currentProc)),
          );
          break;
        }
        case "repeat": {
          read(block.times, state, currentProc);
          const afterBody = walk(block.body, merge(atLoop, block, state), currentProc);
          if (afterBody !== undefined) merge(atLoop, block, afterBody);
          const runs = block.times.kind === "number" && block.times.value >= 1;
          state = runs ? afterBody : joinVariables(state, afterBody);
          break;
        }
        case "while_do": {
          const atCondition = merge(atLoop, block, state);
          read(block.cond, atCondition, currentProc);
          const afterBody = walk(block.body, atCondition, currentProc);
          state = afterBody === undefined ? atCondition : merge(atLoop, block, afterBody);
          break;
        }
        case "if_else":
          read(block.cond, state, currentProc);
          state = joinVariables(
            walk(block.thenBody, state, currentProc),
            walk(block.elseBody, state, currentProc),
          );
          break;
        case "turtle_fill":
          state = walk(block.body, state, currentProc);
          break;
        case "broadcast":
          for (const receiver of receiversOf(block.eventName)) {
            if (state !== undefined) state = call(receiver, state);
          }
          break;
        case "call_procedure": {
          const proc = proceduresById.get(block.procedureId);
          if (proc === undefined) {
            for (const expr of Object.values(block.args)) {
              read(expr, state, currentProc);
            }
            break;
          }
          for (const param of proc.params) {
            const argExpr = Object.hasOwn(block.args, param.id)
              ? block.args[param.id]!
              : defaultExprForParamType(param.type);
            const argKinds = read(argExpr, state, currentProc);
            const prev = getParamKinds(proc.id, param.id);
            const next = prev | argKinds;
            if (next !== prev) {
              setParamKinds(proc.id, param.id, next);
              changed = true;
            }
          }
          for (const key of Object.keys(block.args)) {
            if (!proc.params.some((p) => p.id === key)) {
              read(block.args[key]!, state, currentProc);
            }
          }
          state = call(proc, state);
          break;
        }
        default:
          for (const expr of expressionsOf(block)) read(expr, state, currentProc);
          break;
      }
    }
    return state;
  };

  /** Repeats the walk until no state changes any more; returns the state after the start scripts. */
  const settle = (afterwards: readonly CallableTarget[] = []): Variables | undefined => {
    let end: Variables | undefined;
    do {
      changed = false;
      end = nothingSet;
      for (const fiber of doc.fibers) {
        if (fiber.trigger === "on_start" && end !== undefined) end = walk(fiber.blocks, end, null);
      }
      // `afterwards` can run in any order, and more than once.
      let later = end ?? nothingSet;
      for (const target of afterwards) later = joinVariables(later, atReturn.get(target))!;
      for (const target of afterwards) merge(atCall, target, later);
      for (const [target, state] of atCall) {
        const proc = "params" in target ? target : null;
        const returned = walk(bodyOfTarget(target), state, proc);
        if (returned !== undefined) merge(atReturn, target, returned);
      }
    } while (changed);
    return end;
  };

  settle();
  // Key handlers, unheard receivers, and uncalled procedures can still be emitted cleanly.
  const uncalledFibers: CallableTarget[] = doc.fibers.filter(
    (fiber) => fiber.trigger !== "on_start" && !atCall.has(fiber),
  );
  const uncalledProcs: CallableTarget[] = procedures.filter((proc) => !atCall.has(proc));
  for (const proc of procedures) {
    if (!atCall.has(proc)) {
      for (const param of proc.params) {
        if (getParamKinds(proc.id, param.id) === 0) {
          setParamKinds(proc.id, param.id, defaultKindsForParamType(param.type));
        }
      }
    }
  }
  const uncalled = [...uncalledFibers, ...uncalledProcs];
  settle(uncalled);
  // Code after an endless chain of messages or recursion is never reached, but is still emitted.
  for (const [target, state] of atCall) {
    if (!atReturn.has(target)) atReturn.set(target, state);
  }
  settle(uncalled);
  return { kinds, variablesStartingAtZero: [...startingAtZero] };
}
