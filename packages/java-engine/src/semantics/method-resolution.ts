/**
 * Which method body an object runs: overriding, bridge signatures and default methods
 * (JLS §8.4.8, §15.12.4.4).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import type { ClassSymbol, MethodSymbol, TypeParamSymbol } from "./analyzer.js";
import { commonThrows } from "./checked-exceptions.js";
import {
  areSameTypes,
  canReplaceReturnType,
  erasedType,
  isAssignableStrict,
  makeClassType,
  sameType,
  substituteTypeParams,
  typesEqual,
  typeToString,
  type ClassType,
  type JavaType,
  type TypeRelations,
} from "./types.js";

export type SubtypePredicate = (subClassName: string, superClassName: string) => boolean;

function signature(name: string, paramTypes: readonly JavaType[]): string {
  return `${name}(${paramTypes.map(typeToString).join(",")})`;
}

function substitution(cls: ClassSymbol, typeArgs: readonly JavaType[]): ReadonlyMap<string, JavaType> {
  return new Map(cls.allTypeParams.map((tp, i) => [tp.key, typeArgs[i] ?? erasedType(tp.bound)]));
}

function hasSameErasure(a: MethodSymbol, b: MethodSymbol): boolean {
  const erasure = (m: MethodSymbol): string => signature(m.name, [m.returnType, ...m.params.map((p) => p.type)]);
  return a.name === b.name && a.params.length === b.params.length && erasure(a) === erasure(b);
}

/** A method, field or constructor. */
export type Member = Pick<MethodSymbol, "className"> & { readonly isStatic?: boolean };

/** What a method declares, seen from a subtype of its class. */
interface SeenSignature {
  readonly typeParams: readonly TypeParamSymbol[];
  readonly params: readonly JavaType[];
}

/** The types of `params` in which the type parameters `from` are called like the ones of `to`. */
export function withTypeParamsOf(
  type: JavaType,
  from: readonly TypeParamSymbol[],
  to: readonly TypeParamSymbol[],
): JavaType {
  return substituteTypeParams(type, new Map(from.flatMap((tp, i) => (to[i] ? [[tp.key, to[i].type] as const] : []))));
}

/** Same type parameters, except for their names, and same parameters (JLS §8.4.2). */
function isSameSignature(own: SeenSignature, other: SeenSignature): boolean {
  const renamed = (type: JavaType): JavaType => withTypeParamsOf(type, own.typeParams, other.typeParams);
  return (
    own.typeParams.length === other.typeParams.length &&
    own.params.length === other.params.length &&
    own.typeParams.every((tp, i) => sameType(renamed(tp.bound), other.typeParams[i]!.bound)) &&
    own.params.every((type, i) => sameType(renamed(type), other.params[i]!))
  );
}

/** `f(ArrayList list)` also replaces `f(ArrayList<String> list)`, but not the other way round (JLS §8.4.2). */
function isErasureOf(own: SeenSignature, other: SeenSignature): boolean {
  return (
    own.typeParams.length === 0 &&
    own.params.length === other.params.length &&
    own.params.every((type, i) => sameType(type, erasedType(other.params[i]!)))
  );
}

/** Whether the two types differ whatever type parameters stand for: `String` and `int[]`, but not `String` and `T`. */
function areAlwaysDifferent(a: JavaType, b: JavaType): boolean {
  if (a.kind === "array" && b.kind === "array") return areAlwaysDifferent(a.element, b.element);
  const isOpen = (type: JavaType): boolean => type.kind === "class" && (type.typeParam !== undefined || type.isMixture === true);
  return !isOpen(a) && !isOpen(b) && !typesEqual(a, b);
}

export function hasBody(method: MethodSymbol): boolean {
  return method.bodyNode !== null || method.syntheticKind !== undefined;
}

export class MethodResolver {
  private readonly classes: ReadonlyMap<string, ClassSymbol>;
  private readonly isSubtype: SubtypePredicate;

  constructor(classes: ReadonlyMap<string, ClassSymbol>, isSubtype: SubtypePredicate) {
    this.classes = classes;
    this.isSubtype = isSubtype;
  }

  /**
   * The method an object of class `className` runs when `method` is called on it: from the class
   * and its superclasses first, then the most specific one of the interfaces. The result has no
   * body if the class leaves the method abstract.
   */
  resolve(className: string, method: MethodSymbol): MethodSymbol | null {
    return this.resolveInClasses(className, method) ?? this.interfaceMethods(className, method)[0] ?? null;
  }

  /**
   * What a call of `method` really runs. Next to `f(ArrayList<String>)` of a superclass, a `default`
   * `f(ArrayList)` stays a method of its own (JLS §8.4.2), but objects cannot tell them apart: they
   * look for the name and the types without anything in angle brackets, and in the superclasses first.
   */
  resolveAtRunTime(className: string, method: MethodSymbol): MethodSymbol | null {
    const found = this.resolve(className, method);
    if (found === null || this.classes.get(found.className)?.isInterface !== true) return found;
    for (const cls of this.classChain(className)) {
      const hiding = cls.methods.find((m) => !m.isStatic && m.isPrivate !== true && hasSameErasure(m, method));
      if (hiding !== undefined) return this.resolve(className, hiding);
    }
    return found;
  }

  /**
   * Whether a class finds the inherited `method` when a call of `other` looks for its name and types: they are the
   * same without anything in angle brackets, or `method` already replaces one with these types in a superclass.
   */
  isFoundAtRunTime(className: string, method: MethodSymbol, other: MethodSymbol): boolean {
    if (hasSameErasure(method, other)) return true;
    const superName = this.classes.get(className)?.superClassName;
    if (superName === null || superName === undefined) return false;
    return [...this.classChain(superName), ...this.superInterfaces(superName)].some((cls) =>
      cls.methods.some((m) => hasSameErasure(m, other) && this.resolve(superName, m) === method),
    );
  }

  /**
   * The interface methods an object of class `className` could run for `method`, without those
   * another one overrides. More than one is an error if one of them has a body.
   */
  interfaceMethods(className: string, method: MethodSymbol): readonly MethodSymbol[] {
    const found = [...this.superInterfaces(className)].flatMap(
      (iface) => this.ownMatch(className, iface, method) ?? [],
    );
    return found
      .filter((m) => !found.some((o) => o !== m && this.isSubtype(o.className, m.className)))
      .sort((a, b) => Number(hasBody(b)) - Number(hasBody(a)));
  }

  /**
   * Like `resolve`. Of methods without a body that several interfaces declare, the one with the
   * most exact return type counts, and only what all of them announce can be thrown (JLS §9.9, §15.12.2.5).
   */
  inherited(className: string, method: MethodSymbol, relations: TypeRelations): MethodSymbol | null {
    const own = this.resolveInClasses(className, method);
    if (own !== null && hasBody(own)) return own;
    const inherited = this.interfaceMethods(className, method).filter((m) => own === null || !this.isSubtype(own.className, m.className));
    const all = own === null ? inherited : [own, ...inherited];
    const [first, ...others] = all;
    if (first === undefined || others.length === 0 || hasBody(first)) return first ?? null;
    const seen = (m: MethodSymbol, type: JavaType): JavaType =>
      withTypeParamsOf(this.typeSeenFrom(className, m, type), m.typeParams ?? [], first.typeParams ?? []);
    const best = all.find((m) => all.every((o) => canReplaceReturnType(seen(m, m.returnType), seen(o, o.returnType), relations))) ?? first;
    const throwsOf = (m: MethodSymbol): readonly JavaType[] => (m.throws ?? []).map((type) => seen(m, type));
    const thrown = commonThrows(all.map(throwsOf), (sub, sup) => isAssignableStrict(sup, sub, relations));
    return areSameTypes(thrown, throwsOf(best)) ? best : { ...best, throws: thrown };
  }

  /**
   * The declarations a call of `method` on an object of type `className` stands for. That is more
   * than one if the type inherits the abstract method from several places (JLS §8.4.8, §9.4.1.3),
   * and none if `method` is a method of an interface the type does not have.
   */
  declarationsOf(className: string, method: MethodSymbol): readonly MethodSymbol[] {
    const isFromInterface = this.classes.get(method.className)?.isInterface === true;
    if (method.isStatic || (hasBody(method) && !isFromInterface)) return [method];
    const inClass = this.resolveInClasses(className, method);
    if (inClass !== null && hasBody(inClass)) return [inClass];
    return [...(inClass !== null ? [inClass] : []), ...this.interfaceMethods(className, method)];
  }

  /** Like `resolve`, but without default methods. */
  resolveInClasses(className: string, method: MethodSymbol): MethodSymbol | null {
    for (const cls of this.classChain(className)) {
      const found = this.ownMatch(className, cls, method);
      if (found !== null) return found;
    }
    return null;
  }

  /** The method in place of `method` declared in the class or inherited from a superclass, `static` ones included. */
  findInClasses(className: string, method: MethodSymbol): MethodSymbol | null {
    for (const cls of this.classChain(className)) {
      const found = cls.methods.find(
        (m) => (m.isPrivate !== true || cls.name === className) && this.canReplace(className, m, method) !== null,
      );
      if (found !== undefined) return found;
    }
    return null;
  }

  /**
   * How `own` takes the place of `other` in objects of class `className`: "same" with the same
   * signature, "erased" as in `isErasureOf`, `null` if both are different methods (JLS §8.4.2).
   */
  canReplace(className: string, own: MethodSymbol, other: MethodSymbol): "same" | "erased" | null {
    if (own === other) return "same";
    if (own.name !== other.name || own.params.length !== other.params.length) return null;
    // Most overloads differ in a way that needs no look at the classes, like `f(int)` and `f(String)`.
    if (own.params.some((p, i) => areAlwaysDifferent(p.type, other.params[i]!.type))) return null;
    const [ownSeen, otherSeen] = [this.seenFrom(className, own), this.seenFrom(className, other)];
    if (isSameSignature(ownSeen, otherSeen)) return "same";
    return isErasureOf(ownSeen, otherSeen) ? "erased" : null;
  }

  /** Whether one of them can take the place of the other (JLS §8.4.2). */
  isEquivalent(className: string, a: MethodSymbol, b: MethodSymbol): boolean {
    return this.canReplace(className, a, b) !== null || this.canReplace(className, b, a) !== null;
  }

  /** Whether the class or a superclass has a method that is equivalent to `method`: it comes before those of interfaces (JLS §8.4.8.4). */
  isInClasses(className: string, method: MethodSymbol): boolean {
    return [...this.classChain(className)].some((cls) =>
      cls.methods.some((m) => !m.isStatic && m.isPrivate !== true && this.isEquivalent(className, m, method)),
    );
  }

  /** Whether Java could not tell the two methods apart at run time although `own` does not replace `other`. */
  isNameClash(className: string, own: MethodSymbol, other: MethodSymbol): boolean {
    const erasure = (m: MethodSymbol): string => signature(m.name, m.params.map((p) => p.type));
    return own.name === other.name && erasure(own) === erasure(other) && this.canReplace(className, own, other) === null;
  }

  /** Type parameters and parameters of `method` for an object of class `className`, e.g. `(String)` for `Box<String>`. */
  seenFrom(className: string, method: MethodSymbol): SeenSignature {
    const seen = (type: JavaType): JavaType => this.typeSeenFrom(className, method, type);
    const params = method.params.map((p) => seen(p.type));
    if (method.typeParams === undefined || this.isRawFor(className, method)) return { typeParams: [], params };
    const typeParams = method.typeParams.map((tp) => ({ ...tp, bound: seen(tp.bound) }));
    // `<A extends T>` in a `Box<String>`: values of `A` are of class `String` there.
    const erasure = (tp: TypeParamSymbol): JavaType => {
      const { bound } = tp;
      const next = typeParams.find((o) => bound.kind === "class" && o.key === bound.typeParam);
      return next === undefined ? erasedType(bound) : erasure(next);
    };
    const types = typeParams.map((tp): TypeParamSymbol => ({ ...tp, type: { ...(erasure(tp) as ClassType), typeParam: tp.key } }));
    return { typeParams: types, params: params.map((type) => withTypeParamsOf(type, typeParams, types)) };
  }

  /** What `type` in `member` of a class means for its subtype `className`. */
  typeSeenFrom(className: string, member: Member, type: JavaType): JavaType {
    const cls = this.classes.get(member.className);
    if (cls === undefined || cls.allTypeParams.length === 0 || className === cls.name || member.isStatic === true) return type;
    const args = this.typeArgsSeenFrom(className, cls.name);
    return args === null ? erasedType(type) : substituteTypeParams(type, substitution(cls, args));
  }

  /** `class Sub extends Box` instead of `Box<String>`: its members lose everything in angle brackets (JLS §4.8). */
  isRawFor(className: string, member: Member): boolean {
    const cls = this.classes.get(member.className);
    return (
      cls !== undefined && cls.allTypeParams.length > 0 && className !== cls.name && member.isStatic !== true &&
      this.typeArgsSeenFrom(className, cls.name) === null
    );
  }

  /** The method `signature` declared by the class or the nearest superclass. */
  findBySignature(className: string, sig: string): MethodSymbol | null {
    for (const cls of this.classChain(className)) {
      for (const m of cls.methods) {
        if (signature(m.name, m.params.map((p) => p.type)) === sig) return m;
      }
    }
    return null;
  }

  private *classChain(className: string): Iterable<ClassSymbol> {
    const visited = new Set<string>();
    let cur = this.classes.get(className);
    while (cur !== undefined && !visited.has(cur.name)) {
      visited.add(cur.name);
      yield cur;
      cur = cur.superClassName !== null ? this.classes.get(cur.superClassName) : undefined;
    }
  }

  private superInterfaces(className: string): Set<ClassSymbol> {
    const result = new Set<ClassSymbol>();
    const collect = (cls: ClassSymbol): void => {
      for (const name of cls.interfaceNames) {
        const iface = this.classes.get(name);
        if (iface === undefined || result.has(iface)) continue;
        result.add(iface);
        collect(iface);
      }
    };
    for (const cls of this.classChain(className)) collect(cls);
    return result;
  }

  /** The method of `cls` itself that is or overrides `method` in an object of class `className`. */
  private ownMatch(className: string, cls: ClassSymbol, method: MethodSymbol): MethodSymbol | null {
    if (method.isPrivate === true) return cls.methods.find((m) => m === method) ?? null;
    const isReplacement = (m: MethodSymbol): boolean =>
      !m.isStatic && m.isPrivate !== true && this.canReplace(className, m, method) !== null;
    return cls.methods.find(isReplacement) ?? null;
  }

  /** `type` as its superclass or interface `target`, both classes of the program; raw if `type` is raw. */
  asSuper(type: ClassType, target: string): ClassType | null {
    if (type.name === target) return type;
    const cls = this.classes.get(type.name);
    if (cls === undefined || !this.isSubtype(type.name, target)) return null;
    const args = this.typeArgsSeenFrom(type.name, target);
    if (args === null || (cls.allTypeParams.length > 0 && type.typeArgs === undefined)) return { kind: "class", name: target };
    const subst = substitution(cls, type.typeArgs ?? []);
    return makeClassType(target, args.map((arg) => substituteTypeParams(arg, subst)), undefined, this.classes.get(target)?.outer);
  }

  /** What `target<A, B>` means for its subtype `className`, e.g. `[String]`; `null` if raw or unrelated. */
  typeArgsSeenFrom(className: string, target: string): readonly JavaType[] | null {
    return this.inheritedTypeArgs(className, target).find((args) => args !== null) ?? null;
  }

  /** `class A extends B implements I<String>` is not allowed if `B` is an `I<Integer>` (JLS §8.1.5). */
  inheritsDifferentTypeArgs(className: string, target: string): boolean {
    const [first, ...others] = this.inheritedTypeArgs(className, target);
    return others.some((args) => !areSameTypes(args ?? [], first ?? []));
  }

  /** The type arguments of `target` for each direct supertype it is inherited from. */
  private inheritedTypeArgs(className: string, target: string): readonly (readonly JavaType[] | null)[] {
    const cls = this.classes.get(className);
    if (cls === undefined || cls.hasCyclicInheritance || className === target) return [];
    const superNames = [...(cls.superClassName !== null ? [cls.superClassName] : []), ...cls.interfaceNames];
    return superNames.flatMap((superName) => {
      const superArgs = cls.superTypeArgs.get(superName);
      if (superName === target) return [superArgs ?? null];
      const superCls = this.classes.get(superName);
      if (superCls === undefined || !this.isSubtype(superName, target)) return [];
      const args = this.typeArgsSeenFrom(superName, target);
      // Without type arguments, a superclass has none in its own supertypes either (JLS §4.8).
      if (args === null || (superArgs === undefined && superCls.allTypeParams.length > 0)) return [null];
      const subst = substitution(superCls, superArgs ?? []);
      return [args.map((type) => substituteTypeParams(type, subst))];
    });
  }
}
