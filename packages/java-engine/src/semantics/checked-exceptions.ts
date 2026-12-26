/**
 * Compile-time rules for exceptions (JLS §11.2): checked exceptions must be caught or declared,
 * and a `catch` that can never run is an error. Runs after type checking, because it needs to
 * know which methods and constructors a program calls.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri, TextSpan } from "../contracts/index.js";
import { SyntaxKind, TokenKind, type SyntaxNode } from "../syntax/index.js";
import type {
  ClassSymbol,
  ConstructorSymbol,
  LocalVarSymbol,
  MethodSymbol,
  ResolvedSymbol,
} from "./analyzer.js";
import type { ExceptionProblem } from "./diagnostics.js";
import { displayThrowableName } from "./java-throwables.js";
import type { JavaType } from "./types.js";

/** Where a message points to; every `SyntaxNode` is one. */
export interface SourcePlace {
  readonly id: number;
  readonly span: TextSpan;
}

export interface CheckedExceptionContext {
  readonly classes: ReadonlyMap<string, ClassSymbol>;
  /** Class name of a library exception in this program. */
  libraryName(name: string): string;
  isSubtype(subClassName: string, superClassName: string): boolean;
  symbolOf(uri: FileUri, place: SourcePlace): ResolvedSymbol | undefined;
  typeOf(uri: FileUri, place: SourcePlace): JavaType | undefined;
  /** Execution never goes on behind the statement. */
  neverCompletes(stmt: SyntaxNode): boolean;
  /** Methods of superclasses and interfaces that `method` overrides or implements. */
  overriddenMethods(cls: ClassSymbol, method: MethodSymbol): readonly MethodSymbol[];
  report(uri: FileUri, place: SourcePlace, problem: ExceptionProblem): void;
}

/** A checked exception that leaves `node`. */
interface ThrownException {
  readonly className: string;
  readonly place: SourcePlace;
}

function childOf(node: SyntaxNode, kind: SyntaxKind): SyntaxNode | null {
  return node.children().find((c) => c.kind === kind) ?? null;
}

function withoutParentheses(node: SyntaxNode): SyntaxNode {
  const inner = node.kind === SyntaxKind.ParenthesizedExpr ? node.children()[0] : undefined;
  return inner === undefined ? node : withoutParentheses(inner);
}

/** The types between the parentheses of a `catch`. */
export function catchTypeNodes(clause: SyntaxNode): readonly SyntaxNode[] {
  return clause
    .children()
    .filter((c) => c.kind === SyntaxKind.TypeReference || c.kind === SyntaxKind.PrimitiveType || c.kind === SyntaxKind.ArrayType);
}

export class CheckedExceptionRules {
  private readonly context: CheckedExceptionContext;
  private readonly unchecked: readonly string[];
  private readonly mayAlwaysCatch: readonly string[];
  private readonly throwable: string;
  private uri: FileUri = "";
  /** What `throw e` can throw for the parameter `e` of a `catch` (JLS §11.2.2). */
  private readonly rethrown = new Map<LocalVarSymbol, readonly string[]>();

  constructor(context: CheckedExceptionContext) {
    this.context = context;
    this.unchecked = ["RuntimeException", "Error"].map((name) => context.libraryName(name));
    this.throwable = context.libraryName("Throwable");
    this.mayAlwaysCatch = [context.libraryName("Exception"), this.throwable];
  }

  checkClass(cls: ClassSymbol): void {
    this.uri = cls.uri;
    const constructors = cls.constructors.filter((c) => !c.isSynthetic);
    // Start values run inside the constructors, so all of them have to announce the exception.
    const sharedThrows = (constructors[0]?.throws ?? []).filter((type) =>
      constructors.every((c) => this.isCovered(type, c.throws ?? [])),
    );
    for (const { isStatic, code } of cls.initializers) {
      const thrown = this.thrownBy(code.kind === "block" ? code.blockNode : code.valueNode);
      this.reportUncovered(thrown, isStatic ? [] : sharedThrows, isStatic || constructors.length === 0 ? null : "jedes Konstruktors");
    }
    for (const constant of cls.enumConstants ?? []) {
      const place = { id: constant.nodeId, span: constant.span };
      const symbol = this.context.symbolOf(this.uri, place);
      const thrown = constant.argListNode !== null ? this.thrownBy(constant.argListNode) : [];
      if (symbol?.kind === "constructor") thrown.push(...this.announcedBy(symbol.symbol, place));
      this.reportUncovered(thrown, [], null);
    }
    for (const ctor of cls.constructors) this.checkConstructor(cls, ctor);
    for (const method of cls.methods) {
      if (method.syntheticKind !== undefined) continue;
      if (method.bodyNode !== null) {
        this.reportUncovered(this.thrownBy(method.bodyNode), method.throws ?? [], `der Methode '${method.name}'`);
      }
      this.checkOverriding(cls, method);
    }
  }

  private checkConstructor(cls: ClassSymbol, ctor: ConstructorSymbol): void {
    const declared = ctor.throws ?? [];
    const place = ctor.isSynthetic ? null : `des Konstruktors von '${cls.name}'`;
    if (ctor.bodyNode !== null) this.reportUncovered(this.thrownBy(ctor.bodyNode), declared, place);

    const first = ctor.bodyNode?.children()[0];
    const firstCall = first?.kind === SyntaxKind.ExprStmt ? first.children()[0] : undefined;
    const callsOther = firstCall !== undefined && this.context.symbolOf(this.uri, firstCall)?.kind === "ctor_chain";
    if (callsOther || cls.superClassName === null) return;
    const superCtor = this.context.classes.get(cls.superClassName)?.constructors.find((c) => c.params.length === 0);
    for (const className of superCtor?.throws ?? []) {
      if (!this.isChecked(className) || this.isCovered(className, declared)) continue;
      this.reportAt(ctor, { kind: "unreported", exception: displayThrowableName(className), place });
    }
  }

  private checkOverriding(cls: ClassSymbol, method: MethodSymbol): void {
    for (const className of method.throws ?? []) {
      if (!this.isChecked(className)) continue;
      const overridden = this.context
        .overriddenMethods(cls, method)
        .find((m) => !this.isCovered(className, m.throws ?? []));
      if (overridden === undefined) continue;
      this.reportAt(method, {
        kind: "broaderThrows",
        exception: displayThrowableName(className),
        method: method.name,
        superClass: overridden.className,
      });
    }
  }

  private isChecked(className: string): boolean {
    return (
      this.context.isSubtype(className, this.throwable) &&
      !this.unchecked.some((base) => this.context.isSubtype(className, base))
    );
  }

  private isCovered(className: string, by: readonly string[]): boolean {
    return by.some((name) => this.context.isSubtype(className, name));
  }

  private reportUncovered(thrown: readonly ThrownException[], declared: readonly string[], place: string | null): void {
    for (const { className, place: source } of thrown) {
      if (this.isCovered(className, declared)) continue;
      this.context.report(this.uri, source, { kind: "unreported", exception: displayThrowableName(className), place });
    }
  }

  private reportAt(symbol: MethodSymbol | ConstructorSymbol, problem: ExceptionProblem): void {
    this.context.report(this.uri, { span: symbol.span, id: symbol.nodeId }, problem);
  }

  /** Checked exceptions that can leave `node`; also checks every `try` inside. */
  private thrownBy(node: SyntaxNode): ThrownException[] {
    if (node.kind === SyntaxKind.TryStmt) return this.thrownByTry(node);
    const thrown = node.children().flatMap((c) => this.thrownBy(c));
    if (node.kind === SyntaxKind.ThrowStmt) {
      const value = node.children()[0];
      if (value !== undefined) thrown.push(...this.typesOfThrow(value).map((className) => ({ className, place: node })));
    } else if (node.kind === SyntaxKind.CallExpr || node.kind === SyntaxKind.NewExpr) {
      const symbol = this.context.symbolOf(this.uri, node);
      const target =
        symbol?.kind === "method" || symbol?.kind === "constructor" || symbol?.kind === "ctor_chain" ? symbol.symbol : null;
      if (target !== null) thrown.push(...this.announcedBy(target, node));
    }
    return thrown.filter(({ className }) => this.isChecked(className));
  }

  private announcedBy(callee: MethodSymbol | ConstructorSymbol, place: SourcePlace): ThrownException[] {
    return (callee.throws ?? []).filter((name) => this.isChecked(name)).map((className) => ({ className, place }));
  }

  private typesOfThrow(value: SyntaxNode): readonly string[] {
    const symbol = this.context.symbolOf(this.uri, withoutParentheses(value));
    const rethrown = symbol?.kind === "local" ? this.rethrown.get(symbol.symbol) : undefined;
    if (rethrown !== undefined) return rethrown;
    const type = this.context.typeOf(this.uri, value);
    return type?.kind === "class" ? [type.name] : [];
  }

  private thrownByTry(stmt: SyntaxNode): ThrownException[] {
    const { isSubtype } = this.context;
    const block = childOf(stmt, SyntaxKind.Block);
    const inBlock = block !== null ? this.thrownBy(block) : [];
    const leaving: ThrownException[] = [];
    const caught: string[] = [];

    for (const clause of stmt.children()) {
      if (clause.kind !== SyntaxKind.CatchClause) continue;
      const typeNodes = catchTypeNodes(clause);
      const types = typeNodes.map((n) => {
        const type = this.context.typeOf(this.uri, n);
        return type?.kind === "class" ? type.name : null;
      });
      for (const [i, type] of types.entries()) {
        if (type === null) continue;
        const caughtAs = caught.find((earlier) => isSubtype(type, earlier));
        const canOccur = inBlock.some((t) => isSubtype(t.className, type) || isSubtype(type, t.className));
        if (caughtAs !== undefined) {
          this.context.report(this.uri, typeNodes[i]!, {
            kind: "alreadyCaught",
            exception: displayThrowableName(type),
            caughtAs: displayThrowableName(caughtAs),
          });
        } else if (this.isChecked(type) && !this.mayAlwaysCatch.includes(type) && !canOccur) {
          this.context.report(this.uri, typeNodes[i]!, { kind: "neverThrown", exception: displayThrowableName(type) });
        }
      }

      const known = types.filter((t) => t !== null);
      const parameter = this.context.symbolOf(this.uri, clause);
      const body = childOf(clause, SyntaxKind.Block);
      if (parameter?.kind === "local" && body !== null && !this.isAssigned(body, parameter.symbol)) {
        const arriving = inBlock.map((t) => t.className).filter((name) => !this.isCovered(name, caught));
        this.rethrown.set(
          parameter.symbol,
          known.flatMap((type) =>
            arriving.flatMap((name) => (isSubtype(name, type) ? [name] : isSubtype(type, name) ? [type] : [])),
          ),
        );
      }
      if (body !== null) leaving.push(...this.thrownBy(body));
      caught.push(...known);
    }

    leaving.unshift(...inBlock.filter((t) => !this.isCovered(t.className, caught)));
    const finallyClause = childOf(stmt, SyntaxKind.FinallyClause);
    const finallyBlock = finallyClause !== null ? childOf(finallyClause, SyntaxKind.Block) : null;
    if (finallyBlock === null) return leaving;
    const inFinally = this.thrownBy(finallyBlock);
    // A `finally` that never ends normally swallows every exception.
    const last = finallyBlock.children().at(-1)?.kind;
    const isLeft = last === SyntaxKind.BreakStmt || last === SyntaxKind.ContinueStmt;
    return isLeft || this.context.neverCompletes(finallyBlock) ? inFinally : [...leaving, ...inFinally];
  }

  private isAssigned(node: SyntaxNode, variable: LocalVarSymbol): boolean {
    if (node.kind === SyntaxKind.AssignmentExpr) {
      const target = this.context.symbolOf(this.uri, node.children()[0]!);
      if (target?.kind === "local" && target.symbol === variable) return true;
    }
    return node.children().some((c) => this.isAssigned(c, variable));
  }
}

/** Whether `throw` appears somewhere in `node`. */
export function containsThrow(node: SyntaxNode): boolean {
  return node.kind === SyntaxKind.ThrowStmt || node.children().some(containsThrow);
}

/** Whether the first argument of this call is a class, as in `assertThrows(IOException.class, ...)`. */
export function isClassLiteralOfAssertThrows(literal: SyntaxNode): boolean {
  const args = literal.parent;
  const call = args?.kind === SyntaxKind.ArgumentList ? args.parent : null;
  if (call?.kind !== SyntaxKind.CallExpr || args!.children()[0]?.id !== literal.id) return false;
  const name = call.children()[0]?.tokens().findLast((t) => t.kind === TokenKind.Identifier)?.text;
  return name === "assertThrows" || name === "assertThrowsExactly";
}
