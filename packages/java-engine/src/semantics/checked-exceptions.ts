/**
 * Compile-time rules for exceptions (JLS §11.2): checked exceptions must be caught or declared,
 * and a `catch` that can never run is an error. Runs after type checking, because it needs to
 * know which methods and constructors a program calls.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri, TextSpan } from "../contracts/index.js";
import { SyntaxKind, TokenKind, withoutParentheses, type SyntaxNode } from "../syntax/index.js";
import type {
  ClassSymbol,
  ConstructorSymbol,
  FunctionSymbol,
  LocalVarSymbol,
  MethodSymbol,
  ResolvedSymbol,
} from "./analyzer.js";
import type { ExceptionProblem } from "./diagnostics.js";
import { describeType, erasedType, makeClassType, sameType, typeToString, type JavaType } from "./types.js";

/** Where a message points to; every `SyntaxNode` is one. */
export interface SourcePlace {
  readonly id: number;
  readonly span: TextSpan;
}

export interface CheckedExceptionContext {
  readonly classes: ReadonlyMap<string, ClassSymbol>;
  /** Class name of a library exception in this program. */
  libraryName(name: string): string;
  isSubtype(sub: JavaType, sup: JavaType): boolean;
  symbolOf(uri: FileUri, place: SourcePlace): ResolvedSymbol | undefined;
  typeOf(uri: FileUri, place: SourcePlace): JavaType | undefined;
  /** Execution never goes on behind the statement. */
  neverCompletes(stmt: SyntaxNode): boolean;
  overridesOf(cls: ClassSymbol): readonly MethodOverride[];
  /** What a call can throw. */
  throwsOfCall(uri: FileUri, call: SourcePlace): readonly JavaType[];
  /** What `member` announces, seen from the class or subclass `cls`: `A` for `T` in a `Box<A>`. */
  throwsSeenFrom(cls: ClassSymbol, member: MethodSymbol | ConstructorSymbol): readonly JavaType[];
  report(uri: FileUri, place: SourcePlace, problem: ExceptionProblem): void;
}

/** `method` takes the place of `overridden` from a superclass or an interface. */
export interface MethodOverride {
  readonly method: MethodSymbol;
  readonly overridden: MethodSymbol;
}

/** What the methods of `Object` that a class can override announce. */
const THROWS_OF_OBJECT: Readonly<Record<string, readonly string[]>> = {
  "toString()": [],
  "hashCode()": [],
  "equals(Object)": [],
  "clone()": ["CloneNotSupportedException"],
};

/** A checked exception that leaves `node`. */
interface ThrownException {
  readonly type: JavaType;
  readonly place: SourcePlace;
}

function childOf(node: SyntaxNode, kind: SyntaxKind): SyntaxNode | null {
  return node.children().find((c) => c.kind === kind) ?? null;
}

/** The types between the parentheses of a `catch`. */
export function catchTypeNodes(clause: SyntaxNode): readonly SyntaxNode[] {
  return clause
    .children()
    .filter((c) => c.kind === SyntaxKind.TypeReference || c.kind === SyntaxKind.PrimitiveType || c.kind === SyntaxKind.ArrayType);
}

export class CheckedExceptionRules {
  private readonly context: CheckedExceptionContext;
  private readonly unchecked: readonly JavaType[];
  private readonly mayAlwaysCatch: readonly JavaType[];
  private readonly throwable: JavaType;
  private uri: FileUri = "";
  /** What `throw e` can throw for the parameter `e` of a `catch` (JLS §11.2.2). */
  private readonly rethrown = new Map<LocalVarSymbol, readonly JavaType[]>();

  constructor(context: CheckedExceptionContext) {
    this.context = context;
    this.unchecked = ["RuntimeException", "Error"].map((name) => this.libraryType(name));
    this.throwable = this.libraryType("Throwable");
    this.mayAlwaysCatch = [this.libraryType("Exception"), this.throwable];
  }

  private libraryType(name: string): JavaType {
    return makeClassType(this.context.libraryName(name));
  }

  checkClass(cls: ClassSymbol): void {
    this.uri = cls.uri;
    const constructors = cls.constructors.filter((c) => !c.isSynthetic);
    // Start values run inside the constructors, so all of them have to announce the exception.
    const isAnnounced = ({ type }: ThrownException): boolean =>
      constructors.length > 0 && constructors.every((c) => this.isCovered(type, c.throws ?? []));
    for (const { isStatic, code } of cls.initializers) {
      const thrown = this.thrownBy(code.kind === "block" ? code.blockNode : code.valueNode);
      const uncovered = isStatic ? thrown : thrown.filter((t) => !isAnnounced(t));
      this.reportUncovered(uncovered, [], isStatic || constructors.length === 0 ? null : "jedes Konstruktors");
    }
    for (const constant of cls.enumConstants ?? []) {
      const place = { id: constant.nodeId, span: constant.span };
      const symbol = this.context.symbolOf(this.uri, place);
      const thrown = constant.argListNode !== null ? this.thrownBy(constant.argListNode) : [];
      if (symbol?.kind === "constructor") thrown.push(...this.announcedBy(place));
      this.reportUncovered(thrown, [], null);
    }
    for (const ctor of cls.constructors) this.checkConstructor(cls, ctor);
    for (const method of cls.methods) {
      if (method.syntheticKind !== undefined) continue;
      if (method.bodyNode !== null) {
        this.reportUncovered(this.thrownBy(method.bodyNode), method.throws ?? [], `der Methode '${method.name}'`);
      }
    }
    this.checkOverriding(cls);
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
    for (const type of superCtor === undefined ? [] : this.context.throwsSeenFrom(cls, superCtor)) {
      if (!this.isChecked(type) || this.isCovered(type, declared)) continue;
      this.reportAt(ctor, { kind: "unreported", exception: describeType(type), place });
    }
  }

  private checkOverriding(cls: ClassSymbol): void {
    const reported = new Set<MethodSymbol>();
    const check = (method: MethodSymbol, allowed: readonly JavaType[], superClass: string): void => {
      const tooBroad = this.context
        .throwsSeenFrom(cls, method)
        .find((type) => this.isChecked(type) && !this.isCovered(type, allowed));
      if (tooBroad === undefined || reported.has(method)) return;
      reported.add(method);
      const problem = {
        kind: "broaderThrows",
        exception: describeType(tooBroad),
        method: method.name,
        methodClass: method.className,
        superClass,
        isStatic: method.isStatic,
        isOwnSuperClass: this.context.classes.get(superClass)?.uri.startsWith("stdlib:") === false,
      } as const;
      if (method.className === cls.name) this.reportAt(method, { ...problem, inheritedBy: null });
      else this.reportAt(cls, { ...problem, inheritedBy: cls.name });
    };
    for (const { method, overridden } of this.context.overridesOf(cls)) {
      // Java compares with what is left of `throws T` at run time.
      check(method, this.context.throwsSeenFrom(cls, overridden).map(erasedType), overridden.className);
    }
    for (const method of cls.methods) {
      // An interface only takes over the public methods of `Object` (JLS §9.2).
      if (cls.isInterface && method.name === "clone") continue;
      const signature = `${method.name}(${method.params.map((p) => typeToString(p.type)).join()})`;
      const allowed = method.isStatic ? undefined : THROWS_OF_OBJECT[signature];
      if (allowed !== undefined) check(method, allowed.map((name) => this.libraryType(name)), "Object");
    }
  }

  private isChecked(type: JavaType): boolean {
    return (
      this.context.isSubtype(type, this.throwable) &&
      !this.unchecked.some((base) => this.context.isSubtype(type, base))
    );
  }

  private isCovered(type: JavaType, by: readonly JavaType[]): boolean {
    return by.some((other) => this.context.isSubtype(type, other));
  }

  private reportUncovered(thrown: readonly ThrownException[], declared: readonly JavaType[], place: string | null): void {
    for (const { type, place: source } of thrown) {
      if (this.isCovered(type, declared)) continue;
      this.context.report(this.uri, source, { kind: "unreported", exception: describeType(type), place });
    }
  }

  private reportAt(symbol: MethodSymbol | ConstructorSymbol | ClassSymbol, problem: ExceptionProblem): void {
    this.context.report(this.uri, { span: symbol.span, id: symbol.nodeId }, problem);
  }

  /** Checked exceptions that can leave `node`; also checks every `try` inside. */
  private thrownBy(node: SyntaxNode): ThrownException[] {
    if (node.kind === SyntaxKind.TryStmt) return this.thrownByTry(node);
    const own = this.context.symbolOf(this.uri, node);
    if (own?.kind === "function") {
      this.checkFunction(node, own.symbol);
      return own.symbol.isLambda ? [] : node.children().flatMap((c) => this.thrownBy(c));
    }
    const thrown = node.children().flatMap((c) => this.thrownBy(c));
    if (node.kind === SyntaxKind.ThrowStmt) {
      const value = node.children()[0];
      if (value !== undefined) thrown.push(...this.typesOfThrow(value).map((type) => ({ type, place: node })));
    } else if (node.kind === SyntaxKind.CallExpr || node.kind === SyntaxKind.NewExpr) {
      thrown.push(...this.announcedBy(node));
    }
    return thrown.filter(({ type }) => this.isChecked(type));
  }

  /** A function runs later, so the method of the interface has to announce what it throws (JLS §11.2.3). */
  private checkFunction(node: SyntaxNode, { isLambda, body, uri, method, throws, interfaceType }: FunctionSymbol): void {
    const thrown = isLambda ? this.thrownBy(body) : this.announcedBy(body, uri).map(({ type }) => ({ type, place: node }));
    for (const { type, place } of thrown) {
      if (this.isCovered(type, throws)) continue;
      this.context.report(this.uri, place, {
        kind: "unreportedInFunction",
        exception: describeType(type),
        isLambda,
        method: method.name,
        interfaceName: interfaceType.name,
        isOwnInterface: this.context.classes.get(method.className)?.uri.startsWith("stdlib:") === false,
      });
    }
  }

  private announcedBy(call: SourcePlace, uri = this.uri): ThrownException[] {
    const types = this.context.throwsOfCall(uri, call);
    return types.filter((type) => this.isChecked(type)).map((type) => ({ type, place: call }));
  }

  private typesOfThrow(value: SyntaxNode): readonly JavaType[] {
    const symbol = this.context.symbolOf(this.uri, withoutParentheses(value));
    const rethrown = symbol?.kind === "local" ? this.rethrown.get(symbol.symbol) : undefined;
    if (rethrown !== undefined) return rethrown;
    const type = this.context.typeOf(this.uri, value);
    return type?.kind === "class" ? [type] : [];
  }

  private thrownByTry(stmt: SyntaxNode): ThrownException[] {
    const { isSubtype } = this.context;
    const block = childOf(stmt, SyntaxKind.Block);
    const inBlock = block !== null ? this.thrownBy(block) : [];
    const leaving: ThrownException[] = [];
    const caught: JavaType[] = [];

    for (const clause of stmt.children()) {
      if (clause.kind !== SyntaxKind.CatchClause) continue;
      const typeNodes = catchTypeNodes(clause);
      const types = typeNodes.map((n) => {
        const type = this.context.typeOf(this.uri, n);
        return type?.kind === "class" ? type : null;
      });
      for (const [i, type] of types.entries()) {
        if (type === null) continue;
        const caughtAs = caught.find((earlier) => isSubtype(type, earlier));
        const canOccur = inBlock.some((t) => isSubtype(t.type, type) || isSubtype(type, t.type));
        if (caughtAs !== undefined) {
          this.context.report(this.uri, typeNodes[i]!, {
            kind: "alreadyCaught",
            exception: describeType(type),
            caughtAs: describeType(caughtAs),
          });
        } else if (this.isChecked(type) && !this.mayAlwaysCatch.some((t) => sameType(t, type)) && !canOccur) {
          this.context.report(this.uri, typeNodes[i]!, { kind: "neverThrown", exception: describeType(type) });
        }
      }

      const known = types.filter((t) => t !== null);
      const parameter = this.context.symbolOf(this.uri, clause);
      const body = childOf(clause, SyntaxKind.Block);
      if (parameter?.kind === "local" && body !== null && !this.isAssigned(body, parameter.symbol)) {
        const arriving = inBlock.map((t) => t.type).filter((t) => !this.isCovered(t, caught));
        this.rethrown.set(
          parameter.symbol,
          known.flatMap((type) =>
            arriving.flatMap((t) => (isSubtype(t, type) ? [t] : isSubtype(type, t) ? [type] : [])),
          ),
        );
      }
      if (body !== null) leaving.push(...this.thrownBy(body));
      caught.push(...known);
    }

    leaving.unshift(...inBlock.filter((t) => !this.isCovered(t.type, caught)));
    const finallyClause = childOf(stmt, SyntaxKind.FinallyClause);
    const finallyBlock = finallyClause !== null ? childOf(finallyClause, SyntaxKind.Block) : null;
    if (finallyBlock === null) return leaving;
    const inFinally = this.thrownBy(finallyBlock);
    // A `finally` that never ends normally swallows every exception.
    return this.context.neverCompletes(finallyBlock) ? inFinally : [...leaving, ...inFinally];
  }

  private isAssigned(node: SyntaxNode, variable: LocalVarSymbol): boolean {
    if (node.kind === SyntaxKind.AssignmentExpr) {
      const target = this.context.symbolOf(this.uri, withoutParentheses(node.children()[0]!));
      if (target?.kind === "local" && target.symbol === variable) return true;
    }
    return node.children().some((c) => this.isAssigned(c, variable));
  }
}

/**
 * What a method can throw that has a `throws` clause in several places: only what all of them
 * announce (JLS §9.9, §15.12.2.5).
 */
export function commonThrows(
  clauses: readonly (readonly JavaType[])[],
  isSubtype: (sub: JavaType, sup: JavaType) => boolean,
): readonly JavaType[] {
  if (clauses.length === 1) return clauses[0]!;
  const inAll = clauses.flat().filter((type) => clauses.every((clause) => clause.some((other) => isSubtype(type, other))));
  return inAll.filter((type, i) => inAll.findIndex((other) => sameType(type, other)) === i);
}

/** Whether `node` itself can run a `throw`; the code of a lambda expression runs later. */
export function containsThrow(node: SyntaxNode): boolean {
  if (node.kind === SyntaxKind.LambdaExpr) return false;
  return node.kind === SyntaxKind.ThrowStmt || node.children().some(containsThrow);
}

/** Whether the first argument of this call is a class, as in `assertThrows(IOException.class, ...)`. */
export function isClassLiteralOfAssertThrows(literal: SyntaxNode): boolean {
  const args = literal.parent;
  const call = args?.kind === SyntaxKind.ArgumentList ? args.parent : null;
  if (call?.kind !== SyntaxKind.CallExpr || args!.children()[0]?.id !== literal.id) return false;
  const callee = call.children()[0]?.text().replace(/\s+/g, "") ?? "";
  return /^(?:(?:org\.junit\.jupiter\.api\.)?Assertions\.)?assertThrows(?:Exactly)?$/.test(callee);
}
