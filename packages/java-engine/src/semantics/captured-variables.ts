/**
 * Local variables that lambda expressions use from outside: they need a value before the lambda
 * expression and must not change (JLS §15.27.2, §4.12.4, chapter 16). Runs after type checking.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import { SyntaxKind, SyntaxNode, TokenKind } from "../syntax/index.js";
import type { ClassSymbol, FieldSymbol, FunctionSymbol, LocalVarSymbol, ResolvedSymbol } from "./analyzer.js";

type Variable = LocalVarSymbol | FieldSymbol;
type SymbolLookup = (uri: FileUri, nodeId: number) => ResolvedSymbol | undefined;

export interface Captures {
  /** Variables of the method around it, in the order in which they are used. */
  readonly variables: readonly LocalVarSymbol[];
  /** It uses the object around it: `this`, one of its attributes or methods. */
  readonly usesThis: boolean;
}

function hasToken(node: SyntaxNode, ...kinds: readonly TokenKind[]): boolean {
  return node.tokens().some((t) => kinds.includes(t.kind));
}

function isInside(symbol: LocalVarSymbol, node: SyntaxNode): boolean {
  return symbol.span.from >= node.span.from && symbol.span.to <= node.span.to;
}

/** What the function `node` needs from the code around it, for itself and the functions inside of it. */
export function capturesOf(node: SyntaxNode, fn: FunctionSymbol, symbolOf: SymbolLookup): Captures {
  const variables = new Set<LocalVarSymbol>();
  let usesThis = false;
  const visit = (part: SyntaxNode): void => {
    const symbol = symbolOf(fn.uri, part.id);
    switch (part.kind) {
      case SyntaxKind.IdentifierExpr:
        if (symbol?.kind === "local" && fn.isLambda && !isInside(symbol.symbol, node)) variables.add(symbol.symbol);
        if (symbol?.kind === "field" && !symbol.symbol.isStatic) usesThis = true;
        break;
      case SyntaxKind.ThisExpr:
      case SyntaxKind.SuperExpr:
        usesThis = true;
        break;
      case SyntaxKind.MemberAccessExpr:
        if (hasToken(part, TokenKind.ThisKeyword, TokenKind.SuperKeyword)) usesThis = true;
        break;
      case SyntaxKind.CallExpr:
        if (part.children()[0]?.kind !== SyntaxKind.IdentifierExpr) break;
        if (symbol?.kind === "builtin_call" || (symbol?.kind === "method" && !symbol.symbol.isStatic)) usesThis = true;
        break;
      default:
        break;
    }
    for (const child of part.children()) visit(child);
  };
  visit(fn.body);
  return { variables: [...variables], usesThis };
}

export interface CaptureProblem {
  /** `"changed"`: the variable gets a second value; `"noValue"`: it may have none yet. */
  readonly kind: "changed" | "noValue";
  readonly variable: LocalVarSymbol;
  /** The variable in the lambda expression. */
  readonly use: SyntaxNode;
  /** Where the variable changes; inside a lambda expression, `use` is this place. */
  readonly change: SyntaxNode | null;
}

/** What is known at a point of the program: the variable surely has a value, or surely has none. */
interface Knowledge {
  readonly isSet: boolean;
  readonly isUnset: boolean;
}

/** Behind a `return` or an endless loop everything holds. */
const NEVER: Knowledge = { isSet: true, isUnset: true };

function isNever({ isSet, isUnset }: Knowledge): boolean {
  return isSet && isUnset;
}

function either(a: Knowledge, b: Knowledge): Knowledge {
  return { isSet: a.isSet && b.isSet, isUnset: a.isUnset && b.isUnset };
}

interface Outcomes {
  readonly whenTrue: Knowledge;
  readonly whenFalse: Knowledge;
}

interface JumpGoal {
  readonly kind: "loop" | "switch" | "switchExpression" | "label";
  readonly label: string | null;
  afterBreak: Knowledge;
  afterContinue: Knowledge;
}

/** The variable whose value `node` changes, if any. */
function targetOf(node: SyntaxNode, symbolOf: (node: SyntaxNode) => ResolvedSymbol | undefined): Variable | null {
  const isStep =
    (node.kind === SyntaxKind.UnaryExpr || node.kind === SyntaxKind.PostfixExpr) && hasToken(node, TokenKind.PlusPlus, TokenKind.MinusMinus);
  if (node.kind !== SyntaxKind.AssignmentExpr && !isStep) return null;
  let target = node.children()[0];
  while (target?.kind === SyntaxKind.ParenthesizedExpr) target = target.children()[0];
  const symbol = target === undefined ? undefined : symbolOf(target);
  return symbol?.kind === "local" || symbol?.kind === "field" ? symbol.symbol : null;
}

/** Follows one variable that is declared without a value through the code around it. */
class AssignmentFlow {
  /** Assignments at which the variable may have a value already. */
  readonly changes = new Set<SyntaxNode>();
  /** Lambda expressions the program may reach before the variable has a value. */
  readonly early = new Set<SyntaxNode>();
  private readonly variable: Variable;
  private readonly targetOf: (node: SyntaxNode) => Variable | null;
  private goals: JumpGoal[] = [];

  constructor(variable: Variable, targetOf: (node: SyntaxNode) => Variable | null) {
    this.variable = variable;
    this.targetOf = targetOf;
  }

  private isAssignedIn(node: SyntaxNode | undefined): boolean {
    return node !== undefined && (this.targetOf(node) === this.variable || node.children().some((c) => this.isAssignedIn(c)));
  }

  /** Runs `body` again if the variable may have a value from the pass before. */
  private loop(before: Knowledge, body: (start: Knowledge) => Knowledge): void {
    const end = body(before);
    if (before.isUnset && !end.isUnset) body({ ...before, isUnset: false });
  }

  private inGoal(kind: JumpGoal["kind"], label: string | null, run: (goal: JumpGoal) => void): JumpGoal {
    const goal: JumpGoal = { kind, label, afterBreak: NEVER, afterContinue: NEVER };
    this.goals.push(goal);
    run(goal);
    this.goals.pop();
    return goal;
  }

  private labelOf(stmt: SyntaxNode): string | null {
    const parent = stmt.parent;
    return parent?.kind === SyntaxKind.LabeledStmt ? parent.tokens()[0]!.text : null;
  }

  private all(nodes: readonly SyntaxNode[], before: Knowledge): Knowledge {
    return nodes.reduce((state, node) => this.run(node, state), before);
  }

  /** What holds behind a statement or expression if `before` holds in front of it. */
  run(node: SyntaxNode, before: Knowledge): Knowledge {
    const children = node.children();
    switch (node.kind) {
      case SyntaxKind.VariableDeclarator:
        return "declNodeId" in this.variable && node.id === this.variable.declNodeId ? { isSet: false, isUnset: true } : this.all(children, before);

      case SyntaxKind.IfStmt: {
        const { whenTrue, whenFalse } = this.condition(children[0]!, before);
        const afterThen = children[1] ? this.run(children[1], whenTrue) : whenTrue;
        return either(afterThen, children[2] ? this.run(children[2], whenFalse) : whenFalse);
      }

      case SyntaxKind.WhileStmt: {
        let after = NEVER;
        this.loop(before, (start) => {
          const goal = this.inGoal("loop", this.labelOf(node), (own) => {
            const { whenTrue, whenFalse } = this.condition(children[0]!, start);
            after = whenFalse;
            own.afterContinue = either(own.afterContinue, this.run(children[1]!, whenTrue));
          });
          after = either(after, goal.afterBreak);
          return goal.afterContinue;
        });
        return after;
      }

      case SyntaxKind.DoWhileStmt: {
        let after = NEVER;
        this.loop(before, (start) => {
          let repeats = NEVER;
          const goal = this.inGoal("loop", this.labelOf(node), (own) => {
            const end = this.run(children[0]!, start);
            const { whenTrue, whenFalse } = this.condition(children[1]!, either(end, own.afterContinue));
            repeats = whenTrue;
            after = whenFalse;
          });
          after = either(after, goal.afterBreak);
          return repeats;
        });
        return after;
      }

      case SyntaxKind.ForStmt:
        return this.runFor(node, before);

      case SyntaxKind.EnhancedForStmt: {
        const [iterable, body] = children.slice(-2) as [SyntaxNode, SyntaxNode];
        const start = this.run(iterable, before);
        let after = start;
        this.loop(start, (state) => {
          const goal = this.inGoal("loop", this.labelOf(node), (own) => {
            own.afterContinue = either(own.afterContinue, this.run(body, state));
          });
          after = either(either(start, goal.afterBreak), goal.afterContinue);
          return goal.afterContinue;
        });
        return { ...after, isSet: start.isSet };
      }

      case SyntaxKind.LabeledStmt: {
        let after = NEVER;
        const goal = this.inGoal("label", node.tokens()[0]!.text, () => {
          after = this.all(children, before);
        });
        return either(after, goal.afterBreak);
      }

      case SyntaxKind.BreakStmt:
      case SyntaxKind.ContinueStmt: {
        const label = node.tokens().find((t) => t.kind === TokenKind.Identifier)?.text;
        const isBreak = node.kind === SyntaxKind.BreakStmt;
        const goal = this.goals.findLast((g) =>
          label !== undefined ? g.label === label && (isBreak || g.kind === "loop") : g.kind === "loop" || (isBreak && g.kind === "switch"),
        );
        if (goal !== undefined && isBreak) goal.afterBreak = either(goal.afterBreak, before);
        else if (goal !== undefined) goal.afterContinue = either(goal.afterContinue, before);
        return NEVER;
      }

      case SyntaxKind.YieldStmt: {
        const after = this.all(children, before);
        const goal = this.goals.findLast((g) => g.kind === "switchExpression");
        if (goal !== undefined) goal.afterBreak = either(goal.afterBreak, after);
        return NEVER;
      }

      case SyntaxKind.ReturnStmt:
      case SyntaxKind.ThrowStmt:
        this.all(children, before);
        return NEVER;

      case SyntaxKind.TryStmt:
        return this.runTry(node, before);

      case SyntaxKind.SwitchStmt:
      case SyntaxKind.SwitchExpr:
        return this.runSwitch(node, before);

      case SyntaxKind.LambdaExpr: {
        if (!before.isSet) this.early.add(node);
        const outer = this.goals;
        this.goals = [];
        const body = children.at(-1);
        if (body !== undefined) this.run(body, before);
        this.goals = outer;
        return before;
      }

      case SyntaxKind.AssignmentExpr: {
        const isPlain = node.tokens()[0]?.kind === TokenKind.Assign;
        const isOwn = this.targetOf(node) === this.variable;
        const state = this.all(isOwn && isPlain ? children.slice(1) : children, before);
        if (!isOwn) return state;
        if (!state.isUnset) this.changes.add(node);
        return { isSet: true, isUnset: false };
      }

      case SyntaxKind.BinaryExpr:
      case SyntaxKind.UnaryExpr:
      case SyntaxKind.TernaryExpr: {
        const { whenTrue, whenFalse } = this.condition(node, before);
        const after = either(whenTrue, whenFalse);
        if (this.targetOf(node) !== this.variable) return after;
        this.changes.add(node);
        return { ...after, isUnset: false };
      }

      case SyntaxKind.PostfixExpr:
        if (this.targetOf(node) === this.variable) this.changes.add(node);
        return this.all(children, before);

      default:
        return this.all(children, before);
    }
  }

  private condition(node: SyntaxNode, before: Knowledge): Outcomes {
    const children = node.children();
    const operator = node.tokens()[0]?.kind;
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.condition(children[0]!, before);
    if (node.kind === SyntaxKind.LiteralExpr && operator === TokenKind.TrueKeyword) return { whenTrue: before, whenFalse: NEVER };
    if (node.kind === SyntaxKind.LiteralExpr && operator === TokenKind.FalseKeyword) return { whenTrue: NEVER, whenFalse: before };
    if (node.kind === SyntaxKind.UnaryExpr && operator === TokenKind.Bang) {
      const { whenTrue, whenFalse } = this.condition(children[0]!, before);
      return { whenTrue: whenFalse, whenFalse: whenTrue };
    }
    if (node.kind === SyntaxKind.BinaryExpr && operator === TokenKind.AmpAmp) {
      const first = this.condition(children[0]!, before);
      const second = this.condition(children[1]!, first.whenTrue);
      return { whenTrue: second.whenTrue, whenFalse: either(first.whenFalse, second.whenFalse) };
    }
    if (node.kind === SyntaxKind.BinaryExpr && operator === TokenKind.PipePipe) {
      const first = this.condition(children[0]!, before);
      const second = this.condition(children[1]!, first.whenFalse);
      return { whenTrue: either(first.whenTrue, second.whenTrue), whenFalse: second.whenFalse };
    }
    if (node.kind === SyntaxKind.TernaryExpr) {
      const chosen = this.condition(children[0]!, before);
      const first = this.condition(children[1]!, chosen.whenTrue);
      const second = this.condition(children[2]!, chosen.whenFalse);
      return { whenTrue: either(first.whenTrue, second.whenTrue), whenFalse: either(first.whenFalse, second.whenFalse) };
    }
    const isSimple = node.kind === SyntaxKind.BinaryExpr || node.kind === SyntaxKind.UnaryExpr;
    const after = isSimple ? this.all(children, before) : this.run(node, before);
    return { whenTrue: after, whenFalse: after };
  }

  private runFor(node: SyntaxNode, before: Knowledge): Knowledge {
    const parts: SyntaxNode[][] = [[], [], []];
    let body: SyntaxNode | null = null;
    let index = 0;
    for (const element of node.allElements()) {
      if (element instanceof SyntaxNode) {
        if (index === 3) body = element;
        else parts[index]!.push(element);
      } else if (element.kind === TokenKind.Semicolon || element.kind === TokenKind.RParen) {
        index = element.kind === TokenKind.RParen ? 3 : index + 1;
      }
    }
    const [init, [condition], update] = parts as [SyntaxNode[], SyntaxNode[], SyntaxNode[]];
    let after = NEVER;
    this.loop(this.all(init, before), (start) => {
      const { whenTrue, whenFalse } =
        condition === undefined ? { whenTrue: start, whenFalse: NEVER } : this.condition(condition, start);
      const goal = this.inGoal("loop", this.labelOf(node), (own) => {
        own.afterContinue = either(own.afterContinue, body === null ? whenTrue : this.run(body, whenTrue));
      });
      after = either(whenFalse, goal.afterBreak);
      return this.all(update, goal.afterContinue);
    });
    return after;
  }

  private runTry(node: SyntaxNode, before: Knowledge): Knowledge {
    const children = node.children();
    const block = children.find((c) => c.kind === SyntaxKind.Block);
    const catches = children.filter((c) => c.kind === SyntaxKind.CatchClause);
    const last = children.find((c) => c.kind === SyntaxKind.FinallyClause);
    const outer = this.goals;
    if (last !== undefined) this.goals = outer.map((goal) => ({ ...goal, afterBreak: NEVER, afterContinue: NEVER }));
    let after = block === undefined ? before : this.run(block, before);
    const atCatch = { ...before, isUnset: before.isUnset && !this.isAssignedIn(block) };
    for (const clause of catches) after = either(after, this.run(clause, atCatch));
    if (last === undefined) return after;
    const jumps = this.goals;
    this.goals = outer;
    const isTouched = [block, ...catches].some((part) => this.isAssignedIn(part));
    const atEnd = this.run(last, { ...before, isUnset: before.isUnset && !isTouched });
    const throughEnd = (state: Knowledge): Knowledge => ({ isSet: state.isSet || atEnd.isSet, isUnset: state.isUnset && atEnd.isUnset });
    // A jump out of the `try` block runs `finally` first.
    if (!isNever(atEnd)) jumps.forEach(({ afterBreak, afterContinue }, i) => {
      const goal = outer[i]!;
      if (!isNever(afterBreak)) goal.afterBreak = either(goal.afterBreak, throughEnd(afterBreak));
      if (!isNever(afterContinue)) goal.afterContinue = either(goal.afterContinue, throughEnd(afterContinue));
    });
    return throughEnd(after);
  }

  private runSwitch(node: SyntaxNode, before: Knowledge): Knowledge {
    const isExpression = node.kind === SyntaxKind.SwitchExpr;
    const block = node.children().find((c) => c.kind === SyntaxKind.SwitchBlock);
    const start = this.all(node.children().filter((c) => c !== block), before);
    const rules = (block?.children() ?? []).filter((c) => c.kind === SyntaxKind.SwitchRule);
    let end = NEVER;
    const goal = this.inGoal(isExpression ? "switchExpression" : "switch", this.labelOf(node), (own) => {
      let falling = NEVER;
      for (const rule of rules) {
        const isArrow = hasToken(rule, TokenKind.Arrow);
        const code = rule.children().filter((c) => c.kind !== SyntaxKind.SwitchLabel);
        const after = this.all(code, isArrow ? start : either(start, falling));
        if (isArrow) own.afterBreak = either(own.afterBreak, after);
        else falling = after;
      }
      end = falling;
    });
    const labels = rules.flatMap((rule) => rule.children().filter((c) => c.kind === SyntaxKind.SwitchLabel));
    const isComplete = isExpression || labels.some((label) => hasToken(label, TokenKind.DefaultKeyword));
    const after = either(goal.afterBreak, end);
    return isComplete ? after : either(after, start);
  }
}

/** The problems with captured variables in `root`, the code of a method, a constructor or a start value. */
export function findCaptureProblems(uri: FileUri, root: SyntaxNode, symbolOf: SymbolLookup): readonly CaptureProblem[] {
  const functions: SyntaxNode[] = [];
  const withoutValue = new Set<number>();
  const assignments: SyntaxNode[] = [];

  const assigned = (node: SyntaxNode): Variable | null => targetOf(node, ({ id }) => symbolOf(uri, id));
  const visit = (node: SyntaxNode): void => {
    if (node.kind === SyntaxKind.LambdaExpr) functions.push(node);
    if (node.kind === SyntaxKind.VariableDeclarator && node.children().length === 0) withoutValue.add(node.id);
    if (assigned(node) !== null) assignments.push(node);
    for (const child of node.children()) visit(child);
  };
  visit(root);
  if (functions.length === 0) return [];

  /** First use of each variable in a lambda expression that does not declare it. */
  const uses = new Map<LocalVarSymbol, SyntaxNode>();
  const findUses = (node: SyntaxNode, around: readonly SyntaxNode[]): void => {
    const symbol = node.kind === SyntaxKind.IdentifierExpr ? symbolOf(uri, node.id) : undefined;
    const isCaptured = symbol?.kind === "local" && around.some((fn) => !isInside(symbol.symbol, fn));
    if (isCaptured && !uses.has(symbol.symbol)) uses.set(symbol.symbol, node);
    const inner = node.kind === SyntaxKind.LambdaExpr ? [...around, node] : around;
    for (const child of node.children()) findUses(child, inner);
  };
  findUses(root, []);

  const firstUse = (node: SyntaxNode, variable: LocalVarSymbol): SyntaxNode | undefined => {
    const symbol = node.kind === SyntaxKind.IdentifierExpr ? symbolOf(uri, node.id) : undefined;
    if (symbol?.kind === "local" && symbol.symbol === variable) return node;
    return node.children().map((c) => firstUse(c, variable)).find((found) => found !== undefined);
  };
  const contains = (outer: SyntaxNode, inner: SyntaxNode): boolean =>
    outer.span.from <= inner.span.from && inner.span.to <= outer.span.to;
  return [...uses].flatMap(([variable, use]): CaptureProblem[] => {
    const own = assignments.filter((a) => assigned(a) === variable);
    const inner = own.find((a) => functions.some((fn) => contains(fn, a) && !isInside(variable, fn)));
    if (inner !== undefined) return [{ kind: "changed", variable, use: inner, change: null }];
    if (!withoutValue.has(variable.declNodeId)) {
      return own[0] === undefined ? [] : [{ kind: "changed", variable, use, change: own[0] }];
    }
    const flow = new AssignmentFlow(variable, assigned);
    flow.run(root, { isSet: false, isUnset: true });
    const [change] = flow.changes;
    if (change !== undefined) return [{ kind: "changed", variable, use, change }];
    for (const fn of flow.early) {
      const early = isInside(variable, fn) ? undefined : firstUse(fn, variable);
      if (early !== undefined) return [{ kind: "noValue", variable, use: early, change: null }];
    }
    return [];
  });
}

/**
 * Lambda expressions in the start values and constructors of `cls` that use a `final` field
 * without a start value before it surely has one (JLS chapter 16).
 */
export function findEarlyFields(
  cls: ClassSymbol,
  callsOtherConstructor: (body: SyntaxNode) => boolean,
  symbolOf: SymbolLookup,
): readonly { readonly field: FieldSymbol; readonly use: SyntaxNode }[] {
  const symbolAt = (node: SyntaxNode): ResolvedSymbol | undefined => symbolOf(cls.uri, node.id);
  return [...cls.fields.values()].flatMap((field) => {
    if (!field.isFinal || field.initializerNode !== null) return [];
    const firstUse = (node: SyntaxNode): SyntaxNode | undefined => {
      const isOwn =
        node.kind === SyntaxKind.IdentifierExpr ||
        (node.kind === SyntaxKind.MemberAccessExpr && node.children()[0]?.kind === SyntaxKind.ThisExpr);
      const symbol = isOwn ? symbolAt(node) : undefined;
      if (symbol?.kind === "field" && symbol.symbol === field) return node;
      return node.children().map(firstUse).find((found) => found !== undefined);
    };
    const flow = new AssignmentFlow(field, (node) => targetOf(node, symbolAt));
    let state: Knowledge = { isSet: false, isUnset: true };
    for (const { isStatic, code } of cls.initializers) {
      if (isStatic === field.isStatic) state = flow.run(code.kind === "block" ? code.blockNode : code.valueNode, state);
    }
    for (const { bodyNode } of field.isStatic ? [] : cls.constructors) {
      if (bodyNode !== null && !callsOtherConstructor(bodyNode)) flow.run(bodyNode, state);
    }
    return [...flow.early].flatMap((fn) => {
      const use = firstUse(fn);
      return use === undefined ? [] : [{ field, use }];
    });
  });
}
