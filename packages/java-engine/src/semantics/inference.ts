/**
 * Which types stand for the type parameters of a generic method or behind `new Name<>` (JLS §18),
 * and the common type of several values (JLS §4.10.4), for the cases that occur in lessons.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import {
  boxedType,
  choicesOf,
  isAssignableStrict,
  makeArrayType,
  makeClassType,
  mentionsTypeParam,
  sameType,
  settledType,
  substituteTypeParams,
  TYPE_NULL,
  TYPE_OBJECT,
  upperBound,
  type ClassType,
  type FunctionType,
  type JavaType,
  type TypeRelations,
} from "./types.js";

/** Relations that also know the names of all superclasses and interfaces, the nearest ones first. */
export interface TypeHierarchy extends TypeRelations {
  superNames(type: JavaType): readonly string[];
  isInterface(name: string): boolean;
  /**
   * What the only method without a body of this interface takes and gives; `null` for all other
   * types. `paramTypes`: types a lambda expression names for its parameters.
   */
  functionOf(type: JavaType, paramTypes?: readonly JavaType[] | null): FunctionShape | null;
}

export interface FunctionShape {
  /** The interface without `?` between its angle brackets. */
  readonly type: ClassType;
  readonly params: readonly JavaType[];
  readonly returnType: JavaType;
}

function isOpenType(type: JavaType): boolean {
  return type.kind === "class" && type.openness !== undefined;
}

/** The nearest type all `types` fit into. Primitive types count as their wrapper classes. */
export function commonSuperType(types: readonly JavaType[], hierarchy: TypeHierarchy): JavaType {
  // Each of them goes to the place itself.
  if (types.some((t) => t.kind === "function")) return TYPE_OBJECT;
  const known = types.filter((t) => t.kind !== "null").map(boxedType);
  const boxed = known.map(settledType);
  const [first] = boxed;
  if (first === undefined) return TYPE_NULL;
  if (boxed.some((t) => t.kind === "error" || t.kind === "void")) return boxed.find((t) => t.kind === "error") ?? TYPE_OBJECT;
  // `new ArrayList<>()` next to an `ArrayList<String>` becomes one as well.
  const byCertainty = [...known.filter((t) => !isOpenType(t)), ...known.filter(isOpenType)];
  const widest = byCertainty.map(settledType).find((candidate) => known.every((t) => isAssignableStrict(candidate, t, hierarchy)));
  if (widest !== undefined) return widest;
  if (boxed.every((t) => t.kind === "array")) {
    const elements = boxed.map((t) => t.element);
    if (elements.every((e) => e.kind !== "primitive")) return makeArrayType(commonSuperType(elements, hierarchy));
    return TYPE_OBJECT;
  }
  if (!boxed.every((t) => t.kind === "class")) return TYPE_OBJECT;
  const shared = hierarchy
    .superNames(first)
    .filter((name) => name !== "Object" && boxed.every((t) => hierarchy.asSuper(t, name) !== null));
  const name = shared.find((n) => !hierarchy.isInterface(n)) ?? shared[0];
  if (name === undefined) return TYPE_OBJECT;
  const seen = boxed.map((t) => hierarchy.asSuper(t, name)!);
  const args = seen[0]!.typeArgs;
  if (args === undefined || seen.some((t) => t.typeArgs === undefined)) return makeClassType(name);
  return makeClassType(
    name,
    args.map((arg, i) =>
      seen.every((t) => sameType(arg, t.typeArgs![i]!)) ? arg : { kind: "wildcard", bound: null, isLower: false },
    ),
  );
}

export interface InferableParam {
  readonly key: string;
  readonly bound: JavaType;
}

export interface InferredTypes {
  readonly types: ReadonlyMap<string, JavaType>;
  /** How far a place can still change the type arguments of the result, `null` if not at all. */
  readonly openness: "adjustable" | "unknown" | null;
  /** Type parameters about which nothing at all is known. */
  readonly guessed: ReadonlySet<string>;
}

interface Bounds {
  readonly equal: JavaType[];
  /** Types of the values: the parameter must be able to take them. */
  readonly lower: JavaType[];
  /** Where the value goes to. */
  readonly upper: JavaType[];
}

class Inference {
  private readonly bounds = new Map<string, Bounds>();
  private readonly params: readonly InferableParam[];
  private readonly hierarchy: TypeHierarchy;
  /** Lambda expressions and method references whose results still have to be looked at. */
  private readonly functions: { readonly source: FunctionType; readonly shape: FunctionShape }[] = [];
  /** Parameters of lambda expressions had to get a type although nothing is known about it. */
  private readonly assumed = new Set<string>();
  /** Only what the arguments say by themselves counts, not what follows from the parameter types. */
  private readonly isForChoice: boolean;

  constructor(params: readonly InferableParam[], hierarchy: TypeHierarchy, isForChoice: boolean) {
    this.params = params;
    this.hierarchy = hierarchy;
    this.isForChoice = isForChoice;
    for (const { key } of params) this.bounds.set(key, { equal: [], lower: [], upper: [] });
  }

  private boundsOf(type: JavaType): Bounds | undefined {
    return type.kind === "class" && type.typeParam !== undefined ? this.bounds.get(type.typeParam) : undefined;
  }

  /** Notes what follows from `sub` having to fit into `sup`. */
  below(sub: JavaType, sup: JavaType): void {
    const choices = choicesOf(sub);
    if (choices !== undefined) {
      for (const choice of choices) this.below(choice, sup);
      return;
    }
    if (sub.kind === "function") {
      this.addFunction(sub, sup);
      return;
    }
    if (sub.kind === "primitive") {
      this.below(boxedType(sub), sup);
      return;
    }
    const supBounds = this.boundsOf(sup);
    if (supBounds !== undefined) {
      const isAnything = sub.kind === "class" && sub.openness === "unknown" && sub.typeArgs === undefined;
      if (sub.kind !== "null" && sub.kind !== "error" && sub.kind !== "void" && !isAnything) supBounds.lower.push(sub);
      return;
    }
    const subBounds = this.boundsOf(sub);
    if (subBounds !== undefined) {
      subBounds.upper.push(sup);
      return;
    }
    if (sub.kind === "array" && sup.kind === "array") {
      this.below(sub.element, sup.element);
      return;
    }
    if (sub.kind !== "class" || sup.kind !== "class" || sup.typeArgs === undefined || sub.openness === "unknown") return;
    const seen = this.hierarchy.asSuper(sub, sup.name);
    sup.typeArgs.forEach((arg, i) => {
      const own = seen?.typeArgs?.[i];
      if (own === undefined) return;
      // `join(listOf(1), listOf(2.5))`: both lists may still become a `List<Number>`.
      if (sub.openness === "adjustable" && this.boundsOf(arg) !== undefined) this.below(upperBound(own), arg);
      else this.contained(own, arg);
    });
  }

  /** Notes what the types written in a lambda expression, or the only method with this name, say (JLS §18.2.1). */
  private addFunction(source: FunctionType, sup: JavaType): void {
    const shape = this.hierarchy.functionOf(sup, source.isLambda ? source.paramTypes : null);
    if (shape === null || (source.paramTypes === null && this.isForChoice)) return;
    source.paramTypes?.forEach((type, i) => {
      const param = shape.params[i];
      if (param === undefined) return;
      if (source.isLambda || type.kind === "primitive") this.same(source.isLambda ? type : boxedType(type), param);
      else this.below(param, type);
    });
    // `(String s) -> ...` for a `Function<? super T, R>`: a `T` has to be a `String`.
    if (source.isLambda && sup.kind === "class") {
      sup.typeArgs?.forEach((arg, i) => {
        const own = shape.type.typeArgs?.[i];
        if (own !== undefined && arg.kind === "wildcard" && own !== arg.bound) this.contained(own, arg);
      });
    }
    this.functions.push({ source, shape });
  }

  /**
   * The results of the functions, one after the other. The types of the parameters must be known
   * before; if they depend on the result of another function, that comes first (JLS §18.5.2.2).
   */
  useFunctions(): void {
    const keysIn = (types: readonly JavaType[]): string[] =>
      [...this.bounds.keys()].filter((key) => types.some((type) => mentionsTypeParam(type, new Set([key]))));
    while (this.functions.length > 0) {
      const isReady = ({ shape }: { readonly shape: FunctionShape }): boolean =>
        keysIn(shape.params).every((key) => {
          const { equal, lower } = this.bounds.get(key)!;
          return equal.length + lower.length > 0 || !this.functions.some((o) => o.shape !== shape && keysIn([o.shape.returnType]).includes(key));
        });
      const next = this.functions.splice(Math.max(0, this.functions.findIndex(isReady)), 1)[0]!;
      const inputs = keysIn(next.shape.params);
      const { types, guessed } = this.solve(TYPE_NULL);
      if (next.source.paramTypes === null) {
        for (const key of inputs) {
          this.bounds.get(key)!.equal.push(types.get(key)!);
          if (guessed.has(key)) this.assumed.add(key);
        }
      }
      const params = next.shape.params.map((p) => substituteTypeParams(p, types));
      if (next.shape.returnType.kind === "void") continue;
      for (const result of next.source.resultsFor(params)) this.below(result, next.shape.returnType);
    }
  }

  private contained(own: JavaType, wanted: JavaType): void {
    if (wanted.kind !== "wildcard") {
      this.same(own, wanted);
    } else if (wanted.bound !== null) {
      if (!wanted.isLower) this.below(upperBound(own), wanted.bound);
      else if (own.kind !== "wildcard") this.below(wanted.bound, own);
      else if (own.isLower && own.bound !== null) this.below(wanted.bound, own.bound);
    }
  }

  private same(a: JavaType, b: JavaType): void {
    const known = this.boundsOf(b);
    if (known !== undefined) {
      known.equal.push(a);
      return;
    }
    const other = this.boundsOf(a);
    if (other !== undefined) {
      other.equal.push(b);
    } else if (a.kind === "array" && b.kind === "array") {
      this.same(a.element, b.element);
    } else if (a.kind === "class" && b.kind === "class") {
      a.typeArgs?.forEach((arg, i) => {
        if (b.typeArgs?.[i] !== undefined) this.same(arg, b.typeArgs[i]);
      });
    } else if (a.kind === "wildcard" && b.kind === "wildcard" && a.bound !== null && b.bound !== null) {
      this.same(a.bound, b.bound);
    }
  }

  /** `<T, L extends ArrayList<T>>`: the value for `L` also says what `T` is. */
  private useDeclaredBounds(): void {
    const keys = new Set(this.bounds.keys());
    for (const { key, bound } of this.params) {
      const { equal, lower } = this.bounds.get(key)!;
      if (!mentionsTypeParam(bound, keys)) continue;
      for (const known of equal.length > 0 ? [...equal] : [...lower]) this.below(known, bound);
    }
  }

  /** `ArrayList<Object> all = first(listOf(1), 2)`: the inner call still finds its types by the place. */
  private placeFor(lower: readonly JavaType[], upper: readonly JavaType[], keys: ReadonlySet<string>): JavaType | null {
    if (!lower.some(isOpenType)) return null;
    return (
      upper.find(
        (t) =>
          t.kind === "class" &&
          t.typeArgs !== undefined &&
          !mentionsTypeParam(t, keys) &&
          lower.every((l) => isAssignableStrict(t, l, this.hierarchy)),
      ) ?? null
    );
  }

  /** Unboxes a result nothing else is known about: `boolean b = nothing(null)`. */
  unboxed(result: JavaType, target: JavaType): void {
    const known = this.boundsOf(result);
    if (known?.equal.length === 0 && known.lower.length === 0) known.upper.push(boxedType(target));
  }

  /** `target`: whether the place of the result is known already. */
  solve(result: JavaType, hasTarget = false): InferredTypes {
    this.useDeclaredBounds();
    const keys = new Set(this.bounds.keys());
    const types = new Map<string, JavaType>();
    const guessed = new Set<string>();
    let openness: InferredTypes["openness"] = null;
    for (const { key, bound } of this.params) {
      const { equal, lower, upper } = this.bounds.get(key)!;
      const exact = equal.find((t) => !mentionsTypeParam(t, keys));
      if (exact !== undefined) {
        types.set(key, exact);
        if (this.assumed.has(key)) {
          guessed.add(key);
          if (mentionsTypeParam(result, new Set([key]))) openness = "unknown";
        }
      } else if (lower.length > 0) {
        types.set(key, this.placeFor(lower, upper, keys) ?? commonSuperType(lower, this.hierarchy));
        const isResult = result.kind === "class" && result.typeParam === key;
        const isAdjustable = isResult ? lower.some(isOpenType) : mentionsTypeParam(result, new Set([key]));
        if (isResult && lower.every((t) => t.kind === "class" && t.openness === "unknown")) openness = "unknown";
        else if (isAdjustable) openness ??= "adjustable";
      } else {
        const wanted = [bound, ...upper].filter((t) => t.kind !== "primitive" && !mentionsTypeParam(t, keys));
        const narrowest = wanted.find((t) => wanted.every((o) => isAssignableStrict(o, t, this.hierarchy)));
        if ((upper.length === 0 || !hasTarget) && mentionsTypeParam(result, new Set([key]))) openness = "unknown";
        if (upper.length === 0) guessed.add(key);
        types.set(key, upperBound(narrowest ?? makeClassType(bound.kind === "class" ? bound.name : "Object")));
      }
    }
    // A bound or a value may name other parameters: `<A, B extends A>`.
    for (const [key, type] of types) types.set(key, substituteTypeParams(type, types));
    return { types, openness, guessed };
  }
}

/**
 * The types for `params` that fit the arguments and, if known, the place `target` where the result
 * goes to. Whether they really fit is up to the caller. `isForChoice`: while Java still chooses
 * between methods of the same name, lambda expressions without types do not count (JLS §15.12.2.2).
 */
export function inferTypeArgs(
  params: readonly InferableParam[],
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  returnType: JavaType,
  target: JavaType | null,
  hierarchy: TypeHierarchy,
  isForChoice = false,
): InferredTypes {
  const inference = new Inference(params, hierarchy, isForChoice);
  paramTypes.forEach((param, i) => {
    const arg = argTypes[i];
    if (arg !== undefined && arg.kind !== "void") inference.below(arg, param);
  });
  if (target?.kind === "primitive") inference.unboxed(returnType, target);
  else if (target !== null) inference.below(returnType, target);
  inference.useFunctions();
  return inference.solve(returnType, target !== null);
}
