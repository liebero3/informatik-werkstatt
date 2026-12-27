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
  makeClassType,
  substituteTypeParams,
  TYPE_OBJECT,
  type ClassType,
  type JavaType,
} from "./types.js";

/** Methods every object has; an interface may repeat them. */
const OBJECT_METHODS: readonly string[] = ["equals(Object)", "hashCode()", "toString()"];

export interface FunctionSignature extends FunctionShape {
  readonly method: MethodSymbol;
}

export class FunctionalInterfaces {
  private readonly classes: ReadonlyMap<string, ClassSymbol>;
  private readonly resolver: MethodResolver;
  private readonly known = new Map<string, readonly MethodSymbol[]>();

  constructor(classes: ReadonlyMap<string, ClassSymbol>, resolver: MethodResolver) {
    this.classes = classes;
    this.resolver = resolver;
  }

  /** The methods a class that implements the interface still has to provide. */
  openMethods(interfaceName: string): readonly MethodSymbol[] {
    const known = this.known.get(interfaceName);
    if (known !== undefined) return known;
    const open = new Map<string, MethodSymbol>();
    const visited = new Set<string>();
    const visit = (name: string): void => {
      const cls = this.classes.get(name);
      if (cls === undefined || visited.has(name)) return;
      visited.add(name);
      for (const method of cls.methods) {
        if (method.isStatic || method.isPrivate === true) continue;
        const signature = this.resolver.signatureSeenFrom(interfaceName, method);
        if (OBJECT_METHODS.includes(signature) || open.has(signature)) continue;
        const target = this.resolver.resolve(interfaceName, method) ?? method;
        if (!hasBody(target)) open.set(signature, target);
      }
      for (const superName of cls.interfaceNames) visit(superName);
    };
    visit(interfaceName);
    const methods = [...open.values()];
    this.known.set(interfaceName, methods);
    return methods;
  }

  isInterface(type: JavaType): type is ClassType {
    return type.kind === "class" && type.typeParam === undefined && this.classes.get(type.name)?.isInterface === true;
  }

  /** `paramTypes`: types a lambda expression names for its parameters. */
  signatureOf(type: JavaType, paramTypes: readonly JavaType[] | null = null): FunctionSignature | null {
    if (!this.isInterface(type)) return null;
    const [method, ...others] = this.openMethods(type.name);
    if (method === undefined || others.length > 0) return null;
    const cls = this.classes.get(type.name)!;
    const declared = method.params.map((p) => this.resolver.typeSeenFrom(type.name, method.className, p.type));
    const returned = this.resolver.typeSeenFrom(type.name, method.className, method.returnType);
    if (cls.typeParams.length > 0 && type.typeArgs === undefined) {
      return { method, type, params: declared.map(erasedType), returnType: erasedType(returned) };
    }
    const args = cls.typeParams.map((tp, i): JavaType => {
      const arg = type.typeArgs?.[i] ?? TYPE_OBJECT;
      if (arg.kind !== "wildcard") return arg;
      // `(Object o) -> ...` for a `Predicate<? super String>` is a `Predicate<Object>` (JLS §18.5.3).
      const position = declared.findIndex((p) => p.kind === "class" && p.typeParam === tp.key);
      return paramTypes?.[position] ?? arg.bound ?? erasedType(tp.bound);
    });
    const known = new Map(cls.typeParams.map((tp, i) => [tp.key, args[i]!]));
    return {
      method,
      type: makeClassType(type.name, args),
      params: declared.map((p) => substituteTypeParams(p, known)),
      returnType: substituteTypeParams(returned, known),
    };
  }
}
