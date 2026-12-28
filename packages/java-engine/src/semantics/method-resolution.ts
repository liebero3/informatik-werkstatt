/**
 * Which method body an object runs: overriding, bridge signatures and default methods
 * (JLS §8.4.8, §15.12.4.4).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import type { ClassSymbol, MethodSymbol } from "./analyzer.js";
import { allIdentical, makeClassType, substituteTypeParams, typeToString, type JavaType, type SubtypePredicate } from "./types.js";

function signature(name: string, paramTypes: readonly JavaType[]): string {
  return `${name}(${paramTypes.map(typeToString).join(",")})`;
}

/** Without `typeArgs`, as in `implements Box`, a type parameter only means its bound (JLS §4.8). */
function substitution(cls: ClassSymbol, typeArgs: readonly JavaType[]): ReadonlyMap<string, JavaType> {
  return new Map(cls.typeParams.map((tp, i) => [tp.name, typeArgs[i] ?? makeClassType(tp.boundName)]));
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

  /** The method with this signature declared in the class or inherited from a superclass, `static` ones included. */
  findInClasses(className: string, seenSignature: string): MethodSymbol | null {
    for (const cls of this.classChain(className)) {
      const found = cls.methods.find(
        (m) =>
          (m.isPrivate !== true || cls.name === className) && this.signatureSeenFrom(className, m) === seenSignature,
      );
      if (found !== undefined) return found;
    }
    return null;
  }

  /** Name and parameters of `method` for an object of class `className`, e.g. `put(String)` for `Box<String>`. */
  signatureSeenFrom(className: string, method: MethodSymbol): string {
    return signature(
      method.name,
      method.params.map((p) => this.typeSeenFrom(className, method.className, p.type)),
    );
  }

  /** What `type` in a member of the class `declaring` means for its subtype `className`. */
  typeSeenFrom(className: string, declaring: string, type: JavaType): JavaType {
    const cls = this.classes.get(declaring);
    if (cls === undefined || cls.typeParams.length === 0 || className === declaring) return type;
    return substituteTypeParams(type, substitution(cls, this.typeArgsSeenFrom(className, declaring) ?? []));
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
    const wanted = this.signatureSeenFrom(className, method);
    return (
      cls.methods.find(
        (m) =>
          m.name === method.name &&
          !m.isStatic &&
          m.isPrivate !== true &&
          this.signatureSeenFrom(className, m) === wanted,
      ) ?? null
    );
  }

  /** What `target<A, B>` means for its subtype `className`, e.g. `[String]`; `null` if raw or unrelated. */
  typeArgsSeenFrom(className: string, target: string): readonly JavaType[] | null {
    return this.inheritedTypeArgs(className, target).find((args) => args !== null) ?? null;
  }

  /** `class A extends B implements I<String>` is not allowed if `B` is an `I<Integer>` (JLS §8.1.5). */
  inheritsDifferentTypeArgs(className: string, target: string): boolean {
    const [first, ...others] = this.inheritedTypeArgs(className, target);
    return others.some((args) => !allIdentical(args ?? [], first ?? []));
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
      if (args === null || (superArgs === undefined && superCls.typeParams.length > 0)) return [null];
      const subst = substitution(superCls, superArgs ?? []);
      return [args.map((type) => substituteTypeParams(type, subst))];
    });
  }
}
