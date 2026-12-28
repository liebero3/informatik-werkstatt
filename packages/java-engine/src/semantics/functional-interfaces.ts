/**
 * Interfaces with exactly one method without a body (JLS §9.8), and what a lambda expression or
 * method reference has to take and give to become an object of one (JLS §9.9).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import type { ClassSymbol, MethodSymbol } from "./analyzer.js";
import type { FunctionShape } from "./inference.js";
import { hasBody, type MethodResolver } from "./method-resolution.js";
import {
  erasedType,
  isAssignableStrict,
  isReferenceType,
  makeClassType,
  mentionsTypeParam,
  sameType,
  substituteTypeParams,
  TYPE_OBJECT,
  typeToString,
  type ClassType,
  type JavaType,
  type TypeRelations,
} from "./types.js";

/** Methods every object has; an interface may repeat them. */
const OBJECT_METHODS: readonly string[] = ["equals(Object)", "hashCode()", "toString()"];

export interface FunctionSignature extends FunctionShape {
  readonly method: MethodSymbol;
  /** What the method announces for this interface type. */
  readonly throws: readonly JavaType[];
}

/**
 * Finds out which types the parameters `keys` of an interface have if its method takes `declared`
 * and a lambda expression names `written` (JLS §18.5.3). `false` if that cannot be.
 */
function matchParameter(declared: JavaType, written: JavaType, keys: ReadonlySet<string>, found: Map<string, JavaType>): boolean {
  if (written.kind === "error") return true;
  if (declared.kind === "class" && declared.typeParam !== undefined && keys.has(declared.typeParam)) {
    const known = found.get(declared.typeParam);
    found.set(declared.typeParam, written);
    return isReferenceType(written) && (known === undefined || sameType(known, written));
  }
  if (declared.kind === "array" && written.kind === "array") return matchParameter(declared.element, written.element, keys, found);
  if (declared.kind === "wildcard" && written.kind === "wildcard" && declared.bound !== null && written.bound !== null) {
    return declared.isLower === written.isLower && matchParameter(declared.bound, written.bound, keys, found);
  }
  if (declared.kind !== "class" || written.kind !== "class" || declared.typeArgs === undefined) return sameType(declared, written);
  return (
    declared.name === written.name &&
    declared.typeArgs.every((arg, i) => written.typeArgs?.[i] !== undefined && matchParameter(arg, written.typeArgs[i], keys, found))
  );
}

export class FunctionalInterfaces {
  private readonly classes: ReadonlyMap<string, ClassSymbol>;
  private readonly resolver: MethodResolver;
  private readonly relations: TypeRelations;
  private readonly known = new Map<string, readonly MethodSymbol[]>();

  constructor(classes: ReadonlyMap<string, ClassSymbol>, resolver: MethodResolver, relations: TypeRelations) {
    this.classes = classes;
    this.resolver = resolver;
    this.relations = relations;
  }

  /** The methods a class that implements the interface still has to provide. */
  openMethods(interfaceName: string): readonly MethodSymbol[] {
    const known = this.known.get(interfaceName);
    if (known !== undefined) return known;
    const open: MethodSymbol[] = [];
    const visited = new Set<string>();
    const visit = (name: string): void => {
      const cls = this.classes.get(name);
      if (cls === undefined || visited.has(name)) return;
      visited.add(name);
      for (const method of cls.methods) {
        if (method.isStatic || method.isPrivate === true) continue;
        const signature = `${method.name}(${this.resolver.seenFrom(interfaceName, method).params.map(typeToString).join(",")})`;
        if (OBJECT_METHODS.includes(signature) || open.some((o) => this.resolver.isEquivalent(interfaceName, o, method))) continue;
        const target = this.resolver.inherited(interfaceName, method, this.relations) ?? method;
        if (!hasBody(target)) open.push(target);
      }
      for (const superName of cls.interfaceNames) visit(superName);
    };
    visit(interfaceName);
    this.known.set(interfaceName, open);
    return open;
  }

  isInterface(type: JavaType): type is ClassType {
    return type.kind === "class" && type.typeParam === undefined && type.captured === undefined && this.classes.get(type.name)?.isInterface === true;
  }

  /** `paramTypes`: types a lambda expression names for its parameters. */
  signatureOf(type: JavaType, paramTypes: readonly JavaType[] | null = null): FunctionSignature | null {
    if (!this.isInterface(type)) return null;
    const [method, ...others] = this.openMethods(type.name);
    if (method === undefined || others.length > 0) return null;
    const cls = this.classes.get(type.name)!;
    const seen = (t: JavaType): JavaType => this.resolver.typeSeenFrom(type.name, method, t);
    const declared = method.params.map((p) => seen(p.type));
    const returned = seen(method.returnType);
    const thrown = (method.throws ?? []).map(seen);
    if (cls.typeParams.length > 0 && type.typeArgs === undefined) {
      return { method, type, params: declared.map(erasedType), returnType: erasedType(returned), throws: thrown.map(erasedType) };
    }
    const args = this.namedArguments(cls, type, declared, paramTypes) ?? this.usableArguments(cls, type.typeArgs ?? []);
    if (args === null) return null;
    const known = new Map(cls.typeParams.map((tp, i) => [tp.key, args[i]!]));
    return {
      method,
      type: makeClassType(type.name, args),
      params: declared.map((p) => substituteTypeParams(p, known)),
      returnType: substituteTypeParams(returned, known),
      throws: thrown.map((t) => substituteTypeParams(t, known)),
    };
  }

  /**
   * The type arguments without `?` (JLS §9.9): `Number` for `? extends Object` if the interface says
   * `T extends Number`. `null` if there are none that keep to the bounds, as for `Pair<Animal, ?>`
   * with `interface Pair<A, B extends A>`.
   */
  private usableArguments(cls: ClassSymbol, given: readonly JavaType[]): readonly JavaType[] | null {
    const keys = new Set(cls.typeParams.map((tp) => tp.key));
    const args = cls.typeParams.map(({ bound }, i): JavaType => {
      const arg = given[i] ?? TYPE_OBJECT;
      if (arg.kind !== "wildcard") return arg;
      const own = arg.bound ?? TYPE_OBJECT;
      const isLess = !arg.isLower && !mentionsTypeParam(bound, keys) && isAssignableStrict(own, bound, this.relations);
      return isLess ? bound : own;
    });
    return this.keepsBounds(cls, args) ? args : null;
  }

  private keepsBounds(cls: ClassSymbol, args: readonly JavaType[]): boolean {
    const known = new Map(cls.typeParams.map((tp, i) => [tp.key, args[i]!]));
    return cls.typeParams.every((tp, i) => isAssignableStrict(substituteTypeParams(tp.bound, known), args[i]!, this.relations));
  }

  /**
   * `(Object o) -> ...` for a `Predicate<? super String>` is a `Predicate<Object>` (JLS §18.5.3).
   * `null` if there is no such type. It need not fit `type`; Java looks at that only after it has
   * chosen a method.
   */
  private namedArguments(
    cls: ClassSymbol,
    type: ClassType,
    declared: readonly JavaType[],
    written: readonly JavaType[] | null,
  ): readonly JavaType[] | null {
    if (written?.length !== declared.length || !type.typeArgs?.some((arg) => arg.kind === "wildcard")) return null;
    const found = new Map<string, JavaType>();
    const keys = new Set(cls.typeParams.map((tp) => tp.key));
    if (!declared.every((param, i) => matchParameter(param, written[i]!, keys, found))) return null;
    return this.usableArguments(cls, cls.typeParams.map((tp, i) => found.get(tp.key) ?? type.typeArgs![i]!));
  }
}
